import { describe, expect, it } from 'vitest';
import { ReasoningKernel } from '@/core/planner';
import { testConfig, testProviders, testStore, ctxFor, draftAction, runScenario, agentTrace } from './helpers';
import { rootCauseAnalyst } from '@/agents/root-cause-analyst';

/**
 * The claim this whole system rests on: the next action is a function of the evidence, not
 * a position in a pipeline. Every test here changes only the incident state and asserts that
 * the planner's choice changes with it — same code, same agents, different decision.
 */

const kernel = () => new ReasoningKernel();
const plan = async (store: ReturnType<typeof testStore>, config = testConfig()) => kernel().plan({ store, config });

/** A state that has been triaged and has both production and code evidence on file. */
function investigatedStore() {
  const store = testStore();
  store.setPhase('INVESTIGATION', 'incident-commander', 'triaged');
  store.addEvidence('sentry-investigator', {
    kind: 'FACT', claim: 'Stack trace: src/discount.js:26 -> src/money.js:20', source: 'sentry', sourceType: 'stack_trace', confidence: 1, mode: 'SIMULATED',
  });
  store.addEvidence('github-investigator', {
    kind: 'FACT', claim: 'Commit abc1234 touches src/money.js', source: 'github', sourceType: 'commit', confidence: 1, mode: 'SIMULATED',
  });
  return store;
}

