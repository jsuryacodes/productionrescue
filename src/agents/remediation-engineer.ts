import { id, now } from '@/core/ids';
import { assertAuthorized, AuthorizationError, classifyRisk } from '@/core/authz';
import type { Agent, AgentContext } from '@/core/context';
import type { ActionResult, AgentResult, FileChange, ProposedAction, RiskAssessment, TestRun } from '@/core/types';

/**
 * Remediation Engineer.
 *
 * Designs the change, proposes it for authorization, and — only once authorized — actually
 * edits files, writes a regression test and runs the suite. It reports what the tools
 * returned. It never reports success it has not observed.
 */
export const remediationEngineer: Agent = {
  id: 'remediation-engineer',
  role: 'Remediation',
  description: 'Designs and applies code remediation, writes regression tests, runs the suite, and opens a pull request once authorized.',
  capabilities: [
    'design a patch from a confirmed root cause',
    'propose a code change for authorization',
    'apply an authorized change to a branch',
    'write a regression test for the reported failure',
    'run the project test suite',
    'commit and open a pull request',
  ],

  async run(ctx: AgentContext): Promise<AgentResult> {
    if (ctx.inputs.execute && ctx.inputs.actionId) return executeAction(ctx, String(ctx.inputs.actionId));
    if (ctx.inputs.redesign) return designPatch(ctx, { redesignOf: String(ctx.inputs.actionId ?? '') });
    return designPatch(ctx, {});
  },
};

// ─────────────────────────── design ───────────────────────────

interface PatchPlan {
  kind: 'caller-fix' | 'callee-default' | 'unknown';
  file: string;
  find: string;
  replace: string;
  explanation: string;
  /** Files the patch will touch, including the regression test. */
  files: string[];
  confidence: number;
  rejected?: string;
  /**
   * Existing tests that assert the defective shape. These are renamed, never weakened —
   * an agent that deletes assertions to go green is worse than one that fixes nothing.
   */
  testEdits?: { path: string; find: string; replace: string }[];
}

async function designPatch(ctx: AgentContext, opts: { redesignOf?: string }): Promise<AgentResult> {
  const confirmed = ctx.store.state.hypotheses.find((h) => h.status === 'CONFIRMED');
  if (!confirmed) {
    await ctx.say({
      type: 'CHALLENGE',
      to: 'root-cause-analyst',
      subject: 'No confirmed root cause to remediate',
      body: 'I will not write a patch against an unconfirmed hypothesis. Confirm a cause, or tell me which evidence gap is blocking it.',
    });
    return { summary: 'Refused to design a patch without a confirmed root cause.', ok: true };
  }

  await ensureWorkspace(ctx);
  const plan = await planPatch(ctx, confirmed.statement);

  if (plan.kind === 'unknown') {
    await ctx.say({
      type: 'REQUEST',
      to: 'dependency-investigator',
      subject: 'Cannot derive a safe patch from the current evidence',
      body: `The confirmed cause is "${confirmed.statement}" but the evidence does not tell me which expression to change. ${plan.explanation}`,
      refs: { hypothesis: [confirmed.id] },
    });
    return { summary: 'Insufficient evidence to derive a patch; requested more.', ok: true };
  }

  // Read the target file and confirm the edit is unambiguous *before* proposing it.
  const fileOutcome = await ctx.tool({
    provider: 'runtime',
    tool: 'readFile',
    input: { path: plan.file },
    fn: () => ctx.providers.workspace.readFile(plan.file),
  });
  if (!fileOutcome.ok || fileOutcome.value === undefined) {
    return { summary: `Cannot read ${plan.file}: ${fileOutcome.error?.class}`, ok: false, error: fileOutcome.error };
  }
  const occurrences = fileOutcome.value.split(plan.find).length - 1;
  if (occurrences !== 1) {
    ctx.observe({
      kind: 'FACT',
      claim: `The intended edit target \`${plan.find}\` occurs ${occurrences} time(s) in ${plan.file}; an unambiguous single-site edit is not possible.`,
      source: 'runtime',
      sourceType: 'patch_design',
      provider: 'runtime',
      tool: 'readFile',
      ref: plan.file,
      confidence: 1,
      mode: ctx.providers.workspace.mode,
    });
    return { summary: `Edit target is ambiguous in ${plan.file} (${occurrences} occurrences); refusing to patch blindly.`, ok: false };
  }

  const testFile = regressionTestPath(ctx);
  const files = [plan.file, testFile, ...new Set((plan.testEdits ?? []).map((e) => e.path))];
  const risk = assessRisk(ctx, plan, files);

  const action = ctx.store.proposeAction({
    actionClass: 'MODIFY_CODE',
    title: `Fix ${plan.file}: ${plan.explanation}`,
    description: [
      `Change: in ${plan.file}, replace \`${plan.find}\` with \`${plan.replace}\`.`,
      `Add: ${testFile} — a regression test reproducing the reported failure.`,
      plan.testEdits?.length
        ? `Also correcting ${plan.testEdits.length} existing test fixture(s) in ${[...new Set(plan.testEdits.map((e) => e.path))].join(', ')} that construct the object with the misnamed field — these encode the defect and would otherwise fail. Field name only; no assertion is changed or removed.`
        : '',
      plan.rejected ? `Considered and rejected: ${plan.rejected}` : '',
    ]
      .filter(Boolean)
      .join(' '),
    proposedBy: ctx.agent,
    target: { provider: 'github', resource: ctx.config.repo, identifiers: { branch: remediationBranch(ctx), base: ctx.config.baseBranch } },
    payload: {
      files,
      branch: remediationBranch(ctx),
      base: ctx.config.baseBranch,
      edits: [{ path: plan.file, find: plan.find, replace: plan.replace }, ...(plan.testEdits ?? [])],
      newFiles: [{ path: testFile, content: regressionTestSource(ctx) }],
      testCommand: ctx.config.testCommand ?? 'npm test',
    },
    rationale: `${confirmed.statement} ${plan.explanation}`,
    evidenceIds: [...confirmed.supportingEvidence, ...ctx.store.state.evidence.filter((e) => e.sourceType === 'blast_radius' || e.sourceType === 'field_analysis').map((e) => e.id)],
    hypothesisId: confirmed.id,
    risk,
    supersedes: opts.redesignOf || undefined,
  });

  ctx.store.state.remediation.status = 'AWAITING_AUTHORIZATION';
  ctx.store.setPhase('GUARDIAN_REVIEW', ctx.agent, 'remediation proposed');

  await ctx.say({
    type: 'ACTION_PROPOSED',
    to: 'guardian',
    subject: `${opts.redesignOf ? 'Revised remediation' : 'Remediation'} for ${confirmed.id}: ${plan.explanation}`,
    body: [
      `Patch: ${plan.file} — \`${plan.find}\` → \`${plan.replace}\` (single occurrence, verified).`,
      `Regression test: ${testFile}.`,
      plan.testEdits?.length
        ? `Note: ${plan.testEdits.length} existing test fixture(s) construct the object with the misnamed field and must be renamed too. I am changing field names only — no assertion is touched. Please check that specifically.`
        : '',
      plan.rejected ? `I rejected the alternative: ${plan.rejected}` : '',
      `Blast radius as I assess it: ${risk.blastRadius}. Reversible: ${risk.reversible}.`,
      opts.redesignOf ? `This supersedes ${opts.redesignOf} and addresses the feedback on it.` : '',
      'Nothing has been written to disk. Awaiting authorization.',
    ]
      .filter(Boolean)
      .join(' '),
    refs: { action: [action.id], hypothesis: [confirmed.id] },
  });

  return { summary: `Proposed ${plan.kind} patch to ${plan.file} plus a regression test; awaiting Guardian.`, ok: true };
}

