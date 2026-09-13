import type { ActionClass, GuardianDecision, ProposedAction } from './types';

/**
 * Authorization is enforced here, in code, on the only path that reaches a mutating
 * provider call. Prompts are not a security boundary: an agent that "decides" it is
 * allowed to merge still cannot, because `assertAuthorized` runs before the executor
 * touches a provider and throws.
 */

export type Requirement = 'auto' | 'guardian' | 'human' | 'forbidden';

export interface Policy {
  /** What each action class requires before it may execute. */
  requirements: Record<ActionClass, Requirement>;
  /** Branches the system may never push to directly. */
  protectedBranches: string[];
  /** Path patterns a code modification may never touch. */
  forbiddenPathPatterns: RegExp[];
  /** Upper bound on files a single automated remediation may change. */
  maxFilesChanged: number;
  /** Upper bound on changed lines, to stop a "rewrite the module" remediation. */
  maxChangedLines: number;
  /** Explicit human grants, keyed by action class. Empty by default. */
  humanGrants: ActionClass[];
  /** Require an independent verification agent before an incident may be closed as resolved. */
  requireIndependentVerification: boolean;
  /**
   * Repositories this deployment may *write* to (`owner/name`, `owner/*`, or `*`).
   *
   * Reading is allowed for any public repository — that is the product. Writing is not: a
   * publicly reachable deployment holding a write-capable token would otherwise let any visitor
   * open pull requests against every repository that token can reach. Empty means no writes.
   */
  writableRepos: string[];
}

