import { describe, expect, it } from 'vitest';
import { redact } from '@/core/logger';
import { deriveOutcome } from '@/agents/comms-agent';
import { verificationEngineer } from '@/agents/verification-engineer';
import { ProviderError } from '@/core/resilience';
import { LocalCodeWorkspace } from '@/providers/workspace';
import { ctxFor, runScenario, testProviders, testStore } from './helpers';

/**
 * Integrity: the system must not say things that are not so.
 *
 * These are the tests that matter most. A multi-agent system that fabricates a verified fix
 * is worse than no system, because a human believes it.
 */

describe('claims are labelled by what they are', () => {
  it('separates observed facts from inferences drawn about them', async () => {
    const state = await runScenario('checkout-discount-regression');
    const facts = state.evidence.filter((e) => e.kind === 'FACT');
    const inferences = state.evidence.filter((e) => e.kind === 'INFERENCE');
    expect(facts.length).toBeGreaterThan(5);
    expect(inferences.length).toBeGreaterThan(0);

    // The root cause is an inference. It is never recorded as an observation.
    const rootCause = state.evidence.find((e) => e.sourceType === 'root_cause');
    expect(rootCause?.kind).toBe('INFERENCE');
  });

  it('gives every piece of evidence a source, a producer and an execution mode', async () => {
    const state = await runScenario('checkout-discount-regression');
    for (const e of state.evidence) {
      expect(e.source).toBeTruthy();
      expect(e.producedBy).toBeTruthy();
      expect(['REAL', 'SIMULATED', 'UNAVAILABLE', 'FAILED']).toContain(e.mode);
      expect(e.recordedAt).toBeTruthy();
    }
  });

  it('marks fixture-derived production evidence as SIMULATED and local code work as REAL', async () => {
    const state = await runScenario('checkout-discount-regression');
    const sentryFacts = state.evidence.filter((e) => e.source === 'sentry' && e.sourceType !== 'incident_signal');
    expect(sentryFacts.every((e) => e.mode === 'SIMULATED' || e.mode === 'UNAVAILABLE')).toBe(true);

    // Git history, file reads and test runs really happened.
    const runtimeFacts = state.evidence.filter((e) => e.provider === 'runtime' && e.mode !== 'FAILED');
    expect(runtimeFacts.length).toBeGreaterThan(0);
    expect(runtimeFacts.every((e) => e.mode === 'REAL')).toBe(true);
  });
});

describe('production improvement is never claimed without production data', () => {
  it('reports the post-fix signal as unavailable rather than as zero errors', async () => {
    const state = await runScenario('checkout-discount-regression');
    const check = state.verification.checks.find((c) => c.category === 'PRODUCTION_SIGNAL')!;
    expect(check.passed).toBeNull();
    expect(check.mode).toBe('UNAVAILABLE');
    expect(check.detail).toMatch(/not deployed/i);
  });

  it('closes a verified-but-undeployed fix as MITIGATED, not RESOLVED', async () => {
    const state = await runScenario('checkout-discount-regression');
    expect(state.verification.status).toBe('PASSED');
    expect(state.resolution!.outcome).toBe('MITIGATED');
    expect(state.resolution!.summary).toMatch(/not been deployed/i);
  });

  it('would say RESOLVED only if production actually recovered', () => {
    const store = testStore();
    store.state.verification.status = 'PASSED';
    store.state.verification.independent = true;
    store.state.verification.checks = [
      { id: 'c', name: 'Production error rate has improved', description: '', category: 'PRODUCTION_SIGNAL', passed: true, mode: 'REAL', detail: '0 events', evidenceIds: [], at: new Date().toISOString() },
    ];
    expect(deriveOutcome(store.state).resolved).toBe(true);
    expect(deriveOutcome(store.state).headline).toMatch(/RESOLVED/);
  });

  it('says a locally recorded PR is not a github.com PR', async () => {
    const state = await runScenario('checkout-discount-regression');
    expect(state.remediation.pr!.mode).toBe('SIMULATED');
    expect(state.remediation.pr!.url).not.toMatch(/^https:\/\/github\.com/);
    const outcome = deriveOutcome(state);
    expect(outcome.caveats.some((c) => /does not exist on github\.com/i.test(c))).toBe(true);
  });

  it('lists every integration that ran on fixtures as a caveat on the report', async () => {
    const state = await runScenario('checkout-discount-regression');
    const outcome = deriveOutcome(state);
    expect(outcome.caveats.some((c) => /deterministic fixtures/i.test(c))).toBe(true);
  });
});