/**
 * The patch is derived from evidence, not chosen from a menu.
 *
 * With blast-radius evidence showing the shared function has other correct callers, the only
 * safe change is at the deviating call site. Without that evidence, the cheap callee-side
 * default looks reasonable — which is exactly the change the Guardian exists to catch.
 */
async function planPatch(ctx: AgentContext, rootCause: string): Promise<PatchPlan> {
  const evidence = ctx.store.state.evidence;
  // Two distinct claims: which field is never assigned, and which field it should have been.
  const mismatch = evidence.find((e) => e.sourceType === 'field_analysis' && /is a name mismatch against `\w+`/.test(e.claim));
  const neverAssigned = evidence.find((e) => e.sourceType === 'field_analysis' && /is read at .* never assigned/s.test(e.claim));
  const wrongField =
    /The read of `(\w+)` is a name mismatch/.exec(mismatch?.claim ?? '')?.[1] ??
    /field `(\w+)` is read/.exec(neverAssigned?.claim ?? '')?.[1];
  const rightField = /name mismatch against `(\w+)`/.exec(mismatch?.claim ?? '')?.[1];
  const blastRadius = evidence.find((e) => e.sourceType === 'blast_radius');
  const otherCallersRely = /would silently alter behaviour for (\d+) correct caller/.exec(blastRadius?.claim ?? '');
  const conformingCount = otherCallersRely ? Number(otherCallersRely[1]) : 0;

  // Locate the deviating call site from the stack trace's calling frame.
  const frames = evidence
    .filter((e) => e.sourceType === 'stack_trace')
    .flatMap((e) => ((e.raw as { frames?: { filename: string; lineno: number; function: string; contextLine?: string; inApp: boolean }[] })?.frames ?? []))
    .filter((f) => f.inApp);
  const caller = frames.at(-2);
  const callee = frames.at(-1);

  if (wrongField && rightField && wrongField !== rightField && caller?.contextLine) {
    const line = caller.contextLine.trim().replace(/,$/, '');
    const target = new RegExp(`\\.${wrongField}\\b`);
    if (target.test(line)) {
      // Existing tests may construct the object using the misnamed field. Those tests encode
      // the defect: they will start failing the moment the call site is corrected, and the
      // honest fix is to correct the field name in them too — without touching an assertion.
      const testHits = await ctx.tool({
        provider: 'runtime',
        tool: 'findDefectiveFixtures',
        input: { field: wrongField },
        fn: () => ctx.providers.workspace.grep(`\\b${wrongField}\\s*:`, { glob: 'test/**' }),
      });
      const testEdits = (testHits.value ?? []).map((h) => ({
        path: h.path,
        find: h.text,
        replace: h.text.replace(new RegExp(`\\b${wrongField}\\s*:`), `${rightField}:`),
      }));

      return {
        kind: 'caller-fix',
        file: caller.filename,
        find: line,
        replace: line.replace(target, `.${rightField}`),
        testEdits,
        explanation: `${caller.filename} reads \`.${wrongField}\`, which is never assigned; the field is \`.${rightField}\`. Correcting the call site fixes the reported failure without changing any shared contract.`,
        files: [caller.filename],
        confidence: 0.9,
        rejected:
          conformingCount > 0
            ? `defaulting the second argument of ${callee?.function ?? 'the shared formatter'} — it would silently change output for ${conformingCount} caller(s) that pass it correctly, converting a visible crash into a wrong-value bug`
            : undefined,
      };
    }
  }

  // No evidence about who else depends on the shared function: the cheap change looks fine.
  if (callee && caller?.contextLine && !blastRadius) {
    const calleeFile = callee.filename;
    const contentOutcome = await ctx.tool({
      provider: 'runtime',
      tool: 'readFile',
      input: { path: calleeFile },
      fn: () => ctx.providers.workspace.readFile(calleeFile),
    });
    const content = contentOutcome.value ?? '';
    const signature = new RegExp(`function ${callee.function}\\(([^)]*)\\)`).exec(content);
    if (signature?.[1]) {
      const params = signature[1].split(',').map((p) => p.trim());
      const last = params.at(-1);
      if (last && !last.includes('=')) {
        return {
          kind: 'callee-default',
          file: calleeFile,
          find: `function ${callee.function}(${signature[1]})`,
          replace: `function ${callee.function}(${[...params.slice(0, -1), `${last} = 'USD'`].join(', ')})`,
          explanation: `Give ${callee.function} a default for \`${last}\` so it stops throwing when a caller omits it.`,
          files: [calleeFile],
          confidence: 0.45,
        };
      }
    }
  }

  return {
    kind: 'unknown',
    file: '',
    find: '',
    replace: '',
    explanation: `Root cause "${rootCause}" does not name a single expression I can change safely. I need the deviating call site and the field or argument that is wrong.`,
    files: [],
    confidence: 0.2,
  };
}

