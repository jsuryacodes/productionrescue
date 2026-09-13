import { id, now } from '@/core/ids';
import type { Agent, AgentContext } from '@/core/context';
import type { AgentResult, VerificationCheck } from '@/core/types';
import { runSuite } from './remediation-engineer';

/**
 * Test & Verification Engineer.
 *
 * Independent by construction: it re-runs everything itself rather than reading the
 * remediation's report, and the store records whether the verifier and the remediator were
 * the same agent.
 *
 * The check that matters most is the one engineers usually skip: proving the new regression
 * test actually fails without the fix. A test that passes before and after proves nothing,
 * and a suite that goes green because the test is vacuous is worse than no test at all.
 */
export const verificationEngineer: Agent = {
  id: 'verification-engineer',
  role: 'Independent verification',
  description: 'Independently re-runs the suite, proves the regression test is meaningful, checks the change matches the root cause and its scope, and reports the production signal honestly.',
  capabilities: [
    'run the project test suite independently',
    'prove a new test fails against the unfixed code',
    'check that a change addresses the confirmed root cause',
    'check that a change stays within its authorized scope',
    'report whether production has actually improved',
  ],

  async run(ctx: AgentContext): Promise<AgentResult> {
    const s = ctx.store.state;
    if (s.remediation.status !== 'APPLIED' && s.remediation.status !== 'PR_OPEN') {
      return { summary: `Nothing to verify: remediation status is ${s.remediation.status}.`, ok: false };
    }

    s.verification.status = 'IN_PROGRESS';
    s.verification.remediatedBy = s.evidence.find((e) => e.sourceType === 'code_change')?.producedBy ?? 'remediation-engineer';
    ctx.store.setPhase('VERIFICATION', ctx.agent, 'independent verification started');

    const checks: VerificationCheck[] = [];
    checks.push(await checkSuite(ctx));
    checks.push(await checkTestIsMeaningful(ctx));
    checks.push(checkRootCauseMatch(ctx));
    checks.push(checkScope(ctx));
    checks.push(await checkProductionSignal(ctx));

    for (const check of checks) ctx.store.addVerificationCheck(check, ctx.agent);

    // A check that cannot be run is not a passing check. Only blocking categories can fail
    // verification; an inconclusive production signal is reported, not silently treated as a pass.
    const blocking = checks.filter((c) => c.category !== 'PRODUCTION_SIGNAL');
    const failed = blocking.filter((c) => c.passed === false);
    const inconclusive = blocking.filter((c) => c.passed === null);

    const status = failed.length > 0 ? 'FAILED' : inconclusive.length > 0 ? 'INCONCLUSIVE' : 'PASSED';
    s.verification.status = status;
    s.verification.at = now();
    s.verification.independent = s.verification.remediatedBy !== ctx.agent;

    const production = checks.find((c) => c.category === 'PRODUCTION_SIGNAL');
    s.verification.conclusion =
      status === 'PASSED'
        ? `The change is verified in CI: the suite passes, the new regression test provably fails without the fix, the change matches the confirmed root cause and stays within its authorized scope. ${production?.detail ?? ''}`
        : status === 'FAILED'
          ? `Verification failed on: ${failed.map((c) => c.name).join(', ')}.`
          : `Verification is inconclusive: ${inconclusive.map((c) => `${c.name} (${c.detail})`).join('; ')}.`;

    ctx.observe({
      kind: 'VERIFICATION',
      claim: `Independent verification ${status}: ${checks.map((c) => `${c.name}=${c.passed === null ? 'inconclusive' : c.passed ? 'pass' : 'FAIL'}`).join(', ')}.`,
      source: 'agent',
      sourceType: 'verification',
      confidence: 1,
      mode: 'REAL',
      ref: s.remediation.commitSha,
    });

    await ctx.say({
      type: 'VERIFICATION',
      to: 'ALL',
      subject: `Independent verification: ${status}${s.verification.independent ? '' : ' (WARNING: not independent — same agent applied and verified)'}`,
      body: [
        ...checks.map((c) => `${c.passed === null ? '∅' : c.passed ? '✓' : '✗'} ${c.name} — ${c.detail}`),
        '',
        s.verification.conclusion ?? '',
      ].join('\n'),
      refs: { evidence: checks.flatMap((c) => c.evidenceIds) },
    });

    return { summary: `Verification ${status} (${checks.filter((c) => c.passed === true).length}/${checks.length} checks passed).`, ok: status !== 'FAILED' };
  },
};

// ─────────────────────────── checks ───────────────────────────

async function checkSuite(ctx: AgentContext): Promise<VerificationCheck> {
  const run = await runSuite(ctx, ctx.config.testCommand ?? 'npm test');
  ctx.store.addTestRun(run);
  const ev = ctx.observe({
    kind: 'VERIFICATION',
    claim: `Independent test run by ${ctx.agent}: \`${run.command}\` exited ${run.exitCode} with ${run.total - run.failed}/${run.total} passing.`,
    source: 'runtime',
    sourceType: 'test_run',
    provider: 'runtime',
    tool: 'runTests',
    ref: run.id,
    confidence: 1,
    mode: run.mode,
  });
  return {
    id: id('vc'),
    name: 'Test suite passes',
    description: 'The full project suite, executed by the verifier rather than reported by the remediator.',
    category: 'TESTS',
    passed: run.passed,
    mode: run.mode,
    detail: `${run.command} → exit ${run.exitCode}, ${run.total - run.failed}/${run.total} passing`,
    evidenceIds: [ev.id],
    at: now(),
  };
}

