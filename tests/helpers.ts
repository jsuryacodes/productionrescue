import { DEFAULT_POLICY, type Policy } from '@/core/authz';
import { createAgentContext, IdempotencyLedger, type AgentContext, type RescueConfig } from '@/core/context';
import { fingerprint, resetIds } from '@/core/ids';
import { Orchestrator } from '@/core/orchestrator';
import { createIncidentState, IncidentStore } from '@/core/state';
import type { AgentId, IncidentState, ProposedAction, RiskAssessment } from '@/core/types';
import { buildProviders, faults } from '@/providers';
import type { Providers } from '@/providers/types';
import { buildScenario } from '@/scenarios';

/**
 * Test helpers.
 *
 * Everything here builds the *real* system — the real store, the real providers, the real
 * orchestrator. Nothing is stubbed out for convenience, because a test that exercises a
 * simplified copy of the system tells you nothing about the system.
 */

/**
 * Policy for tests that are not themselves about the write allow-list. The allow-list is
 * empty by default (a deployment is read-only until told otherwise), so tests that exercise
 * remediation have to declare their fixture repository writable, exactly as a scenario does.
 */
export const TEST_POLICY: Policy = { ...DEFAULT_POLICY, writableRepos: ['acme/*', 'jsuryacodes/*'] };

export function testConfig(overrides: Partial<RescueConfig> = {}): RescueConfig {
  return {
    scenarioId: 'test',
    repo: 'acme/checkout-api',
    baseBranch: 'main',
    sentryProject: 'checkout-api',
    sentryIssueId: 'CHECKOUT-API-4F2',
    slackChannel: 'inc-test',
    reportTo: ['test@example.com'],
    testCommand: 'npm test',
    maxSteps: 60,
    policy: TEST_POLICY,
    allowRemediation: true,
    ...overrides,
  };
}

export function testStore(overrides: Partial<Parameters<typeof createIncidentState>[0]> = {}): IncidentStore {
  return new IncidentStore(
    createIncidentState({
      scenarioId: 'test',
      title: 'Test incident',
      severity: 'SEV2',
      signal: {
        source: 'sentry',
        externalId: 'CHECKOUT-API-4F2',
        title: 'TypeError',
        detail: '1847 events affecting 612 users',
        receivedAt: '2026-09-13T08:10:00.000Z',
        fingerprint: fingerprint('test'),
      },
      ...overrides,
    }),
  );
}

export function testProviders(): Providers {
  return buildProviders({ forceMock: true });
}

export function ctxFor(agent: AgentId, store: IncidentStore, providers: Providers, directive = '', inputs: Record<string, unknown> = {}, config = testConfig()): AgentContext {
  return createAgentContext({ agent, store, providers, config, ledger: new IdempotencyLedger(), directive, inputs });
}

/** Run a full incident through the real orchestrator. */
export async function runScenario(
  scenarioId: string,
  opts: { policy?: Partial<Policy>; faults?: string; maxSteps?: number } = {},
): Promise<IncidentState> {
  resetIds();
  faults.reset();
  const built = await buildScenario(scenarioId, { forceMock: true });
  if (opts.faults) faults.configure(opts.faults);
  if (opts.policy) Object.assign(built.config.policy, opts.policy);
  if (opts.maxSteps) built.store.state.maxSteps = opts.maxSteps;
  const orchestrator = new Orchestrator(built.store, built.providers, built.config, { llm: null });
  return orchestrator.run();
}

/** Build an orchestrator without running it, so a test can drive single steps. */
export async function scenarioOrchestrator(scenarioId: string, opts: { policy?: Partial<Policy> } = {}) {
  resetIds();
  faults.reset();
  const built = await buildScenario(scenarioId, { forceMock: true });
  if (opts.policy) Object.assign(built.config.policy, opts.policy);
  return { ...built, orchestrator: new Orchestrator(built.store, built.providers, built.config, { llm: null }) };
}

export const LOW_RISK: RiskAssessment = {
  level: 'LOW',
  blastRadius: 'one file',
  reversible: true,
  affects: [],
  requiresVerification: true,
  notes: [],
};

export function draftAction(overrides: Partial<Omit<ProposedAction, 'id' | 'proposedAt' | 'status' | 'guardianDecisions' | 'attempts' | 'idempotencyKey'>> = {}) {
  return {
    actionClass: 'MODIFY_CODE' as const,
    title: 'Test change',
    description: 'A test change.',
    proposedBy: 'remediation-engineer' as AgentId,
    target: { provider: 'github' as const, resource: 'acme/checkout-api' },
    payload: { files: ['src/discount.js'], branch: 'rescue/test', base: 'main' },
    rationale: 'because',
    evidenceIds: [],
    risk: LOW_RISK,
    ...overrides,
  };
}

/** The sequence of agents the planner actually chose, in order. */
export function agentTrace(state: IncidentState): AgentId[] {
  return state.plannerLog.map((p) => p.agent).filter((a): a is AgentId => a !== null);
}

export function guardianVerdicts(state: IncidentState): string[] {
  return state.actions.flatMap((a) => a.guardianDecisions.map((d) => d.verdict));
}
