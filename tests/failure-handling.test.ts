import { afterEach, describe, expect, it } from 'vitest';
import { ProviderError, runTool, IdempotencyLedger, toStructuredError } from '@/core/resilience';
import { faults } from '@/providers';
import { sentryInvestigator } from '@/agents/sentry-investigator';
import { linearCoordinator } from '@/agents/linear-coordinator';
import { commsAgent } from '@/agents/comms-agent';
import { ctxFor, runScenario, testProviders, testStore } from './helpers';
import type { ToolExecution } from '@/core/types';

/**
 * Integrations fail. The question is never whether the system can call an API, it is what
 * it does when the API says no — and whether it tells the truth about it afterwards.
 */

afterEach(() => faults.reset());

describe('the resilience wrapper', () => {
  const collect = () => {
    const executions: ToolExecution[] = [];
    return { executions, onExecution: (e: ToolExecution) => executions.push(e) };
  };

  it('retries a retryable failure and succeeds', async () => {
    const { executions, onExecution } = collect();
    let calls = 0;
    const outcome = await runTool({
      agent: 'sentry-investigator', provider: 'sentry', tool: 'getIssue', input: {}, mode: 'SIMULATED', onExecution,
      fn: async () => {
        calls++;
        if (calls < 3) throw new ProviderError('RATE_LIMIT', '429', 'sentry');
        return 'ok';
      },
    });
    expect(outcome.ok).toBe(true);
    expect(calls).toBe(3);
    expect(executions[0]!.attempts).toBe(3);
    expect(executions[0]!.attemptLog.filter((a) => !a.ok)).toHaveLength(2);
  });

  it('does not retry an auth failure — a bad token will still be bad on the third try', async () => {
    const { executions, onExecution } = collect();
    let calls = 0;
    const outcome = await runTool({
      agent: 'linear-coordinator', provider: 'linear', tool: 'createIssue', input: {}, mode: 'SIMULATED', onExecution,
      fn: async () => {
        calls++;
        throw new ProviderError('AUTH', '401', 'linear');
      },
    });
    expect(outcome.ok).toBe(false);
    expect(calls).toBe(1);
    expect(outcome.error!.class).toBe('AUTH');
    expect(executions[0]!.mode).toBe('FAILED');
  });

  it('times out a call that never returns, and records it as a timeout', async () => {
    const { executions, onExecution } = collect();
    const outcome = await runTool({
      agent: 'github-investigator', provider: 'github', tool: 'getCommit', input: {}, mode: 'SIMULATED',
      timeoutMs: 60, retries: 0, onExecution,
      fn: () => new Promise(() => {}),
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.error!.class).toBe('TIMEOUT');
    expect(executions[0]!.ok).toBe(false);
  });

  it('classifies raw transport errors into the shared vocabulary', () => {
    expect(toStructuredError(new Error('connect ECONNREFUSED 127.0.0.1:443')).class).toBe('UNAVAILABLE');
    expect(toStructuredError(new Error('429 Too Many Requests')).class).toBe('RATE_LIMIT');
    expect(toStructuredError(new Error('401 Unauthorized')).class).toBe('AUTH');
    expect(toStructuredError(new Error('403 Forbidden')).class).toBe('PERMISSION');
    expect(toStructuredError(new Error('Unexpected token < in JSON')).class).toBe('MALFORMED_RESPONSE');
    expect(toStructuredError(new Error('404 Not Found')).class).toBe('NOT_FOUND');
  });

  it('records every attempt, so retry behaviour is inspectable after the fact', async () => {
    const { executions, onExecution } = collect();
    await runTool({
      agent: 'sentry-investigator', provider: 'sentry', tool: 'listEvents', input: {}, mode: 'SIMULATED', retries: 2, onExecution,
      fn: async () => {
        throw new ProviderError('UNAVAILABLE', '503', 'sentry');
      },
    });
    expect(executions[0]!.attemptLog).toHaveLength(3);
    expect(executions[0]!.attemptLog.every((a) => a.error?.class === 'UNAVAILABLE')).toBe(true);
  });
});

describe('idempotency', () => {
  it('runs a keyed side effect once and reuses the result', async () => {
    const ledger = new IdempotencyLedger();
    let calls = 0;
    const fn = async () => {
      calls++;
      return { pr: 1 };
    };
    const a = await ledger.once('pr:x', fn);
    const b = await ledger.once('pr:x', fn);
    expect(calls).toBe(1);
    expect(a.deduped).toBe(false);
    expect(b.deduped).toBe(true);
    expect(b.value).toEqual(a.value);
  });

  it('refuses to execute the same logical action twice', () => {
    const store = testStore();
    const action = store.proposeAction({
      actionClass: 'MODIFY_CODE', title: 't', description: 'd', proposedBy: 'remediation-engineer',
      target: { provider: 'github', resource: 'r' }, payload: { files: ['a.js'] }, rationale: 'r', evidenceIds: [],
      risk: { level: 'LOW', blastRadius: '', reversible: true, affects: [], requiresVerification: false, notes: [] },
    });
    expect(store.alreadyExecuted(action)).toBe(false);
    store.recordActionResult(action.id, { ok: true, mode: 'REAL', summary: 'applied', at: new Date().toISOString(), durationMs: 1 });
    expect(store.alreadyExecuted(action)).toBe(true);
  });

  it('returns the same pull request for a repeated creation with the same key', async () => {
    const providers = testProviders();
    const first = await providers.github.createPullRequest({ repo: 'a/b', title: 't', body: '', head: 'x', base: 'main', idempotencyKey: 'k1' });
    const second = await providers.github.createPullRequest({ repo: 'a/b', title: 't', body: '', head: 'x', base: 'main', idempotencyKey: 'k1' });
    expect(second.number).toBe(first.number);
  });

  it('returns the same Slack message for a repeated post with the same key', async () => {
    const providers = testProviders();
    const a = await providers.slack.postMessage({ channel: 'c', text: 'hello', idempotencyKey: 'm1' });
    const b = await providers.slack.postMessage({ channel: 'c', text: 'hello', idempotencyKey: 'm1' });
    expect(b.ts).toBe(a.ts);
    expect(await providers.slack.readChannel('c')).toHaveLength(1);
  });

  it('returns the same Linear issue for a repeated create with the same key', async () => {
    const providers = testProviders();
    const a = await providers.linear.createIssue({ title: 't', description: 'd', idempotencyKey: 'i1' });
    const b = await providers.linear.createIssue({ title: 't', description: 'd', idempotencyKey: 'i1' });
    expect(b.identifier).toBe(a.identifier);
  });
});

describe('agents react to integration failures rather than continuing blindly', () => {
  it('records a telemetry gap instead of inventing production evidence', async () => {
    faults.set('sentry.getIssue', 'AUTH');
    const store = testStore();
    const result = await sentryInvestigator.run(ctxFor('sentry-investigator', store, testProviders(), 'Gather production evidence'));

    expect(result.ok).toBe(false);
    const ev = store.state.evidence;
    expect(ev).toHaveLength(1);
    expect(ev[0]!.mode).toBe('FAILED');
    expect(ev[0]!.claim).toMatch(/unavailable/i);
    // Crucially: no stack trace, no release, nothing invented to fill the gap.
    expect(ev.some((e) => e.sourceType === 'stack_trace')).toBe(false);
  });

  it('says the incident is untracked when Linear rejects the key', async () => {
    faults.set('linear.createIssue', 'AUTH');
    const store = testStore();
    const result = await linearCoordinator.run(ctxFor('linear-coordinator', store, testProviders(), 'Create the tracking issue'));

    expect(result.ok).toBe(false);
    expect(store.state.evidence.some((e) => e.sourceType === 'integration_failure' && e.source === 'linear')).toBe(true);
    expect(store.state.externalRefs.some((r) => r.provider === 'linear')).toBe(false);
  });

  it('still sends the report when Slack is down, and names the failure as a caveat', async () => {
    faults.set('slack.*', 'UNAVAILABLE');
    const store = testStore();
    store.state.verification.status = 'PASSED';
    store.state.verification.independent = true;
    const result = await commsAgent.run(ctxFor('comms-agent', store, testProviders(), 'Publish the final status'));

    expect(result.ok).toBe(true);
    expect(store.state.externalRefs.some((r) => r.provider === 'gmail')).toBe(true);
    expect(store.state.evidence.some((e) => e.source === 'slack' && e.mode === 'FAILED')).toBe(true);
  });
});

describe('a partial outage degrades the response without derailing it', () => {
  it('completes the incident and reports what could not be done', async () => {
    const state = await runScenario('integration-outage');

    expect(state.toolExecutions.filter((t) => !t.ok).length).toBeGreaterThan(0);
    // The investigation still reached a conclusion and a real code change.
    expect(state.hypotheses.some((h) => h.status === 'CONFIRMED')).toBe(true);
    expect(state.remediation.files.length).toBeGreaterThan(0);
    // And the failures are on the record rather than papered over.
    const classes = new Set(state.toolExecutions.filter((t) => !t.ok).map((t) => t.error?.class));
    expect(classes.has('UNAVAILABLE')).toBe(true);
    expect(state.evidence.some((e) => e.sourceType === 'integration_failure')).toBe(true);
  });

  it('recovers from a transient rate limit by retrying', async () => {
    const state = await runScenario('integration-outage');
    const rateLimited = state.toolExecutions.find((t) => t.attemptLog.some((a) => a.error?.class === 'RATE_LIMIT'));
    expect(rateLimited).toBeDefined();
    // It failed once and then succeeded — the retry did its job.
    expect(rateLimited!.ok).toBe(true);
    expect(rateLimited!.attempts).toBeGreaterThan(1);
  });

  it('recovers from a transient Sentry timeout', async () => {
    const state = await runScenario('integration-outage');
    const timedOut = state.toolExecutions.find((t) => t.attemptLog.some((a) => a.error?.class === 'TIMEOUT'));
    expect(timedOut).toBeDefined();
    expect(timedOut!.ok).toBe(true);
  });
});

describe('the step budget is a hard stop, not a suggestion', () => {
  it('blocks rather than looping forever', async () => {
    const state = await runScenario('checkout-discount-regression', { maxSteps: 4 });
    expect(state.steps).toBeLessThanOrEqual(4);
    expect(state.phase).toBe('BLOCKED');
    expect(state.blockedReason).toMatch(/step budget/i);
  });
});