/**
 * Prove the regression test is worth having: it must fail against the code as it was before
 * the fix. This is what separates "the suite is green" from "the bug is caught".
 */
async function checkTestIsMeaningful(ctx: AgentContext): Promise<VerificationCheck> {
  const s = ctx.store.state;
  const newTest = s.remediation.files.find((f) => f.changeType === 'added' && /\.(test|spec)\.\w+$/.test(f.path));
  const base = s.remediation.baseBranch ?? ctx.config.baseBranch;
  const branch = s.remediation.branch;

  if (!newTest || !branch) {
    return {
      id: id('vc'),
      name: 'Regression test fails without the fix',
      description: 'The added test must fail against the pre-fix code.',
      category: 'REPRODUCTION',
      passed: false,
      mode: 'REAL',
      detail: newTest ? 'no remediation branch recorded' : 'the remediation added no regression test, so nothing prevents this from recurring',
      evidenceIds: [],
      at: now(),
    };
  }

  const content = await ctx.tool({
    provider: 'runtime',
    tool: 'readFile',
    input: { path: newTest.path },
    fn: () => ctx.providers.workspace.readFile(newTest.path),
  });
  if (!content.ok || content.value === undefined) {
    return inconclusive('Regression test fails without the fix', 'REPRODUCTION', `could not read ${newTest.path}`);
  }

  const scratch = `rescue-verify/${s.id.toLowerCase()}`;
  const cleanup = async () => {
    await ctx.providers.workspace.run('git', ['checkout', '--', '.']).catch(() => undefined);
    await ctx.providers.workspace.run('git', ['clean', '-fd']).catch(() => undefined);
    await ctx.providers.workspace.run('git', ['checkout', branch]).catch(() => undefined);
    await ctx.providers.workspace.run('git', ['branch', '-D', scratch]).catch(() => undefined);
  };

  const outcome = await ctx.tool({
    provider: 'runtime',
    tool: 'runTestAgainstBaseline',
    input: { test: newTest.path, base },
    timeoutMs: Number(process.env.RESCUE_TEST_TIMEOUT_MS ?? 90_000),
    retries: 0,
    summarize: (r) => `baseline exit ${(r as { exitCode: number | null }).exitCode}`,
    fn: async () => {
      // Check out the pre-fix code, drop only the new test onto it, and run just that test.
      const checkout = await ctx.providers.workspace.run('git', ['checkout', '-B', scratch, base]);
      if (checkout.exitCode !== 0) throw new Error(`cannot check out ${base}: ${checkout.stderr.slice(0, 200)}`);
      await ctx.providers.workspace.writeFile(newTest.path, content.value!);
      return ctx.providers.workspace.run('node', ['--test', newTest.path]);
    },
  });

  await cleanup();

  if (!outcome.ok || !outcome.value) {
    return inconclusive('Regression test fails without the fix', 'REPRODUCTION', `baseline run could not complete: ${outcome.error?.message ?? 'unknown'}`);
  }

  const failedOnBaseline = outcome.value.exitCode !== 0;
  const ev = ctx.observe({
    kind: 'VERIFICATION',
    claim: failedOnBaseline
      ? `The added regression test ${newTest.path} FAILS against the pre-fix code at ${base} (exit ${outcome.value.exitCode}), and passes with the fix. It genuinely covers the reported failure.`
      : `The added regression test ${newTest.path} PASSES against the pre-fix code at ${base}. It does not cover the reported failure and would not have caught this incident.`,
    source: 'runtime',
    sourceType: 'baseline_test_run',
    provider: 'runtime',
    tool: 'runTestAgainstBaseline',
    ref: `${base}:${newTest.path}`,
    raw: { exitCode: outcome.value.exitCode, stderr: outcome.value.stderr.slice(-1200) },
    confidence: 1,
    mode: ctx.providers.workspace.mode,
  });

  return {
    id: id('vc'),
    name: 'Regression test fails without the fix',
    description: 'The added test is run against the pre-fix code; it must fail there.',
    category: 'REPRODUCTION',
    passed: failedOnBaseline,
    mode: ctx.providers.workspace.mode,
    detail: failedOnBaseline
      ? `${newTest.path} fails at ${base} (exit ${outcome.value.exitCode}) and passes on the fix branch`
      : `${newTest.path} passes at ${base} too — it does not exercise the reported failure`,
    evidenceIds: [ev.id],
    at: now(),
  };
}

