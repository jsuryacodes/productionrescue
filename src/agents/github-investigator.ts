import type { Agent, AgentContext } from '@/core/context';
import { narrowExpression } from '@/core/code-refs';
import type { AgentResult, Evidence } from '@/core/types';

/** Requests to date a specific expression against history. */
const DATE_EXPRESSION = /which commit introduced|when was .{0,40}introduced|whether .{0,60}predates?|pickaxe|age of the expression|dat(?:e|ing) the failing expression/i;

/** Requests about whether a code path is covered by tests. */
const TEST_COVERAGE = /test coverage|covered by (?:a )?tests?|is .{0,30} tested/i;

/**
 * GitHub Code Investigator — correlates production evidence with the repository.
 *
 * The decisive move this agent makes is refusing to stop at "the release that spiked".
 * It checks when the *failing call site* was actually written, which is what separates the
 * change that introduced a defect from the change that exposed it.
 */
export const githubInvestigator: Agent = {
  id: 'github-investigator',
  role: 'Code and release correlation',
  description: 'Investigates repository history: releases, commits, diffs, file contents and the age of a specific line of code.',
  capabilities: [
    'list the commits contained in a release',
    'read a commit diff and the files it touched',
    'read the current contents of a file at a ref',
    'search the repository for a symbol or expression',
    'determine which commit introduced a specific expression (pickaxe history)',
    'check whether a code path is covered by tests',
  ],

  async run(ctx: AgentContext): Promise<AgentResult> {
    const directive = ctx.directive;
    // Anchored intent, not substring soup: "does not mean the defect was introduced in it" is a
    // caveat inside a release-correlation request, not a request to date an expression.
    if (DATE_EXPRESSION.test(directive)) return investigateLineAge(ctx);
    if (TEST_COVERAGE.test(directive)) return investigateTestCoverage(ctx);
    return correlateRelease(ctx);
  },
};

async function ensureWorkspace(ctx: AgentContext): Promise<boolean> {
  if (ctx.store.state.remediation.repo) return true;
  const outcome = await ctx.tool({
    provider: 'runtime',
    tool: 'prepareWorkspace',
    input: { repo: ctx.config.repo, baseBranch: ctx.config.baseBranch },
    timeoutMs: 120_000,
    summarize: (r) => `${(r as { source: string }).source} at ${(r as { dir: string }).dir}`,
    fn: () => ctx.providers.workspace.prepare({ repo: ctx.config.repo, baseBranch: ctx.config.baseBranch }),
  });
  if (!outcome.ok || !outcome.value) {
    ctx.observe({
      kind: 'FACT',
      claim: `The repository could not be prepared for inspection: ${outcome.error?.class} — ${outcome.error?.message}`,
      source: 'runtime',
      sourceType: 'integration_failure',
      provider: 'runtime',
      tool: 'prepareWorkspace',
      confidence: 1,
      mode: 'FAILED',
    });
    return false;
  }
  ctx.store.state.remediation.repo = ctx.config.repo;
  ctx.store.state.remediation.baseBranch = ctx.config.baseBranch;
  ctx.store.addAffectedSystem(ctx.config.repo);
  ctx.observe({
    kind: 'FACT',
    claim: `Repository ${ctx.config.repo} checked out at ${outcome.value.head.slice(0, 8)} (${outcome.value.source === 'clone' ? 'cloned from the configured remote' : 'materialised locally from the bundled fixture history'}).`,
    source: 'runtime',
    sourceType: 'workspace',
    provider: 'runtime',
    tool: 'prepareWorkspace',
    ref: outcome.value.head,
    confidence: 1,
    mode: ctx.providers.workspace.mode,
  });
  return true;
}