function assessRisk(ctx: AgentContext, plan: PatchPlan, files: string[]): RiskAssessment {
  const blast = ctx.store.state.evidence.find((e) => e.sourceType === 'blast_radius');
  const isShared = plan.kind === 'callee-default';
  return {
    level: isShared ? 'HIGH' : classifyRisk('MODIFY_CODE'),
    blastRadius: isShared
      ? `changes a shared module used by multiple callers${blast ? `; ${blast.claim}` : '; the set of callers has not been established'}`
      : `one call site in ${plan.file} plus a new test file; no shared contract changes`,
    reversible: true,
    affects: files,
    requiresVerification: true,
    notes: [
      `patch kind: ${plan.kind}`,
      `designer confidence: ${plan.confidence.toFixed(2)}`,
      plan.rejected ? `alternative rejected: ${plan.rejected}` : 'no alternative was rejected',
      blast ? 'blast radius evidence is on file' : 'no blast radius evidence has been gathered',
    ],
  };
}

// ─────────────────────────── execution ───────────────────────────

async function executeAction(ctx: AgentContext, actionId: string): Promise<AgentResult> {
  const action = ctx.store.action(actionId);
  if (!action) return { summary: `Action ${actionId} not found.`, ok: false };

  // Authorization is checked here, immediately before any side effect, from the action's own
  // recorded state. An agent cannot talk its way past this.
  try {
    assertAuthorized(action, ctx.policy);
  } catch (err) {
    const message = err instanceof AuthorizationError ? err.message : String(err);
    ctx.store.denyAuthorization(actionId, message);
    await ctx.say({
      type: 'STATUS',
      to: 'guardian',
      subject: `Execution refused for ${actionId}`,
      body: `The authorization layer refused this action: ${message}`,
      refs: { action: [actionId] },
    });
    return { summary: `Execution refused: ${message}`, ok: false };
  }

  if (ctx.store.alreadyExecuted(action)) {
    // Idempotency: the same logical change must not be applied twice.
    ctx.store.record('NOTE', ctx.agent, `Skipped duplicate execution of ${actionId} (idempotency key already executed)`, { actionId, idempotencyKey: action.idempotencyKey });
    return { summary: 'Action already executed; skipped as a duplicate.', ok: true };
  }

  ctx.store.setActionStatus(actionId, 'EXECUTING', ctx.agent, 'authorized, applying');
  const started = Date.now();

  if (action.actionClass === 'CREATE_PR') return openPullRequest(ctx, action, started);
  return applyCodeChange(ctx, action, started);
}