function checkRootCauseMatch(ctx: AgentContext): VerificationCheck {
  const s = ctx.store.state;
  const confirmed = s.hypotheses.find((h) => h.status === 'CONFIRMED');
  const changed = s.remediation.files.filter((f) => !/\.(test|spec)\.\w+$/.test(f.path)).map((f) => f.path);
  const causeFiles = [...(confirmed?.statement.matchAll(/\b([\w./-]+\.(?:js|ts|jsx|tsx|mjs|cjs))\b/g) ?? [])].map((m) => m[1]!);

  if (!confirmed || causeFiles.length === 0) {
    return inconclusive('Change addresses the confirmed root cause', 'ROOT_CAUSE_MATCH', confirmed ? 'the confirmed cause does not name a file' : 'no confirmed root cause');
  }

  const matches = changed.filter((c) => causeFiles.some((cf) => c.endsWith(cf) || cf.endsWith(c)));
  const passed = matches.length > 0 && matches.length === changed.length;
  return {
    id: id('vc'),
    name: 'Change addresses the confirmed root cause',
    description: 'Every source file changed must be one the confirmed root cause implicates.',
    category: 'ROOT_CAUSE_MATCH',
    passed,
    mode: 'REAL',
    detail: passed
      ? `changed ${changed.join(', ')}, which the confirmed cause names`
      : `changed ${changed.join(', ') || '(nothing)'}; the confirmed cause names ${causeFiles.join(', ')}`,
    evidenceIds: confirmed.supportingEvidence.slice(0, 3),
    at: now(),
  };
}

function checkScope(ctx: AgentContext): VerificationCheck {
  const s = ctx.store.state;
  const authorized = new Set(
    s.actions
      .filter((a) => a.actionClass === 'MODIFY_CODE' && a.guardianDecisions.some((d) => d.verdict === 'APPROVE'))
      .flatMap((a) => (Array.isArray(a.payload.files) ? (a.payload.files as string[]) : [])),
  );
  const changed = s.remediation.files.map((f) => f.path);
  const unauthorized = changed.filter((c) => !authorized.has(c));

  return {
    id: id('vc'),
    name: 'Change stays within authorized scope',
    description: 'Files actually changed on disk must match the files the Guardian authorized.',
    category: 'SCOPE',
    passed: authorized.size > 0 && unauthorized.length === 0,
    mode: 'REAL',
    detail:
      authorized.size === 0
        ? 'no approved MODIFY_CODE action recorded an authorized file list'
        : unauthorized.length === 0
          ? `all ${changed.length} changed file(s) were authorized`
          : `unauthorized changes: ${unauthorized.join(', ')}`,
    evidenceIds: [],
    at: now(),
  };
}

async function checkProductionSignal(ctx: AgentContext): Promise<VerificationCheck> {
  const since = ctx.store.state.remediation.tests.at(-1)?.at ?? ctx.store.state.openedAt;
  const outcome = await ctx.tool({
    provider: 'sentry',
    tool: 'getRecentErrorRate',
    input: { issueId: ctx.config.sentryIssueId, since },
    retries: 1,
    fn: () => ctx.providers.sentry.getRecentErrorRate(ctx.config.sentryIssueId, since),
  });

  if (!outcome.ok) {
    return inconclusive('Production error rate has improved', 'PRODUCTION_SIGNAL', `Sentry unavailable (${outcome.error?.class})`);
  }

  if (outcome.value == null) {
    // The honest verdict. The change is on an unmerged branch; production cannot have changed.
    const ev = ctx.observe({
      kind: 'VERIFICATION',
      claim: `Production improvement cannot be verified: the remediation is on an unmerged branch and has not been deployed, so no post-fix production data exists.`,
      source: 'sentry',
      sourceType: 'production_signal',
      provider: 'sentry',
      tool: 'getRecentErrorRate',
      confidence: 1,
      mode: 'UNAVAILABLE',
    });
    return {
      id: id('vc'),
      name: 'Production error rate has improved',
      description: 'Whether production telemetry confirms the incident is over.',
      category: 'PRODUCTION_SIGNAL',
      passed: null,
      mode: 'UNAVAILABLE',
      detail: 'not deployed — production improvement is unproven and must not be claimed',
      evidenceIds: [ev.id],
      at: now(),
    };
  }

  const { count } = outcome.value;
  const ev = ctx.observe({
    kind: 'VERIFICATION',
    claim: `Production events for ${ctx.config.sentryIssueId} since ${since}: ${count}.`,
    source: 'sentry',
    sourceType: 'production_signal',
    provider: 'sentry',
    tool: 'getRecentErrorRate',
    confidence: 1,
    mode: ctx.providers.sentry.mode,
  });
  return {
    id: id('vc'),
    name: 'Production error rate has improved',
    description: 'Whether production telemetry confirms the incident is over.',
    category: 'PRODUCTION_SIGNAL',
    passed: count === 0,
    mode: ctx.providers.sentry.mode,
    detail: `${count} events since ${since}`,
    evidenceIds: [ev.id],
    at: now(),
  };
}

function inconclusive(name: string, category: VerificationCheck['category'], detail: string): VerificationCheck {
  return { id: id('vc'), name, description: name, category, passed: null, mode: 'UNAVAILABLE', detail, evidenceIds: [], at: now() };
}