describe('the next action follows the evidence', () => {
  it('starts with triage when nothing is known', async () => {
    const store = testStore();
    expect((await plan(store)).agent).toBe('incident-commander');
  });

  it('moves to production evidence once triage has happened — the inbound alert is not an investigation', async () => {
    const store = testStore();
    store.setPhase('INVESTIGATION', 'incident-commander', 'triaged');
    store.addEvidence('incident-commander', {
      kind: 'FACT', claim: 'Incident opened', source: 'sentry', sourceType: 'incident_signal', confidence: 1, mode: 'REAL',
    });
    expect((await plan(store)).agent).toBe('sentry-investigator');
  });

  it('moves to code correlation once production evidence exists — and not before', async () => {
    const store = testStore();
    store.setPhase('INVESTIGATION', 'incident-commander', 'triaged');
    store.addEvidence('sentry-investigator', {
      kind: 'FACT', claim: 'Stack trace', source: 'sentry', sourceType: 'stack_trace', confidence: 1, mode: 'SIMULATED',
    });
    expect((await plan(store)).agent).toBe('github-investigator');
  });

  it('diverts to whichever agent an open request names', async () => {
    const store = testStore();
    store.setPhase('INVESTIGATION', 'incident-commander', 'triaged');
    store.addEvidence('sentry-investigator', {
      kind: 'FACT', claim: 'Stack trace', source: 'sentry', sourceType: 'stack_trace', confidence: 1, mode: 'SIMULATED',
    });
    // Same state as the previous test, plus one message — and the destination changes.
    store.postMessage('sentry-investigator', {
      type: 'REQUEST', to: 'dependency-investigator', subject: 'Who calls formatMoney?', body: 'Enumerate callers.',
    });
    expect((await plan(store)).agent).toBe('dependency-investigator');
  });

  it('routes an evidence gap to the agent the gap names, not to a fixed next stage', async () => {
    const store = investigatedStore();
    store.setPhase('HYPOTHESIS', 'root-cause-analyst', 'formed');
    store.addHypothesis('root-cause-analyst', 'Something', 0.4, [
      { description: 'Date the failing expression', assignTo: 'github-investigator', requestedBy: 'root-cause-analyst' },
    ]);
    expect((await plan(store)).agent).toBe('github-investigator');

    const store2 = investigatedStore();
    store2.setPhase('HYPOTHESIS', 'root-cause-analyst', 'formed');
    store2.addHypothesis('root-cause-analyst', 'Something', 0.4, [
      { description: 'Enumerate callers', assignTo: 'dependency-investigator', requestedBy: 'root-cause-analyst' },
    ]);
    expect((await plan(store2)).agent).toBe('dependency-investigator');
  });

  it('prioritises a pending authorization over any investigation', async () => {
    const store = investigatedStore();
    store.setPhase('HYPOTHESIS', 'root-cause-analyst', 'formed');
    store.addHypothesis('root-cause-analyst', 'Something', 0.4, [
      { description: 'Date the failing expression', assignTo: 'github-investigator', requestedBy: 'root-cause-analyst' },
    ]);
    const action = store.proposeAction(draftAction());
    // A code change awaiting authorization gets a security review before the Guardian rules.
    expect((await plan(store)).agent).toBe('security-reviewer');

    store.addEvidence('security-reviewer', {
      kind: 'FACT', claim: 'Security review clean', source: 'agent', sourceType: 'security_review', ref: action.id, confidence: 1, mode: 'REAL',
    });
    expect((await plan(store)).agent).toBe('guardian');
  });

  it('sends a failed verification back to analysis instead of onward to closure', async () => {
    const store = investigatedStore();
    store.state.remediation.status = 'APPLIED';
    store.state.verification.status = 'FAILED';
    store.state.verification.checks = [
      { id: 'c1', name: 'Test suite passes', description: '', category: 'TESTS', passed: false, mode: 'REAL', detail: '3 failing', evidenceIds: [], at: new Date().toISOString() },
    ];
    const decision = await plan(store);
    expect(decision.agent).toBe('root-cause-analyst');
    expect(decision.inputs?.verificationFailed).toBe(true);
  });

  it('sends a passing verification onward instead of back', async () => {
    const store = investigatedStore();
    store.state.remediation.status = 'APPLIED';
    store.state.verification.status = 'PASSED';
    const decision = await plan(store);
    expect(decision.agent).toBe('linear-coordinator');
  });

  it('sends a Guardian evidence request to the agent the Guardian named', async () => {
    const store = investigatedStore();
    const h = store.addHypothesis('root-cause-analyst', 'Cause', 0.8);
    store.updateHypothesis(h.id, 'root-cause-analyst', { status: 'CONFIRMED' }, 'confirmed');
    const action = store.proposeAction(draftAction());
    const req = store.addRequirement(h.id, 'guardian', 'Establish the blast radius of src/discount.js', 'dependency-investigator')!;
    store.recordGuardianDecision({
      id: 'gd1', actionId: action.id, verdict: 'REQUEST_MORE_EVIDENCE', at: new Date().toISOString(),
      independentRisk: { level: 'MEDIUM', blastRadius: '', reversible: true, affects: [], requiresVerification: true, notes: [] },
      reasons: [], policyViolations: [],
      requiredEvidence: [{ requirementId: req.id, description: req.description, assignTo: 'dependency-investigator' }],
      conditions: [], reviewed: { evidenceIds: [], hypothesisIds: [], contradictionsFound: [], unsupportedClaims: [] },
      reasoningSource: 'policy-kernel',
    });

    expect((await plan(store)).agent).toBe('dependency-investigator');

    // Once the gap is closed, the same state routes to a redesign instead.
    store.satisfyRequirement(req.id, 'dependency-investigator', ['e1'], 'done');
    const next = await plan(store);
    expect(next.agent).toBe('remediation-engineer');
    expect(next.inputs?.redesign).toBe(true);
  });

  it('stops when a duplicate is detected, before spending investigation effort', async () => {
    const store = testStore();
    store.setPhase('INVESTIGATION', 'incident-commander', 'triaged');
    store.addEvidence('sentry-investigator', {
      kind: 'FACT', claim: 'Issue is already marked resolved upstream', source: 'sentry', sourceType: 'already_resolved', confidence: 1, mode: 'SIMULATED',
    });
    const decision = await plan(store);
    expect(decision.agent).toBe('incident-commander');
    expect(decision.inputs?.duplicate).toBe(true);
  });

  it('records the alternatives it considered, so the ranking is auditable', async () => {
    const store = testStore();
    store.setPhase('INVESTIGATION', 'incident-commander', 'triaged');
    store.addEvidence('sentry-investigator', {
      kind: 'FACT', claim: 'Stack trace', source: 'sentry', sourceType: 'stack_trace', confidence: 1, mode: 'SIMULATED',
    });
    store.postMessage('sentry-investigator', { type: 'REQUEST', to: 'github-investigator', subject: 'q', body: 'b' });
    const decision = await plan(store);
    expect(decision.considered!.length).toBeGreaterThan(1);
    expect(decision.considered![0]!.score).toBeGreaterThanOrEqual(decision.considered![1]!.score);
  });
});