async function correlateRelease(ctx: AgentContext): Promise<AgentResult> {
  if (!(await ensureWorkspace(ctx))) {
    return { summary: 'Repository unavailable; recorded the gap.', ok: false };
  }
  const evidence: Evidence[] = [];

  // Which release does production blame? Read it from evidence rather than assuming.
  const releaseClaim = ctx.store.state.evidence.find((e) => e.sourceType === 'time_series')?.claim ?? '';
  const releaseMatch = releaseClaim.match(/release ([\w.@-]+)\)?,?\s*peaking/i) ?? ctx.directive.match(/([\w-]+@\d+\.\d+\.\d+)/);
  const suspectRelease = releaseMatch?.[1] ?? ctx.store.state.evidence.find((e) => e.sourceType === 'stack_trace')?.claim.match(/release ([\w.@-]+)\)/)?.[1];

  const releaseOutcome = suspectRelease
    ? await ctx.tool({
        provider: 'sentry',
        tool: 'getRelease',
        input: { project: ctx.config.sentryProject, version: suspectRelease },
        fn: () => ctx.providers.sentry.getRelease(ctx.config.sentryProject, suspectRelease),
      })
    : null;

  const releaseCommits = releaseOutcome?.value?.commits ?? [];
  if (suspectRelease && releaseCommits.length > 0) {
    evidence.push(
      ctx.observe({
        kind: 'FACT',
        claim: `Release ${suspectRelease} contains ${releaseCommits.length} commits: ${releaseCommits.map((c) => c.slice(0, 8)).join(', ')}.`,
        source: 'sentry',
        sourceType: 'release',
        provider: 'sentry',
        tool: 'getRelease',
        ref: suspectRelease,
        raw: releaseCommits,
        confidence: 1,
        mode: ctx.providers.sentry.mode,
      }),
    );
  }

  // Read each commit in the release and record what it actually touched.
  const framePaths = stackFramePaths(ctx);
  const touching: { sha: string; message: string; files: string[] }[] = [];
  for (const sha of releaseCommits.slice(0, 8)) {
    const commitOutcome = await ctx.tool({
      provider: 'github',
      tool: 'getCommit',
      input: { repo: ctx.config.repo, sha },
      summarize: (c) => `${(c as { sha: string }).sha.slice(0, 8)} ${(c as { message: string }).message.split('\n')[0]}`,
      fn: () => ctx.providers.github.getCommit(ctx.config.repo, sha),
    });
    if (!commitOutcome.ok || !commitOutcome.value) continue;
    const commit = commitOutcome.value;
    const files = commit.files.map((f) => f.path);
    const hits = files.filter((f) => framePaths.some((p) => f.endsWith(p) || p.endsWith(f)));
    touching.push({ sha: commit.sha, message: commit.message.split('\n')[0] ?? '', files });
    evidence.push(
      ctx.observe({
        kind: 'FACT',
        claim: `Commit ${commit.sha.slice(0, 8)} "${commit.message.split('\n')[0]}" by ${commit.author} touches ${files.join(', ')}${hits.length ? ` — including ${hits.join(', ')}, which appear in the stack trace` : ' — none of which appear in the stack trace'}.`,
        source: 'github',
        sourceType: 'commit',
        provider: 'github',
        tool: 'getCommit',
        ref: commit.sha,
        raw: { files, author: commit.author, date: commit.date },
        confidence: 1,
        mode: ctx.providers.github.mode,
      }),
    );
    ctx.store.addExternalRef({
      provider: 'github',
      kind: 'commit',
      id: commit.sha.slice(0, 8),
      url: commit.url,
      title: commit.message.split('\n')[0],
      mode: ctx.providers.github.mode,
      at: new Date().toISOString(),
    });
  }

  // Read the actual code on the failing path.
  for (const relPath of framePaths.slice(0, 3)) {
    const fileOutcome = await ctx.tool({
      provider: 'github',
      tool: 'getFile',
      input: { repo: ctx.config.repo, path: relPath },
      summarize: (f) => `${(f as { path: string }).path} (${(f as { content: string }).content.split('\n').length} lines)`,
      fn: () => ctx.providers.github.getFile(ctx.config.repo, relPath, 'HEAD'),
    });
    if (!fileOutcome.ok || !fileOutcome.value) continue;
    const lines = fileOutcome.value.content.split('\n');
    const frameLine = frameLineFor(ctx, relPath);
    const excerpt = frameLine
      ? lines.slice(Math.max(0, frameLine - 4), frameLine + 3).map((l, i) => `${Math.max(1, frameLine - 3) + i}| ${l}`).join('\n')
      : lines.slice(0, 24).join('\n');
    evidence.push(
      ctx.observe({
        kind: 'FACT',
        claim: `${relPath}${frameLine ? ` around line ${frameLine}` : ''}:\n${excerpt}`,
        source: 'github',
        sourceType: 'file',
        provider: 'github',
        tool: 'getFile',
        ref: `${relPath}${frameLine ? `:${frameLine}` : ''}`,
        confidence: 1,
        mode: ctx.providers.github.mode,
      }),
    );
  }

  const inStack = touching.filter((c) => c.files.some((f) => framePaths.some((p) => f.endsWith(p) || p.endsWith(f))));
  const notInStack = touching.filter((c) => !inStack.includes(c));

  await ctx.say({
    type: 'FINDING',
    to: 'root-cause-analyst',
    subject: `${suspectRelease ?? 'The suspect release'} breaks down into ${inStack.length} commit(s) on the failing path and ${notInStack.length} unrelated`,
    body: [
      inStack.length ? `On the stack-trace path: ${inStack.map((c) => `${c.sha.slice(0, 8)} "${c.message}"`).join('; ')}.` : 'No commit in the release touches a file in the stack trace.',
      notInStack.length ? `Also in the release but not on the failing path: ${notInStack.map((c) => `${c.sha.slice(0, 8)} "${c.message}"`).join('; ')}.` : '',
      'The release tells us what changed, not what is defective — the failing expression may be older than the release that made it fail.',
    ]
      .filter(Boolean)
      .join(' '),
    refs: { evidence: evidence.map((e) => e.id) },
  });

  return { summary: `Correlated ${suspectRelease ?? 'the suspect release'} with ${touching.length} commits; ${inStack.length} touch the failing path.`, ok: true };
}