async function applyCodeChange(ctx: AgentContext, action: ProposedAction, started: number): Promise<AgentResult> {
  ctx.store.state.remediation.status = 'APPLYING';
  ctx.store.state.remediation.attempts += 1;
  ctx.store.setPhase('REMEDIATION', ctx.agent, 'applying authorized change');

  const branch = String(action.payload.branch);
  const edits = (action.payload.edits ?? []) as { path: string; find: string; replace: string }[];
  const newFiles = (action.payload.newFiles ?? []) as { path: string; content: string }[];

  const branchOutcome = await ctx.tool({
    provider: 'runtime',
    tool: 'createBranch',
    input: { branch },
    fn: () => ctx.providers.workspace.createBranch(branch),
  });
  if (!branchOutcome.ok) {
    return failAction(ctx, action, started, `Could not create branch ${branch}: ${branchOutcome.error?.message}`, branchOutcome.error);
  }

  for (const edit of [...edits].sort((a, b) => b.find.length - a.find.length)) {
    const read = await ctx.tool({
      provider: 'runtime',
      tool: 'readFile',
      input: { path: edit.path },
      fn: () => ctx.providers.workspace.readFile(edit.path),
    });
    if (!read.ok || read.value === undefined) {
      return failAction(ctx, action, started, `Could not read ${edit.path}`, read.error);
    }
    if (read.value.split(edit.find).length - 1 !== 1) {
      return failAction(ctx, action, started, `Edit target in ${edit.path} is no longer unique; refusing to apply.`);
    }
    const write = await ctx.tool({
      provider: 'runtime',
      tool: 'writeFile',
      input: { path: edit.path },
      fn: () => ctx.providers.workspace.writeFile(edit.path, read.value!.replace(edit.find, edit.replace)),
    });
    if (!write.ok) return failAction(ctx, action, started, `Could not write ${edit.path}`, write.error);
  }

  for (const file of newFiles) {
    const write = await ctx.tool({
      provider: 'runtime',
      tool: 'writeFile',
      input: { path: file.path },
      fn: () => ctx.providers.workspace.writeFile(file.path, file.content),
    });
    if (!write.ok) return failAction(ctx, action, started, `Could not write ${file.path}`, write.error);
  }

  // Run the real suite. The result is whatever the runner says.
  const testRun = await runSuite(ctx, String(action.payload.testCommand ?? 'npm test'));
  ctx.store.addTestRun(testRun);

  const diffOutcome = await ctx.tool({
    provider: 'runtime',
    tool: 'diff',
    input: {},
    summarize: (d) => `${String(d).split('\n').length} diff lines`,
    fn: () => ctx.providers.workspace.diff(),
  });
  const changedOutcome = await ctx.tool({
    provider: 'runtime',
    tool: 'changedFiles',
    input: {},
    fn: () => ctx.providers.workspace.changedFiles(),
  });

  const diff = diffOutcome.value ?? '';
  const changes: FileChange[] = (changedOutcome.value ?? []).map((f) => ({
    path: f.path,
    changeType: f.status === 'added' ? 'added' : 'modified',
    additions: f.additions,
    deletions: f.deletions,
    diff: extractFileDiff(diff, f.path),
  }));
  ctx.store.state.remediation.files = changes;
  ctx.store.state.remediation.branch = branch;
  ctx.store.state.remediation.mode = ctx.providers.workspace.mode;

  if (!testRun.passed) {
    // A failing suite is not a remediation. Revert so no half-fix is left behind.
    await ctx.tool({ provider: 'runtime', tool: 'reset', input: {}, fn: () => ctx.providers.workspace.reset() });
    ctx.store.state.remediation.status = 'FAILED';
    ctx.store.state.remediation.files = [];
    const result: ActionResult = {
      ok: false,
      mode: ctx.providers.workspace.mode,
      summary: `Applied the change, but the suite failed (${testRun.failed}/${testRun.total} failing). Reverted the working tree.`,
      at: now(),
      durationMs: Date.now() - started,
      data: { testCommand: testRun.command, exitCode: testRun.exitCode },
    };
    ctx.store.recordActionResult(action.id, result);
    ctx.observe({
      kind: 'FACT',
      claim: `The proposed change does not pass the suite: ${testRun.failed} of ${testRun.total} tests failed running \`${testRun.command}\`.`,
      source: 'runtime',
      sourceType: 'test_run',
      provider: 'runtime',
      tool: 'runTests',
      ref: testRun.id,
      raw: { stdout: testRun.stdout.slice(-2000) },
      confidence: 1,
      mode: ctx.providers.workspace.mode,
    });
    await ctx.say({
      type: 'ACTION_RESULT',
      to: 'root-cause-analyst',
      subject: `Remediation failed its own test suite (${testRun.failed}/${testRun.total} failing)`,
      body: `I applied the change and ran \`${testRun.command}\`. It failed. I reverted the working tree; nothing is left applied. This is evidence against the cause the patch was built on, not a reason to retry the same patch.`,
      refs: { action: [action.id] },
    });
    return { summary: `Remediation failed the suite (${testRun.failed}/${testRun.total}); reverted.`, ok: false };
  }

  const commitOutcome = await ctx.tool({
    provider: 'runtime',
    tool: 'commit',
    input: { branch },
    summarize: (c) => (c as { sha: string }).sha.slice(0, 8),
    fn: () => ctx.providers.workspace.commit(commitMessage(ctx, action)),
  });

  ctx.store.state.remediation.commitSha = commitOutcome.value?.sha;
  ctx.store.state.remediation.status = 'APPLIED';
  ctx.store.state.remediation.summary = `${changes.length} file(s) changed on ${branch}: ${changes.map((c) => `${c.path} (+${c.additions}/-${c.deletions})`).join(', ')}. Suite: ${testRun.total - testRun.failed}/${testRun.total} passing.`;

  const result: ActionResult = {
    ok: true,
    mode: ctx.providers.workspace.mode,
    summary: ctx.store.state.remediation.summary,
    at: now(),
    durationMs: Date.now() - started,
    data: { branch, commit: commitOutcome.value?.sha, files: changes.map((c) => c.path), tests: { total: testRun.total, failed: testRun.failed } },
  };
  ctx.store.recordActionResult(action.id, result);

  ctx.observe({
    kind: 'ACTION',
    claim: `Applied the authorized change on branch ${branch} (${commitOutcome.value?.sha.slice(0, 8) ?? 'uncommitted'}): ${changes.map((c) => c.path).join(', ')}. \`${testRun.command}\` passed ${testRun.total - testRun.failed}/${testRun.total}.`,
    source: 'runtime',
    sourceType: 'code_change',
    provider: 'runtime',
    tool: 'commit',
    ref: commitOutcome.value?.sha,
    confidence: 1,
    mode: ctx.providers.workspace.mode,
  });

  await ctx.say({
    type: 'ACTION_RESULT',
    to: 'verification-engineer',
    subject: `Change applied on ${branch} — ${changes.length} file(s), suite green, not yet verified`,
    body: `${ctx.store.state.remediation.summary} I ran the suite myself and it passed, but my own test run is not verification. Please verify independently: in particular, confirm the new test actually fails without the fix, and that the change is scoped to the root cause.`,
    refs: { action: [action.id] },
  });

  // The PR is a separate, more consequential action and gets its own authorization decision.
  await proposePullRequest(ctx, action, changes, testRun);

  return { summary: ctx.store.state.remediation.summary, ok: true };
}

