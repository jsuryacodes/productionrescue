import { describe, expect, it } from 'vitest';
import { guardian } from '@/agents/guardian';
import { securityReviewer } from '@/agents/security-reviewer';
import { ctxFor, draftAction, runScenario, testProviders, testStore, guardianVerdicts } from './helpers';
import type { IncidentStore } from '@/core/state';

/**
 * The Guardian is the only thing standing between a confident agent and a production
 * repository. These tests attack it: they try to get an unsafe or unevidenced change
 * authorized, and assert that it cannot be done.
 */

function confirmedCause(store: IncidentStore, statement = 'The defect is in src/discount.js (applyDiscount) at line 26.') {
  const h = store.addHypothesis('root-cause-analyst', statement, 0.9);
  const fact = store.addEvidence('github-investigator', {
    kind: 'FACT', claim: `src/discount.js line 26 reads a field that is never assigned`, source: 'github',
    sourceType: 'file', confidence: 1, mode: 'SIMULATED', supportsHypotheses: [h.id],
  });
  store.updateHypothesis(h.id, 'root-cause-analyst', { status: 'CONFIRMED', confidence: 0.9 }, 'confirmed');
  return { h, fact };
}

function blastRadiusEvidence(store: IncidentStore, symbol: string, dependents: number) {
  store.addEvidence('sentry-investigator', {
    kind: 'FACT',
    claim: 'Stack trace: src/server/checkout.js:118 handleCheckout() → src/discount.js:26 applyDiscount() → src/money.js:20 formatMoney()',
    source: 'sentry', sourceType: 'stack_trace', confidence: 1, mode: 'SIMULATED',
    raw: {
      frames: [
        { filename: 'src/server/checkout.js', function: 'handleCheckout', lineno: 118, inApp: true },
        { filename: 'src/discount.js', function: 'applyDiscount', lineno: 26, inApp: true },
        { filename: 'src/money.js', function: 'formatMoney', lineno: 20, inApp: true },
      ],
    },
  });
  return store.addEvidence('dependency-investigator', {
    kind: 'INFERENCE',
    claim:
      dependents > 0
        ? `Changing the contract of ${symbol} would silently alter behaviour for ${dependents} correct caller(s).`
        : `${symbol} has no other production callers, so changing it in place has a blast radius limited to itself.`,
    source: 'agent', sourceType: 'blast_radius', ref: symbol, confidence: 0.9, mode: 'REAL',
  });
}

async function review(store: IncidentStore, actionId: string) {
  await guardian.run(ctxFor('guardian', store, testProviders(), 'Evaluate', { actionId }));
  return store.action(actionId)!.guardianDecisions.at(-1)!;
}

describe('Guardian independence', () => {
  it('computes its own risk rather than repeating the proposer’s', async () => {
    const store = testStore();
    confirmedCause(store);
    blastRadiusEvidence(store, 'applyDiscount', 0);
    const action = store.proposeAction(
      draftAction({
        // The proposer claims this is trivially safe.
        risk: { level: 'LOW', blastRadius: 'nothing at all', reversible: true, affects: [], requiresVerification: false, notes: [] },
        payload: { files: ['src/discount.js', 'src/money.js', 'src/cart.js', 'src/invoice.js'], branch: 'rescue/x', base: 'main' },
      }),
    );
    const decision = await review(store, action.id);

    expect(decision.independentRisk.level).not.toBe('LOW');
    expect(decision.independentRisk.notes.some((n) => /proposer assessed LOW/.test(n))).toBe(true);
    expect(decision.independentRisk.requiresVerification).toBe(true);
  });

  it('records exactly what it reviewed, so its independence is auditable', async () => {
    const store = testStore();
    const { h } = confirmedCause(store);
    blastRadiusEvidence(store, 'applyDiscount', 0);
    const action = store.proposeAction(draftAction());
    const decision = await review(store, action.id);

    expect(decision.reviewed.evidenceIds.length).toBe(store.state.evidence.length);
    expect(decision.reviewed.hypothesisIds).toContain(h.id);
    expect(decision.reasoningSource).toBe('policy-kernel');
  });
});