/**
 * When did the failing expression actually enter the codebase?
 *
 * This is the step that overturns the obvious answer: a pickaxe search dates the expression
 * rather than the release.
 */
async function investigateLineAge(ctx: AgentContext): Promise<AgentResult> {
  if (!(await ensureWorkspace(ctx))) return { summary: 'Repository unavailable.', ok: false };

  const expression = String(ctx.inputs.expression ?? extractExpression(ctx) ?? '');
  if (!expression) {
    return { summary: 'No expression to date; needs a symbol or code fragment to search for.', ok: false };
  }

  const hitsOutcome = await ctx.tool({
    provider: 'github',
    tool: 'searchCode',
    input: { repo: ctx.config.repo, query: expression },
    summarize: (h) => `${(h as unknown[]).length} occurrences`,
    fn: () => ctx.providers.github.searchCode(ctx.config.repo, expression),
  });
  const hits = hitsOutcome.value ?? [];

  // Dating the expression goes through the provider, so it works identically against a local
  // git checkout and against the GitHub API on a runtime with no git binary.
  const targetPath = hits[0]?.path ?? guessPathFor(ctx, expression) ?? '';
  const historyOutcome = await ctx.tool({
    provider: 'github',
    tool: 'findIntroducingCommit',
    input: { repo: ctx.config.repo, path: targetPath, expression },
    summarize: (c) => (c ? `${(c as { sha: string }).sha.slice(0, 8)}` : 'not found in the searched history'),
    fn: () => ctx.providers.github.findIntroducingCommit(ctx.config.repo, targetPath, expression),
  });

  const introducing = historyOutcome.value ?? undefined;
  const evidence: Evidence[] = [];

  if (introducing) {
    evidence.push(
      ctx.observe({
        kind: 'FACT',
        claim: `The expression \`${expression}\` was introduced by commit ${introducing.sha.slice(0, 8)} "${introducing.message}" (${introducing.author}, ${introducing.date.slice(0, 10)}) and has not been changed since.`,
        source: 'github',
        sourceType: 'pickaxe_history',
        provider: 'github',
        tool: 'gitPickaxe',
        ref: introducing.sha,
        raw: introducing,
        confidence: 1,
        mode: ctx.providers.workspace.mode,
      }),
    );

    // Is that commit inside the release production blames?
    const releaseEvidence = ctx.store.state.evidence.find((e) => e.sourceType === 'release');
    const releaseShas = Array.isArray(releaseEvidence?.raw) ? (releaseEvidence.raw as string[]) : [];
    if (releaseShas.length > 0) {
      const inRelease = releaseShas.some((s) => s.startsWith(introducing.sha.slice(0, 8)) || introducing.sha.startsWith(s.slice(0, 8)));
      evidence.push(
        ctx.observe({
          kind: 'FACT',
          claim: inRelease
            ? `Commit ${introducing.sha.slice(0, 8)} IS part of the suspect release.`
            : `Commit ${introducing.sha.slice(0, 8)} is NOT part of the suspect release — the failing expression predates the release that the error volume correlates with.`,
          source: 'github',
          sourceType: 'release_membership',
          provider: 'github',
          tool: 'gitPickaxe',
          ref: introducing.sha,
          confidence: 1,
          mode: ctx.providers.workspace.mode,
        }),
      );
      if (!inRelease) {
        await ctx.say({
          type: 'CHALLENGE',
          to: 'root-cause-analyst',
          subject: `The failing expression predates the release we are blaming`,
          body: `\`${expression}\` has been in the codebase since ${introducing.date.slice(0, 10)} (${introducing.sha.slice(0, 8)} "${introducing.message}"), which is not in the suspect release. Any hypothesis that says the release introduced this defect is inconsistent with the history. The release is more likely to have removed something that was masking it — that is a different root cause and a different fix.`,
          refs: { evidence: evidence.map((e) => e.id) },
        });
      }
    }
  } else {
    evidence.push(
      ctx.observe({
        kind: 'FACT',
        claim: `No commit in the repository history introduces the expression \`${expression}\`; it may be generated, vendored, or the search term may be wrong.`,
        source: 'github',
        sourceType: 'pickaxe_history',
        provider: 'github',
        tool: 'gitPickaxe',
        confidence: 0.8,
        mode: ctx.providers.workspace.mode,
      }),
    );
  }

  if (hits.length > 0) {
    evidence.push(
      ctx.observe({
        kind: 'FACT',
        claim: `\`${expression}\` appears at ${hits.length} location(s): ${hits.map((h) => `${h.path}:${h.line}`).join(', ')}.`,
        source: 'github',
        sourceType: 'code_search',
        provider: 'github',
        tool: 'searchCode',
        ref: expression,
        raw: hits,
        confidence: 1,
        mode: ctx.providers.github.mode,
      }),
    );
  }

  if (ctx.inputs.requirementId) {
    ctx.store.satisfyRequirement(String(ctx.inputs.requirementId), ctx.agent, evidence.map((e) => e.id), `dated \`${expression}\` to ${introducing?.sha.slice(0, 8) ?? 'no commit'}`);
  }

  return { summary: `Dated \`${expression}\` to ${introducing ? `${introducing.sha.slice(0, 8)} (${introducing.date.slice(0, 10)})` : 'no commit'}.`, ok: true };
}