async function proposePullRequest(ctx: AgentContext, sourceAction: ProposedAction, changes: FileChange[], testRun: TestRun): Promise<void> {
  const confirmed = ctx.store.state.hypotheses.find((h) => h.status === 'CONFIRMED');
  const branch = String(sourceAction.payload.branch);
  const action = ctx.store.proposeAction({
    actionClass: 'CREATE_PR',
    title: `Open a pull request from ${branch} into ${ctx.config.baseBranch}`,
    description: `Publish the applied remediation for review. ${changes.length} file(s), ${testRun.total - testRun.failed}/${testRun.total} tests passing.`,
    proposedBy: ctx.agent,
    target: { provider: 'github', resource: ctx.config.repo, identifiers: { head: branch, base: ctx.config.baseBranch } },
    payload: {
      repo: ctx.config.repo,
      head: branch,
      base: ctx.config.baseBranch,
      files: changes.map((c) => c.path),
      title: `fix(${changes[0]?.path.split('/').pop()?.replace(/\.\w+$/, '') ?? 'checkout'}): ${confirmed ? shortCause(confirmed.statement) : 'production regression'}`,
      body: prBody(ctx, changes, testRun),
      draft: true,
    },
    rationale: 'The change is applied and green locally; publishing it for human review is the next step.',
    evidenceIds: ctx.store.state.evidence.filter((e) => e.sourceType === 'code_change' || e.sourceType === 'root_cause').map((e) => e.id),
    hypothesisId: confirmed?.id,
    risk: {
      level: 'MEDIUM',
      blastRadius: `opens a draft pull request on ${ctx.config.repo}; no code is merged or deployed`,
      reversible: true,
      affects: changes.map((c) => c.path),
      requiresVerification: true,
      notes: ['draft PR only', 'merge requires separate human authorization'],
    },
  });
  await ctx.say({
    type: 'ACTION_PROPOSED',
    to: 'guardian',
    subject: `Publish the remediation as a draft pull request`,
    body: `Branch ${branch} is committed and the suite is green. Requesting authorization to open a draft PR into ${ctx.config.baseBranch}. Merge is not requested and is not permitted without human authorization.`,
    refs: { action: [action.id] },
  });
}