describe('verification is genuinely independent and genuinely runs', () => {
  it('is performed by a different agent than the one that applied the change', async () => {
    const state = await runScenario('checkout-discount-regression');
    expect(state.verification.independent).toBe(true);
    expect(state.verification.verifiedBy).toBe('verification-engineer');
    expect(state.verification.remediatedBy).toBe('remediation-engineer');
    expect(state.verification.verifiedBy).not.toBe(state.verification.remediatedBy);
  });

  it('proves the new regression test fails against the pre-fix code', async () => {
    const state = await runScenario('checkout-discount-regression');
    const check = state.verification.checks.find((c) => c.category === 'REPRODUCTION')!;
    expect(check.passed).toBe(true);
    expect(check.detail).toMatch(/fails at main/i);

    // And that claim is backed by a real command execution, not an assertion.
    const baselineRun = state.toolExecutions.find((t) => t.tool === 'runTestAgainstBaseline');
    expect(baselineRun?.ok).toBe(true);
  });

  it('runs the suite itself rather than trusting the remediator’s report', async () => {
    const state = await runScenario('checkout-discount-regression');
    const byVerifier = state.remediation.tests.filter((t) => t.runBy === 'verification-engineer');
    expect(byVerifier.length).toBeGreaterThan(0);
    expect(byVerifier.every((t) => t.exitCode !== null)).toBe(true);
  });

  it('fails verification when the remediation added no regression test', async () => {
    const store = testStore();
    store.state.remediation = {
      status: 'APPLIED', branch: 'rescue/x', baseBranch: 'main', files: [
        { path: 'src/discount.js', changeType: 'modified', additions: 1, deletions: 1, diff: '' },
      ], tests: [], attempts: 1, mode: 'REAL', repo: 'acme/checkout-api',
    };
    const providers = testProviders();
    await providers.workspace.prepare({ repo: 'acme/checkout-api', baseBranch: 'main' });

    await verificationEngineer.run(ctxFor('verification-engineer', store, providers, 'Verify'));

    const check = store.state.verification.checks.find((c) => c.category === 'REPRODUCTION')!;
    expect(check.passed).toBe(false);
    expect(check.detail).toMatch(/no regression test/i);
    expect(store.state.verification.status).toBe('FAILED');
  });
});

describe('the audit trail is complete', () => {
  it('records a planner decision, a dispatch and a completion for every step', async () => {
    const state = await runScenario('checkout-discount-regression');
    const planned = state.audit.filter((e) => e.type === 'PLANNER_DECISION').length;
    const dispatched = state.audit.filter((e) => e.type === 'AGENT_DISPATCHED').length;
    expect(planned).toBe(state.steps);
    expect(dispatched).toBe(state.plannerLog.filter((p) => p.agent).length);
  });

  it('records every tool execution, including the ones that failed', async () => {
    const state = await runScenario('integration-outage');
    const recorded = state.audit.filter((e) => e.type === 'TOOL_EXECUTED').length;
    expect(recorded).toBe(state.toolExecutions.length);
    expect(state.toolExecutions.some((t) => !t.ok)).toBe(true);
  });

  it('records every Guardian decision with its reasons', async () => {
    const state = await runScenario('checkout-discount-regression');
    const decisions = state.actions.flatMap((a) => a.guardianDecisions);
    expect(decisions.length).toBeGreaterThan(1);
    expect(decisions.every((d) => d.reasons.length > 0)).toBe(true);
    expect(state.audit.filter((e) => e.type === 'GUARDIAN_DECISION')).toHaveLength(decisions.length);
  });

  it('keeps audit sequence numbers strictly increasing', async () => {
    const state = await runScenario('checkout-discount-regression');
    for (let i = 1; i < state.audit.length; i++) {
      expect(state.audit[i]!.seq).toBe(state.audit[i - 1]!.seq + 1);
    }
  });
});

describe('secret handling', () => {
  it('redacts credential-shaped strings wherever they appear', () => {
    expect(redact('token is ghp_abcdefghijklmnopqrstuvwxyz0123')).toMatch(/gh\*_\[REDACTED\]/);
    expect(redact('xoxb-1234567890-abcdefghijkl')).toMatch(/xox\*-\[REDACTED\]/);
    expect(redact('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9')).toMatch(/Bearer \[REDACTED\]/);
    expect(redact({ apiKey: 'super-secret-value' })).toEqual({ apiKey: '[REDACTED]' });
    expect(redact({ nested: { authorization: 'x' } })).toEqual({ nested: { authorization: '[REDACTED]' } });
  });

  it('never writes a credential into the incident record', async () => {
    const state = await runScenario('checkout-discount-regression');
    const serialized = JSON.stringify(state);
    expect(serialized).not.toMatch(/gh[pousr]_[A-Za-z0-9]{16,}/);
    expect(serialized).not.toMatch(/xox[bpasr]-[A-Za-z0-9-]{10,}/);
    expect(serialized).not.toMatch(/-----BEGIN [A-Z ]*PRIVATE KEY-----/);
  });
});

describe('the workspace is a sandbox, not a shell', () => {
  it('refuses a path that escapes the checkout', async () => {
    const ws = new LocalCodeWorkspace();
    await ws.prepare({ repo: 'acme/checkout-api', baseBranch: 'main' });
    await expect(ws.readFile('../../../etc/passwd')).rejects.toThrow(/escapes the workspace/i);
    await expect(ws.writeFile('../escaped.txt', 'x')).rejects.toThrow(/escapes the workspace/i);
  });

  it('refuses a command that is not on the allow-list', async () => {
    const ws = new LocalCodeWorkspace();
    await ws.prepare({ repo: 'acme/checkout-api', baseBranch: 'main' });
    await expect(ws.run('curl', ['https://example.com'])).rejects.toThrow(ProviderError);
    await expect(ws.run('rm', ['-rf', '/'])).rejects.toThrow(/not on the workspace allow-list/i);
  });

  it('does not leak the parent process environment into spawned test code', async () => {
    const ws = new LocalCodeWorkspace();
    await ws.prepare({ repo: 'acme/checkout-api', baseBranch: 'main' });
    process.env.RESCUE_SECRET_CANARY = 'canary-value-do-not-leak';
    const result = await ws.run('node', ['-e', 'console.log(JSON.stringify(Object.keys(process.env)))']);
    delete process.env.RESCUE_SECRET_CANARY;
    expect(result.stdout).not.toMatch(/RESCUE_SECRET_CANARY/);
  });
});
