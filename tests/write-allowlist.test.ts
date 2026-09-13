import { describe, expect, it } from 'vitest';
import { assertAuthorized, AuthorizationError, DEFAULT_POLICY, repoIsWritable, type Policy } from '@/core/authz';
import { draftAction, testStore } from './helpers';
import type { GuardianDecision } from '@/core/types';

/**
 * A publicly reachable deployment holds a token that can write to repositories. Without an
 * allow-list, any visitor could point it at someone else's project and have it open a pull
 * request there. Reading stays open — that is the product — but writing is gated.
 */

const approved: GuardianDecision = {
  id: 'gd', actionId: 'a', verdict: 'APPROVE', at: new Date().toISOString(),
  independentRisk: { level: 'LOW', blastRadius: '', reversible: true, affects: [], requiresVerification: true, notes: [] },
  reasons: [], policyViolations: [], requiredEvidence: [], conditions: [],
  reviewed: { evidenceIds: [], hypothesisIds: [], contradictionsFound: [], unsupportedClaims: [] },
  reasoningSource: 'policy-kernel',
};

function approvedAction(repo: string, policyOverrides: Partial<Policy> = {}) {
  const store = testStore();
  const action = store.proposeAction(
    draftAction({
      target: { provider: 'github', resource: repo },
      payload: { repo, files: ['src/a.js'], branch: 'rescue/x', base: 'main' },
    }),
  );
  action.guardianDecisions.push({ ...approved, actionId: action.id });
  action.status = 'APPROVED';
  return { action, policy: { ...DEFAULT_POLICY, ...policyOverrides } };
}

describe('repository write allow-list', () => {
  it('matches exactly, by owner wildcard, and by global wildcard', () => {
    const policy = (repos: string[]) => ({ ...DEFAULT_POLICY, writableRepos: repos });
    expect(repoIsWritable('acme/api', policy(['acme/api']))).toBe(true);
    expect(repoIsWritable('acme/api', policy(['acme/*']))).toBe(true);
    expect(repoIsWritable('acme/api', policy(['*']))).toBe(true);
    expect(repoIsWritable('ACME/API', policy(['acme/api']))).toBe(true);
    expect(repoIsWritable('other/api', policy(['acme/*']))).toBe(false);
    expect(repoIsWritable('acme/api', policy([]))).toBe(false);
  });

  it('refuses to modify a repository that is not on the list, even when approved', () => {
    const { action, policy } = approvedAction('someone-else/their-project', { writableRepos: ['jsuryacodes/*'] });
    expect(() => assertAuthorized(action, policy)).toThrow(AuthorizationError);
    expect(() => assertAuthorized(action, policy)).toThrow(/not on this deployment's write allow-list/i);
  });

  it('permits a repository that is on the list', () => {
    const { action, policy } = approvedAction('jsuryacodes/checkout-api-demo', { writableRepos: ['jsuryacodes/*'] });
    expect(() => assertAuthorized(action, policy)).not.toThrow();
  });

  it('is read-only by default — an empty list permits no writes anywhere', () => {
    const { action, policy } = approvedAction('anyone/anything', { writableRepos: [] });
    expect(() => assertAuthorized(action, policy)).toThrow(/read-only/i);
  });

  it('gates pull requests and merges, not only file edits', () => {
    for (const actionClass of ['CREATE_PR', 'MERGE'] as const) {
      const store = testStore();
      const action = store.proposeAction(
        draftAction({ actionClass, target: { provider: 'github', resource: 'stranger/repo' }, payload: { repo: 'stranger/repo', files: [], head: 'rescue/x', base: 'main' } }),
      );
      action.guardianDecisions.push({ ...approved, actionId: action.id });
      action.status = 'APPROVED';
      const policy = { ...DEFAULT_POLICY, writableRepos: ['jsuryacodes/*'], humanGrants: ['MERGE' as const] };
      expect(() => assertAuthorized(action, policy)).toThrow(/allow-list/i);
    }
  });
});