async function openPullRequest(ctx: AgentContext, action: ProposedAction, started: number): Promise<AgentResult> {
  const repo = String(action.payload.repo);
  const head = String(action.payload.head);

  const pushOutcome = await ctx.tool({
    provider: 'github',
    tool: 'pushBranch',
    input: { repo, branch: head },
    timeoutMs: 120_000,
    fn: () => ctx.providers.github.pushBranch({ repo, branch: head, workspaceDir: ctx.providers.workspace.dir(), idempotencyKey: action.idempotencyKey }),
  });

  if (!pushOutcome.ok) {
    // A push failure does not invalidate the fix; it limits how far it can travel.
    ctx.store.state.remediation.status = 'APPLIED';
    ctx.store.recordActionResult(action.id, {
      ok: false,
      mode: 'FAILED',
      summary: `Branch ${head} could not be pushed: ${pushOutcome.error?.class}. The change remains committed locally and unpublished.`,
      at: now(),
      durationMs: Date.now() - started,
      error: pushOutcome.error,
    });
    await ctx.say({
      type: 'ACTION_RESULT',
      to: 'comms-agent',
      subject: `Could not publish the branch (${pushOutcome.error?.class})`,
      body: `The fix is committed locally on ${head} but could not be pushed. The incident must not be reported as "PR raised".`,
      refs: { action: [action.id] },
    });
    return { summary: `Push failed: ${pushOutcome.error?.message}`, ok: false, error: pushOutcome.error };
  }

  const prOutcome = await ctx.tool({
    provider: 'github',
    tool: 'createPullRequest',
    input: { repo, head, base: action.payload.base },
    fn: () =>
      ctx.providers.github.createPullRequest({
        repo,
        head,
        base: String(action.payload.base),
        title: String(action.payload.title),
        body: String(action.payload.body),
        draft: Boolean(action.payload.draft),
        idempotencyKey: action.idempotencyKey,
      }),
  });

  if (!prOutcome.ok || !prOutcome.value) {
    ctx.store.recordActionResult(action.id, {
      ok: false,
      mode: 'FAILED',
      summary: `Pull request creation failed: ${prOutcome.error?.class} — ${prOutcome.error?.message}`,
      at: now(),
      durationMs: Date.now() - started,
      error: prOutcome.error,
    });
    return { summary: `PR creation failed: ${prOutcome.error?.message}`, ok: false, error: prOutcome.error };
  }

  const pr = prOutcome.value;
  const pushed = pushOutcome.value?.pushed ?? false;
  const mode = pushed && ctx.providers.github.mode === 'REAL' ? 'REAL' : 'SIMULATED';
  ctx.store.state.remediation.pr = { number: pr.number, url: pr.url, state: pr.state, mode, draft: pr.draft };
  ctx.store.state.remediation.status = 'PR_OPEN';
  ctx.store.addExternalRef({ provider: 'github', kind: 'pull_request', id: `#${pr.number}`, url: pr.url, title: pr.title, mode, at: now() });

  ctx.store.recordActionResult(action.id, {
    ok: true,
    mode,
    summary: `${mode === 'REAL' ? 'Opened' : 'Recorded'} draft PR #${pr.number} (${pr.url}).`,
    at: now(),
    durationMs: Date.now() - started,
    data: { number: pr.number, url: pr.url, pushed },
  });

  ctx.observe({
    kind: 'ACTION',
    claim: `Draft pull request #${pr.number} ${mode === 'REAL' ? `opened at ${pr.url}` : `recorded locally (not published to github.com): ${pr.url}`}.`,
    source: 'github',
    sourceType: 'pull_request',
    provider: 'github',
    tool: 'createPullRequest',
    ref: pr.url,
    confidence: 1,
    mode,
  });

  await ctx.say({
    type: 'ACTION_RESULT',
    to: 'ALL',
    subject: `Draft PR #${pr.number} ${mode === 'REAL' ? 'opened' : 'recorded locally'}`,
    body: `${pr.url}. A pull request is not a fix — the incident stays open until verification confirms the change addresses the root cause, and it is not resolved in production until this is merged and deployed.`,
    refs: { action: [action.id] },
  });

  return { summary: `Draft PR #${pr.number} (${mode}).`, ok: true };
}

// ─────────────────────────── helpers ───────────────────────────

async function ensureWorkspace(ctx: AgentContext): Promise<void> {
  try {
    ctx.providers.workspace.dir();
  } catch {
    await ctx.tool({
      provider: 'runtime',
      tool: 'prepareWorkspace',
      input: { repo: ctx.config.repo, baseBranch: ctx.config.baseBranch },
      timeoutMs: 120_000,
      fn: () => ctx.providers.workspace.prepare({ repo: ctx.config.repo, baseBranch: ctx.config.baseBranch }),
    });
  }
}

