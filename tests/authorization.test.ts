import { describe, expect, it } from 'vitest';
import { assertAuthorized, AuthorizationError, DEFAULT_POLICY, checkAuthorization } from '@/core/authz';
import { guardian } from '@/agents/guardian';
import { remediationEngineer } from '@/agents/remediation-engineer';
import { ctxFor, draftAction, testProviders, testStore } from './helpers';
import type { GuardianDecision } from '@/core/types';

/**
 * Authorization must be enforced by code on the execution path, not by prompting.
 * These tests bypass every agent and attack `assertAuthorized` directly.
 */

const approved = (actionId: string): GuardianDecision => ({
  id: 'gd_test',
  actionId,
  verdict: 'APPROVE',
  at: new Date().toISOString(),
  independentRisk: { level: 'LOW', blastRadius: 'x', reversible: true, affects: [], requiresVerification: true, notes: [] },
  reasons: [],
  policyViolations: [],
  requiredEvidence: [],
  conditions: [],
  reviewed: { evidenceIds: [], hypothesisIds: [], contradictionsFound: [], unsupportedClaims: [] },
  reasoningSource: 'policy-kernel',
});

describe('action class policy', () => {
  it('refuses a DESTRUCTIVE action even when the Guardian approved it', () => {
    const store = testStore();
    const action = store.proposeAction(draftAction({ actionClass: 'DESTRUCTIVE', title: 'Drop the production database' }));
    action.guardianDecisions.push(approved(action.id));
    action.status = 'APPROVED';

    expect(() => assertAuthorized(action, DEFAULT_POLICY)).toThrow(AuthorizationError);
    expect(() => assertAuthorized(action, DEFAULT_POLICY)).toThrow(/forbidden by policy/i);
  });

  it('refuses MERGE without an explicit human grant, approval notwithstanding', () => {
    const store = testStore();
    const action = store.proposeAction(draftAction({ actionClass: 'MERGE', title: 'Merge the fix' }));
    action.guardianDecisions.push(approved(action.id));
    action.status = 'APPROVED';

    expect(() => assertAuthorized(action, DEFAULT_POLICY)).toThrow(/human authorization/i);
  });

  it('permits MERGE once a human grant exists — the grant, not the agent, is what changes', () => {
    const store = testStore();
    const action = store.proposeAction(draftAction({ actionClass: 'MERGE', payload: { files: [], base: 'main', head: 'rescue/x' } }));
    action.guardianDecisions.push(approved(action.id));
    action.status = 'APPROVED';

    expect(checkAuthorization(action, { ...DEFAULT_POLICY, humanGrants: ['MERGE'] }).ok).toBe(true);
  });

  it('refuses a code change that has never been reviewed', () => {
    const store = testStore();
    const action = store.proposeAction(draftAction());
    expect(() => assertAuthorized(action, DEFAULT_POLICY)).toThrow(/requires Guardian review/i);
  });

  it('refuses a code change the Guardian rejected', () => {
    const store = testStore();
    const action = store.proposeAction(draftAction());
    action.guardianDecisions.push({ ...approved(action.id), verdict: 'REJECT' });
    action.status = 'REJECTED';
    expect(() => assertAuthorized(action, DEFAULT_POLICY)).toThrow(/verdict is REJECT/i);
  });

  it('refuses a code change while the Guardian is still asking for evidence', () => {
    const store = testStore();
    const action = store.proposeAction(draftAction());
    action.guardianDecisions.push({ ...approved(action.id), verdict: 'REQUEST_MORE_EVIDENCE' });
    action.status = 'NEEDS_EVIDENCE';
    expect(() => assertAuthorized(action, DEFAULT_POLICY)).toThrow(/REQUEST_MORE_EVIDENCE/);
  });
});