export const DEFAULT_POLICY: Policy = {
  requirements: {
    READ_ONLY: 'auto',
    LOW_RISK: 'auto',
    MODIFY_CODE: 'guardian',
    CREATE_PR: 'guardian',
    MERGE: 'human',
    DEPLOY: 'human',
    DESTRUCTIVE: 'forbidden',
  },
  protectedBranches: ['main', 'master', 'production', 'release'],
  forbiddenPathPatterns: [
    /(^|\/)\.env(\.|$)/i,
    /(^|\/)\.git\//i,
    /(^|\/)(id_rsa|id_ed25519|\.pem|\.p12|\.keystore)$/i,
    /(^|\/)secrets?\//i,
    /(^|\/)\.github\/workflows\//i, // CI config changes are a privilege-escalation path
    /(^|\/)node_modules\//i,
  ],
  maxFilesChanged: 8,
  maxChangedLines: 400,
  humanGrants: [],
  requireIndependentVerification: true,
  writableRepos: (process.env.RESCUE_WRITABLE_REPOS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
};

/** Does `repo` match an allow-list entry (`owner/name`, `owner/*`, or `*`)? */
export function repoIsWritable(repo: string, policy: Policy = DEFAULT_POLICY): boolean {
  return policy.writableRepos.some((pattern) => {
    if (pattern === '*') return true;
    if (pattern.endsWith('/*')) return repo.toLowerCase().startsWith(pattern.slice(0, -1).toLowerCase());
    return pattern.toLowerCase() === repo.toLowerCase();
  });
}

export class AuthorizationError extends Error {
  readonly code = 'AUTHORIZATION_DENIED';
  constructor(
    message: string,
    readonly actionId: string,
    readonly actionClass: ActionClass,
    readonly requirement: Requirement,
  ) {
    super(message);
    this.name = 'AuthorizationError';
  }
}

function latestDecision(action: ProposedAction): GuardianDecision | undefined {
  return action.guardianDecisions[action.guardianDecisions.length - 1];
}

/**
 * Throws unless `action` is authorized under `policy`.
 *
 * Deliberately ignores the proposing agent's confidence: confidence is an epistemic
 * claim, authorization is a permission. High confidence never grants permission.
 */
export function assertAuthorized(action: ProposedAction, policy: Policy = DEFAULT_POLICY): void {
  const requirement = policy.requirements[action.actionClass];

  if (requirement === 'forbidden') {
    throw new AuthorizationError(
      `Action class ${action.actionClass} is forbidden by policy and cannot be authorized by any agent.`,
      action.id,
      action.actionClass,
      requirement,
    );
  }

  if (requirement === 'human' && !policy.humanGrants.includes(action.actionClass)) {
    throw new AuthorizationError(
      `Action class ${action.actionClass} requires explicit human authorization, which has not been granted.`,
      action.id,
      action.actionClass,
      requirement,
    );
  }

  if (requirement === 'guardian' || requirement === 'human') {
    const decision = latestDecision(action);
    if (!decision) {
      throw new AuthorizationError(
        `Action ${action.id} requires Guardian review and has none.`,
        action.id,
        action.actionClass,
        requirement,
      );
    }
    if (decision.verdict !== 'APPROVE') {
      throw new AuthorizationError(
        `Guardian verdict is ${decision.verdict}; execution refused.`,
        action.id,
        action.actionClass,
        requirement,
      );
    }
    if (action.status !== 'APPROVED' && action.status !== 'EXECUTING') {
      throw new AuthorizationError(
        `Action status is ${action.status}; only APPROVED actions may execute.`,
        action.id,
        action.actionClass,
        requirement,
      );
    }
  }

  // Class-specific structural checks. These apply even to an approved action: the Guardian
  // authorizes intent, the policy engine still enforces shape.
  if (action.actionClass === 'MODIFY_CODE' || action.actionClass === 'CREATE_PR' || action.actionClass === 'MERGE') {
    const repo = String(action.payload.repo ?? action.target.resource ?? '');
    if (repo && !repoIsWritable(repo, policy)) {
      throw new AuthorizationError(
        policy.writableRepos.length === 0
          ? `This deployment is read-only: no repository is on the write allow-list, so "${repo}" cannot be modified. Set RESCUE_WRITABLE_REPOS to permit writes.`
          : `"${repo}" is not on this deployment's write allow-list (${policy.writableRepos.join(', ')}). Investigation is read-only for repositories that are not listed.`,
        action.id,
        action.actionClass,
        requirement,
      );
    }
  }

  if (action.actionClass === 'MODIFY_CODE' || action.actionClass === 'CREATE_PR') {
    const files = readFiles(action);
    if (files.length > policy.maxFilesChanged) {
      throw new AuthorizationError(
        `Remediation touches ${files.length} files, above the policy limit of ${policy.maxFilesChanged}.`,
        action.id,
        action.actionClass,
        requirement,
      );
    }
    for (const path of files) {
      const bad = policy.forbiddenPathPatterns.find((p) => p.test(path));
      if (bad) {
        throw new AuthorizationError(
          `Path "${path}" is protected by policy (${bad}) and may not be modified automatically.`,
          action.id,
          action.actionClass,
          requirement,
        );
      }
    }
    const branch = String(action.payload.branch ?? '');
    if (branch && policy.protectedBranches.includes(branch)) {
      throw new AuthorizationError(
        `Refusing to write directly to protected branch "${branch}".`,
        action.id,
        action.actionClass,
        requirement,
      );
    }
  }

  if (action.actionClass === 'CREATE_PR') {
    const base = String(action.payload.base ?? '');
    const head = String(action.payload.head ?? '');
    if (base && head && base === head) {
      throw new AuthorizationError(`PR base and head are the same branch ("${base}").`, action.id, action.actionClass, requirement);
    }
  }
}

function readFiles(action: ProposedAction): string[] {
  const raw = action.payload.files;
  if (!Array.isArray(raw)) return [];
  return raw.map((f) => (typeof f === 'string' ? f : String((f as { path?: string }).path ?? ''))).filter(Boolean);
}

/** Non-throwing form, for the UI and for the Guardian's own pre-check. */
export function checkAuthorization(action: ProposedAction, policy: Policy = DEFAULT_POLICY): { ok: boolean; reason?: string } {
  try {
    assertAuthorized(action, policy);
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

export function classifyRisk(actionClass: ActionClass): 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL' {
  switch (actionClass) {
    case 'READ_ONLY':
      return 'LOW';
    case 'LOW_RISK':
      return 'LOW';
    case 'MODIFY_CODE':
      return 'MEDIUM';
    case 'CREATE_PR':
      return 'MEDIUM';
    case 'MERGE':
      return 'HIGH';
    case 'DEPLOY':
      return 'HIGH';
    case 'DESTRUCTIVE':
      return 'CRITICAL';
  }
}