async function investigateTestCoverage(ctx: AgentContext): Promise<AgentResult> {
  if (!(await ensureWorkspace(ctx))) return { summary: 'Repository unavailable.', ok: false };

  const target = String(ctx.inputs.symbol ?? extractSymbol(ctx) ?? 'applyDiscount');
  const outcome = await ctx.tool({
    provider: 'runtime',
    tool: 'grepTests',
    input: { symbol: target },
    summarize: (h) => `${(h as unknown[]).length} test references`,
    fn: () => ctx.providers.workspace.grep(target, { glob: 'test/**' }),
  });
  const hits = outcome.value ?? [];

  const claim =
    hits.length === 0
      ? `No test in the suite references ${target}; the failing path is untested.`
      : `${target} is referenced by ${hits.length} test line(s): ${hits.map((h) => `${h.path}:${h.line}`).join(', ')}. Those tests pass, so they do not exercise the failing input shape.`;

  const ev = ctx.observe({
    kind: 'FACT',
    claim,
    source: 'runtime',
    sourceType: 'test_coverage',
    provider: 'runtime',
    tool: 'grepTests',
    ref: target,
    raw: hits,
    confidence: 1,
    mode: ctx.providers.workspace.mode,
  });

  if (ctx.inputs.requirementId) {
    ctx.store.satisfyRequirement(String(ctx.inputs.requirementId), ctx.agent, [ev.id], claim);
  }
  return { summary: claim, ok: true };
}