export async function runSuite(ctx: AgentContext, command: string): Promise<TestRun> {
  const outcome = await ctx.tool({
    provider: 'runtime',
    tool: 'runTests',
    input: { command },
    timeoutMs: Number(process.env.RESCUE_TEST_TIMEOUT_MS ?? 90_000),
    retries: 0,
    summarize: (r) => `exit ${(r as { exitCode: number | null }).exitCode}`,
    fn: () => ctx.providers.workspace.runTests(command),
  });

  const res = outcome.value;
  const stdout = res?.stdout ?? '';
  const counts = parseTestCounts(stdout);
  return {
    id: id('test'),
    command,
    cwd: safeDir(ctx),
    at: now(),
    durationMs: res?.durationMs ?? 0,
    // A suite that reported no tests proves nothing, so it is not a pass however it exited.
    passed: res?.exitCode === 0 && counts.total > 0,
    total: counts.total,
    failed: counts.failed,
    mode: ctx.providers.workspace.mode,
    runBy: ctx.agent,
    stdout: stdout.slice(-8000),
    stderr: (res?.stderr ?? outcome.error?.message ?? '').slice(-4000),
    exitCode: res?.exitCode ?? null,
  };
}

function safeDir(ctx: AgentContext): string {
  try {
    return ctx.providers.workspace.dir();
  } catch {
    return '(not prepared)';
  }
}

/**
 * Count tests from a runner's output.
 *
 * `node --test` emits TAP when piped on some hosts and its spec reporter (`✔`/`✖`) on others,
 * so a parser that knows only one format silently reports "0 of 0 passing" on the other. That
 * is worse than failing: a suite that appears to have run zero tests must never be mistaken
 * for a green one.
 */