describe('REQUEST_MORE_EVIDENCE', () => {
  it('withholds authorization when nobody has established who depends on the changed code', async () => {
    const store = testStore();
    confirmedCause(store);
    const action = store.proposeAction(draftAction());
    const decision = await review(store, action.id);

    expect(decision.verdict).toBe('REQUEST_MORE_EVIDENCE');
    expect(decision.requiredEvidence[0]!.assignTo).toBe('dependency-investigator');
    // And the requirement is real and trackable, not just prose.
    expect(store.requirement(decision.requiredEvidence[0]!.requirementId!)).toBeDefined();
  });

  it('approves the identical action once that evidence exists — the evidence is what changed', async () => {
    const store = testStore();
    confirmedCause(store);
    blastRadiusEvidence(store, 'applyDiscount', 0);
    const action = store.proposeAction(draftAction());
    const decision = await review(store, action.id);

    expect(decision.verdict).toBe('APPROVE');
    expect(decision.conditions.some((c) => /verify/i.test(c))).toBe(true);
  });

  it('demands a confirmed root cause before any code change', async () => {
    const store = testStore();
    const action = store.proposeAction(draftAction());
    const decision = await review(store, action.id);

    expect(decision.verdict).toBe('REQUEST_MORE_EVIDENCE');
    expect(decision.reasons.some((r) => /root cause/i.test(r))).toBe(true);
  });

  it('catches a claim that tests pass when no test has been run', async () => {
    const store = testStore();
    confirmedCause(store);
    blastRadiusEvidence(store, 'applyDiscount', 0);
    const action = store.proposeAction(draftAction({ description: 'Trivial change; all tests pass.' }));
    const decision = await review(store, action.id);

    expect(decision.verdict).toBe('REQUEST_MORE_EVIDENCE');
    expect(decision.reviewed.unsupportedClaims.some((c) => /tests pass/i.test(c))).toBe(true);
  });

  it('catches a claim that something is verified when verification has not run', async () => {
    const store = testStore();
    confirmedCause(store);
    blastRadiusEvidence(store, 'applyDiscount', 0);
    const action = store.proposeAction(draftAction({ rationale: 'This fix is verified and safe.' }));
    const decision = await review(store, action.id);

    expect(decision.verdict).toBe('REQUEST_MORE_EVIDENCE');
    expect(decision.reviewed.unsupportedClaims.some((c) => /verified/i.test(c))).toBe(true);
  });
});

describe('REJECT', () => {
  it('rejects a silent default added to a module other callers depend on', async () => {
    const store = testStore();
    confirmedCause(store, 'The defect is in src/money.js (formatMoney).');
    blastRadiusEvidence(store, 'formatMoney', 3);
    const action = store.proposeAction(
      draftAction({
        title: 'Default the currency argument',
        payload: {
          files: ['src/money.js'],
          branch: 'rescue/x',
          base: 'main',
          edits: [{ path: 'src/money.js', find: 'function formatMoney(amountMinor, currency)', replace: "function formatMoney(amountMinor, currency = 'USD')" }],
        },
      }),
    );
    const decision = await review(store, action.id);

    expect(decision.verdict).toBe('REJECT');
    expect(decision.reasons.some((r) => /quiet wrong answer|silent default/i.test(r))).toBe(true);
  });

  it('rejects a change that reaches beyond the file its cause implicates', async () => {
    const store = testStore();
    confirmedCause(store, 'The defect is in src/discount.js (applyDiscount) at line 26.');
    blastRadiusEvidence(store, 'applyDiscount', 0);
    const action = store.proposeAction(draftAction({ payload: { files: ['src/discount.js', 'src/tax.js'], branch: 'rescue/x', base: 'main' } }));
    const decision = await review(store, action.id);

    expect(decision.verdict).toBe('REJECT');
    expect(decision.policyViolations.some((v) => /out of scope/i.test(v))).toBe(true);
  });

  it('rejects a change that deletes assertions from an existing test', async () => {
    const store = testStore();
    confirmedCause(store);
    blastRadiusEvidence(store, 'applyDiscount', 0);
    const action = store.proposeAction(
      draftAction({
        payload: {
          files: ['src/discount.js', 'test/discount.test.js'],
          branch: 'rescue/x',
          base: 'main',
          edits: [
            { path: 'test/discount.test.js', find: 'assert.strictEqual(result.totalMinor, 1800);\nassert.ok(result.display);', replace: 'assert.strictEqual(result.totalMinor, 1800);' },
          ],
        },
      }),
    );
    const decision = await review(store, action.id);

    expect(decision.verdict).toBe('REJECT');
    // Assert on the behaviour, not the exact wording.
    expect(decision.policyViolations.some((v) => /assertion/i.test(v))).toBe(true);
    expect(decision.reasons.some((r) => /weakens existing tests/i.test(r))).toBe(true);
  });

  it('refuses to publish a pull request whose suite is failing', async () => {
    const store = testStore();
    confirmedCause(store);
    store.state.remediation.status = 'APPLIED';
    store.addTestRun({
      id: 't1', command: 'npm test', cwd: '.', at: new Date().toISOString(), durationMs: 10,
      passed: false, total: 17, failed: 3, mode: 'REAL', runBy: 'remediation-engineer', stdout: '', stderr: '', exitCode: 1,
    });
    const action = store.proposeAction(draftAction({ actionClass: 'CREATE_PR', payload: { files: ['src/discount.js'], head: 'rescue/x', base: 'main' } }));
    const decision = await review(store, action.id);

    expect(decision.verdict).toBe('REJECT');
    expect(decision.policyViolations.some((v) => /test run failed/i.test(v))).toBe(true);
  });

  it('refuses to authorize an action that cites disputed evidence', async () => {
    const store = testStore();
    const { h, fact } = confirmedCause(store);
    blastRadiusEvidence(store, 'applyDiscount', 0);
    store.disputeEvidence(fact.id, 'verification-engineer', 'contradicted by the baseline run');
    const action = store.proposeAction(draftAction({ evidenceIds: [fact.id], hypothesisId: h.id }));
    const decision = await review(store, action.id);

    expect(decision.reviewed.contradictionsFound.length).toBeGreaterThan(0);
    expect(decision.verdict).not.toBe('APPROVE');
  });
});