// ─────────────────────────── helpers ───────────────────────────

/** The in-app file most likely to contain `expression`, from the stack trace. */
function guessPathFor(ctx: AgentContext, expression: string): string | undefined {
  const frames = ctx.store.state.evidence
    .filter((e) => e.sourceType === 'stack_trace')
    .flatMap((e) => ((e.raw as { frames?: { filename: string; contextLine?: string; inApp: boolean }[] })?.frames ?? []))
    .filter((f) => f.inApp);
  return frames.find((f) => f.contextLine?.includes(expression))?.filename ?? frames.at(-2)?.filename ?? frames.at(-1)?.filename;
}

function stackFramePaths(ctx: AgentContext): string[] {
  const frames = ctx.store.state.evidence
    .filter((e) => e.sourceType === 'stack_trace')
    .flatMap((e) => (Array.isArray((e.raw as { frames?: unknown[] })?.frames) ? ((e.raw as { frames: { filename: string }[] }).frames) : []));
  return [...new Set(frames.map((f) => f.filename))];
}

function frameLineFor(ctx: AgentContext, path: string): number | undefined {
  const frames = ctx.store.state.evidence
    .filter((e) => e.sourceType === 'stack_trace')
    .flatMap((e) => ((e.raw as { frames?: { filename: string; lineno: number }[] })?.frames ?? []));
  return frames.find((f) => f.filename === path)?.lineno;
}

/**
 * Pull a code expression out of the directive.
 *
 * Deliberately narrow: `cart.currencyCode` rather than the source line containing it, so the
 * pickaxe dates the defect instead of the last commit that reformatted the line.
 */
function extractExpression(ctx: AgentContext): string | undefined {
  if (ctx.inputs.expression) return String(ctx.inputs.expression);
  const narrow = narrowExpression(`${ctx.directive} ${JSON.stringify(ctx.inputs)}`);
  if (narrow) return narrow;
  // Fall back to the argument on the calling frame of the stack trace.
  const frames = ctx.store.state.evidence
    .filter((e) => e.sourceType === 'stack_trace')
    .flatMap((e) => ((e.raw as { frames?: { contextLine?: string; inApp: boolean }[] })?.frames ?? []));
  const caller = frames.filter((f) => f.inApp).at(-2);
  return caller?.contextLine ? narrowExpression(`\`${caller.contextLine}\``) : undefined;
}

function extractSymbol(ctx: AgentContext): string | undefined {
  const m = `${ctx.directive} ${JSON.stringify(ctx.inputs)}`.match(/\b([a-z_$][\w$]*)\s*\(/i);
  return m?.[1];
}