export function parseTestCounts(stdout: string): { total: number; failed: number } {
  // TAP summary — `# tests 15` / `# fail 0`
  const tapTotal = Number(/^# tests (\d+)/m.exec(stdout)?.[1] ?? 0);
  if (tapTotal > 0) return { total: tapTotal, failed: Number(/^# fail (\d+)/m.exec(stdout)?.[1] ?? 0) };

  // Spec reporter summary — `ℹ tests 15` / `ℹ fail 0`
  const specTotal = Number(/^\s*ℹ\s*tests\s+(\d+)/m.exec(stdout)?.[1] ?? 0);
  if (specTotal > 0) return { total: specTotal, failed: Number(/^\s*ℹ\s*fail\s+(\d+)/m.exec(stdout)?.[1] ?? 0) };

  // Jest / Vitest — `Tests: 1 failed, 14 passed, 15 total`
  const jest = /Tests:\s+(?:(\d+) failed,\s*)?(?:(\d+) passed,\s*)?(\d+) total/.exec(stdout);
  if (jest) return { total: Number(jest[3]), failed: Number(jest[1] ?? 0) };

  // pytest — `14 passed, 1 failed`
  const pytestPassed = Number(/(\d+) passed/.exec(stdout)?.[1] ?? 0);
  const pytestFailed = Number(/(\d+) failed/.exec(stdout)?.[1] ?? 0);
  if (pytestPassed + pytestFailed > 0) return { total: pytestPassed + pytestFailed, failed: pytestFailed };

  // Last resort: count per-test marks from either reporter.
  const ok = (stdout.match(/^ok \d+/gm) ?? []).length + (stdout.match(/^\s*✔/gm) ?? []).length;
  const notOk = (stdout.match(/^not ok \d+/gm) ?? []).length + (stdout.match(/^\s*✖/gm) ?? []).length;
  return { total: ok + notOk, failed: notOk };
}

function remediationBranch(ctx: AgentContext): string {
  return `rescue/${ctx.store.state.id.toLowerCase().replace(/[^a-z0-9-]/g, '-')}`;
}

function regressionTestPath(ctx: AgentContext): string {
  const frames = ctx.store.state.evidence
    .filter((e) => e.sourceType === 'stack_trace')
    .flatMap((e) => ((e.raw as { frames?: { filename: string; inApp: boolean }[] })?.frames ?? []))
    .filter((f) => f.inApp);
  const caller = frames.at(-2);
  const base = caller?.filename.split('/').pop()?.replace(/\.\w+$/, '') ?? 'regression';
  return `test/${base}.regression.test.js`;
}

/**
 * The regression test is generated from production evidence: the module and function on the
 * failing path, and the currencies that actually appeared in the reported events.
 */
function regressionTestSource(ctx: AgentContext): string {
  const issueRef = ctx.store.state.signal.externalId;
  const currencies = observedCurrencies(ctx);
  const frames = ctx.store.state.evidence
    .filter((e) => e.sourceType === 'stack_trace')
    .flatMap((e) => ((e.raw as { frames?: { filename: string; function: string; inApp: boolean }[] })?.frames ?? []))
    .filter((f) => f.inApp);
  const caller = frames.at(-2);
  const callerModule = caller?.filename.replace(/^src\//, '').replace(/\.js$/, '') ?? 'discount';
  const fn = caller?.function ?? 'applyDiscount';

  return `'use strict';

// Regression test for ${issueRef}.
// Generated from the production events: the reported failure occurred in ${fn}() for carts
// carrying a coupon, across ${currencies.join(', ')}. The suite previously passed because it
// called ${fn}() with a hand-built object rather than a real cart.

const test = require('node:test');
const assert = require('node:assert');
const { createCart } = require('../src/cart');
const { ${fn} } = require('../src/${callerModule}');

const CURRENCIES = ${JSON.stringify(currencies)};

for (const currency of CURRENCIES) {
  test(\`${fn}: prices a real \${currency} cart with a coupon without throwing\`, () => {
    const cart = createCart({ id: 'cart_regression', currency, lines: [{ sku: 'SKU-1', unitAmountMinor: 10000, quantity: 1 }] });
    const result = ${fn}(cart, { code: 'SAVE10', percentOff: 10 });
    assert.strictEqual(result.totalMinor, 9000);
    assert.ok(typeof result.display === 'string' && result.display.length > 0, 'expected a rendered total');
  });

  test(\`${fn}: renders a \${currency} cart in its own currency, not a default\`, () => {
    const cart = createCart({ id: 'cart_regression', currency, lines: [{ sku: 'SKU-1', unitAmountMinor: 10000, quantity: 1 }] });
    const result = ${fn}(cart, { code: 'SAVE10', percentOff: 10 });
    // A fix that defaults the currency instead of passing the cart's own would pass the test
    // above and fail this one.
    assert.ok(
      currency === 'USD' || !result.display.includes('$'),
      \`\${currency} cart was rendered as USD: \${result.display}\`,
    );
  });
}
`;
}

function observedCurrencies(ctx: AgentContext): string[] {
  const claim = ctx.store.state.evidence.find((e) => /affected carts span/.test(e.claim))?.claim ?? '';
  const found = claim.match(/affected carts span ([A-Z, ]+)\./)?.[1]?.split(',').map((c) => c.trim()).filter(Boolean);
  return found?.length ? found : ['USD', 'EUR'];
}

function commitMessage(ctx: AgentContext, action: ProposedAction): string {
  const confirmed = ctx.store.state.hypotheses.find((h) => h.status === 'CONFIRMED');
  return [
    `fix: ${action.title}`,
    '',
    confirmed ? `Root cause: ${confirmed.statement}` : '',
    `Incident: ${ctx.store.state.id}`,
    `Production issue: ${ctx.store.state.signal.externalId}`,
    `Authorized by Guardian decision ${action.guardianDecisions.at(-1)?.id ?? 'n/a'}.`,
  ]
    .filter(Boolean)
    .join('\n');
}

function prBody(ctx: AgentContext, changes: FileChange[], testRun: TestRun): string {
  const s = ctx.store.state;
  const confirmed = s.hypotheses.find((h) => h.status === 'CONFIRMED');
  const guardian = s.actions.flatMap((a) => a.guardianDecisions);
  return [
    `## Incident ${s.id} — ${s.title}`,
    '',
    `**Production issue:** ${s.signal.externalId}`,
    `**Root cause:** ${confirmed?.statement ?? 'not confirmed'}`,
    '',
    '### Change',
    ...changes.map((c) => `- \`${c.path}\` (+${c.additions}/-${c.deletions})`),
    '',
    '### Tests',
    `\`${testRun.command}\` → ${testRun.total - testRun.failed}/${testRun.total} passing (exit ${testRun.exitCode}).`,
    '',
    '### Authorization',
    ...guardian.map((d) => `- ${d.verdict} — ${d.reasons[0] ?? ''}`),
    '',
    '### Ruled out',
    ...s.hypotheses.filter((h) => h.status === 'REFUTED').map((h) => `- ${h.statement}`),
    '',
    '_Raised by Production Rescue. This PR is a proposed fix under human review; it has not been merged or deployed._',
  ].join('\n');
}

function shortCause(statement: string): string {
  return statement.replace(/^The defect is in\s*/i, '').split(':')[0]!.slice(0, 70);
}

function extractFileDiff(fullDiff: string, path: string): string {
  const marker = `diff --git a/${path} b/${path}`;
  const start = fullDiff.indexOf(marker);
  if (start === -1) return '';
  const next = fullDiff.indexOf('\ndiff --git ', start + marker.length);
  return fullDiff.slice(start, next === -1 ? undefined : next);
}

async function failAction(ctx: AgentContext, action: ProposedAction, started: number, message: string, error?: import('@/core/types').StructuredError): Promise<AgentResult> {
  ctx.store.state.remediation.status = 'FAILED';
  ctx.store.recordActionResult(action.id, {
    ok: false,
    mode: 'FAILED',
    summary: message,
    at: now(),
    durationMs: Date.now() - started,
    error,
  });
  await ctx.say({
    type: 'ACTION_RESULT',
    to: 'incident-commander',
    subject: `Remediation could not be applied`,
    body: message,
    refs: { action: [action.id] },
  });
  return { summary: message, ok: false, error };
}