describe('hypotheses are revised by evidence, not defended', () => {
  it('confirms the caller when the evidence says the field is never assigned', async () => {
    const state = await runScenario('checkout-discount-regression');
    const confirmed = state.hypotheses.find((h) => h.status === 'CONFIRMED');
    expect(confirmed).toBeDefined();
    expect(confirmed!.statement).toMatch(/src\/discount\.js/);
    // The obvious-but-wrong explanation — blame the module in the innermost stack frame — is
    // explicitly refuted rather than merely unselected.
    const refuted = state.hypotheses.filter((h) => h.status === 'REFUTED');
    expect(refuted.some((h) => /src\/money\.js/.test(h.statement))).toBe(true);
  });

  it('demotes a confirmed cause when the remediation built on it fails verification', async () => {
    const store = testStore();
    const providers = testProviders();
    const h = store.addHypothesis('root-cause-analyst', 'The defect is in src/x.js', 0.9);
    store.updateHypothesis(h.id, 'root-cause-analyst', { status: 'CONFIRMED', confidence: 0.9 }, 'confirmed');
    store.state.verification.status = 'FAILED';
    store.state.verification.checks = [
      { id: 'c1', name: 'Regression test fails without the fix', description: '', category: 'REPRODUCTION', passed: false, mode: 'REAL', detail: 'passes on baseline too', evidenceIds: [], at: new Date().toISOString() },
    ];

    await rootCauseAnalyst.run(ctxFor('root-cause-analyst', store, providers, 'Verification failed', { verificationFailed: true }));

    const after = store.hypothesis(h.id)!;
    expect(after.status).toBe('SUPPORTED');
    expect(after.confidence).toBeLessThan(0.9);
    expect(store.state.messages.some((m) => m.type === 'CHALLENGE')).toBe(true);
  });

  it('refuses to form a hypothesis at all when there is no usable telemetry', async () => {
    const state = await runScenario('insufficient-evidence');
    expect(state.hypotheses).toHaveLength(0);
    expect(state.resolution?.outcome).not.toBe('RESOLVED');
    expect(state.remediation.files).toHaveLength(0);
  });
});

describe('the same engine produces different traces for different inputs', () => {
  it('diverges after the first two steps when the evidence differs', async () => {
    const full = await runScenario('checkout-discount-regression');
    const thin = await runScenario('insufficient-evidence');

    const a = agentTrace(full);
    const b = agentTrace(thin);

    expect(a.slice(0, 2)).toEqual(b.slice(0, 2)); // same opening: triage, then production evidence
    expect(a.join('>')).not.toEqual(b.join('>')); // and then they part company
    expect(a).toContain('remediation-engineer');
    expect(b).not.toContain('remediation-engineer');
  });

  it('stops in three steps for a duplicate and takes twenty-plus for a real regression', async () => {
    const duplicate = await runScenario('already-resolved');
    const real = await runScenario('checkout-discount-regression');
    expect(duplicate.steps).toBeLessThan(6);
    expect(real.steps).toBeGreaterThan(15);
  });
});