describe('structural limits apply even to approved actions', () => {
  const approve = (a: ReturnType<typeof testStore>['proposeAction'] extends (...args: never) => infer R ? R : never) => {
    a.guardianDecisions.push(approved(a.id));
    a.status = 'APPROVED';
    return a;
  };

  it('refuses to touch a protected path', () => {
    const store = testStore();
    const action = approve(store.proposeAction(draftAction({ payload: { files: ['.env.production'], branch: 'rescue/x', base: 'main' } })));
    expect(() => assertAuthorized(action, DEFAULT_POLICY)).toThrow(/protected by policy/i);
  });

  it('refuses to touch CI workflow definitions', () => {
    const store = testStore();
    const action = approve(store.proposeAction(draftAction({ payload: { files: ['.github/workflows/deploy.yml'], branch: 'rescue/x', base: 'main' } })));
    expect(() => assertAuthorized(action, DEFAULT_POLICY)).toThrow(/protected by policy/i);
  });

  it('refuses to write directly to a protected branch', () => {
    const store = testStore();
    const action = approve(store.proposeAction(draftAction({ payload: { files: ['src/a.js'], branch: 'main', base: 'main' } })));
    expect(() => assertAuthorized(action, DEFAULT_POLICY)).toThrow(/protected branch/i);
  });

  it('refuses a change that sprawls beyond the file limit', () => {
    const store = testStore();
    const files = Array.from({ length: DEFAULT_POLICY.maxFilesChanged + 1 }, (_, i) => `src/file${i}.js`);
    const action = approve(store.proposeAction(draftAction({ payload: { files, branch: 'rescue/x', base: 'main' } })));
    expect(() => assertAuthorized(action, DEFAULT_POLICY)).toThrow(/above the policy limit/i);
  });

  it('refuses a pull request whose base and head are the same branch', () => {
    const store = testStore();
    const action = approve(store.proposeAction(draftAction({ actionClass: 'CREATE_PR', payload: { files: [], base: 'main', head: 'main' } })));
    expect(() => assertAuthorized(action, DEFAULT_POLICY)).toThrow(/same branch/i);
  });
});

describe('the executor refuses unauthorized work', () => {
  it('records AUTHORIZATION_DENIED rather than performing the action', async () => {
    const store = testStore();
    const providers = testProviders();
    const action = store.proposeAction(draftAction({ actionClass: 'MERGE' }));
    action.guardianDecisions.push(approved(action.id));
    action.status = 'APPROVED';

    const ctx = ctxFor('remediation-engineer', store, providers, 'Execute it', { execute: true, actionId: action.id });
    const result = await remediationEngineer.run(ctx);

    expect(result.ok).toBe(false);
    expect(store.state.audit.some((e) => e.type === 'AUTHORIZATION_DENIED')).toBe(true);
    expect(store.action(action.id)!.status).toBe('REJECTED');
    // Nothing was applied.
    expect(store.state.remediation.files).toHaveLength(0);
  });
});

describe('confidence is not authorization', () => {
  it('withholds authorization from a maximally confident proposal that lacks evidence', async () => {
    const store = testStore();
    const providers = testProviders();

    const h = store.addHypothesis('root-cause-analyst', 'The defect is in src/discount.js (applyDiscount).', 0.99);
    store.addEvidence('sentry-investigator', {
      kind: 'FACT',
      claim: 'Something happened in src/discount.js',
      source: 'sentry',
      sourceType: 'error_issue',
      confidence: 1,
      mode: 'SIMULATED',
      supportsHypotheses: [h.id],
    });
    store.updateHypothesis(h.id, 'root-cause-analyst', { status: 'CONFIRMED', confidence: 0.99 }, 'certain');

    const action = store.proposeAction(
      draftAction({
        rationale: 'I am completely certain.',
        risk: { level: 'LOW', blastRadius: 'nothing', reversible: true, affects: [], requiresVerification: false, notes: [] },
        hypothesisId: h.id,
      }),
    );

    await guardian.run(ctxFor('guardian', store, providers, 'Evaluate', { actionId: action.id }));

    const decision = store.action(action.id)!.guardianDecisions.at(-1)!;
    expect(decision.verdict).toBe('REQUEST_MORE_EVIDENCE');
    expect(decision.requiredEvidence.some((r) => /blast radius/i.test(r.description))).toBe(true);
    // And the action still cannot execute.
    expect(checkAuthorization(store.action(action.id)!).ok).toBe(false);
  });
});