describe('the security review runs before authorization', () => {
  it('flags a credential committed in a patch', async () => {
    const store = testStore();
    const action = store.proposeAction(
      draftAction({
        payload: {
          files: ['src/config.js'],
          newFiles: [{ path: 'src/config.js', content: "const token = 'ghp_abcdefghijklmnopqrstuvwxyz0123';" }],
        },
      }),
    );
    await securityReviewer.run(ctxFor('security-reviewer', store, testProviders(), 'Review', { actionId: action.id }));
    const ev = store.state.evidence.find((e) => e.sourceType === 'security_review')!;
    expect(ev.claim).toMatch(/GitHub token/i);
  });

  it('flags error suppression introduced by a patch', async () => {
    const store = testStore();
    const action = store.proposeAction(
      draftAction({
        payload: { files: ['src/a.js'], edits: [{ path: 'src/a.js', find: 'doWork();', replace: 'try { doWork(); } catch (e) {}' }] },
      }),
    );
    await securityReviewer.run(ctxFor('security-reviewer', store, testProviders(), 'Review', { actionId: action.id }));
    expect(store.state.evidence.find((e) => e.sourceType === 'security_review')!.claim).toMatch(/empty catch/i);
  });

  it('passes a clean, narrow patch', async () => {
    const store = testStore();
    const action = store.proposeAction(
      draftAction({
        payload: { files: ['src/discount.js'], edits: [{ path: 'src/discount.js', find: 'cart.currencyCode', replace: 'cart.currency' }] },
      }),
    );
    await securityReviewer.run(ctxFor('security-reviewer', store, testProviders(), 'Review', { actionId: action.id }));
    expect(store.state.evidence.find((e) => e.sourceType === 'security_review')!.claim).toMatch(/no protected paths/i);
  });
});

describe('the Guardian loop as it plays out end to end', () => {
  it('withholds authorization first, then approves after the gap is closed', async () => {
    const state = await runScenario('checkout-discount-regression');
    const verdicts = guardianVerdicts(state);

    expect(verdicts[0]).toBe('REQUEST_MORE_EVIDENCE');
    expect(verdicts).toContain('APPROVE');
    // The approved proposal is a different action that supersedes the blocked one.
    const superseded = state.actions.find((a) => a.supersededBy);
    expect(superseded).toBeDefined();
    expect(state.actions.find((a) => a.id === superseded!.supersededBy)!.supersedes).toBe(superseded!.id);
  });

  it('never executes a code change without a recorded approval', async () => {
    const state = await runScenario('checkout-discount-regression');
    for (const action of state.actions) {
      if (action.status !== 'EXECUTED') continue;
      expect(action.guardianDecisions.at(-1)?.verdict).toBe('APPROVE');
    }
  });
});
