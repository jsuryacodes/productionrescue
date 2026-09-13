import { AGENT_REGISTRY } from '@/agents';
import { integrationStatuses } from '@/providers';
import type { Providers } from '@/providers/types';
import { createAgentContext, IdempotencyLedger, type RescueConfig } from './context';
import { buildLlmClient, type LlmClient } from './llm';
import { log } from './logger';
import { LlmPlanner, ReasoningKernel, type Planner } from './planner';
import { IncidentStore } from './state';
import type { AgentId, IncidentState } from './types';

const logger = log.scope('orchestrator');

/**
 * The orchestration loop.
 *
 * reason → select agent → execute → record structured result → reason again.
 *
 * The loop itself contains no incident knowledge: it does not know what a Sentry issue is,
 * what order investigations happen in, or when a fix is ready. It asks the planner what to
 * do next, runs that agent, writes the outcome to shared state, and asks again. Every
 * branch in the response comes from state, which is what makes the behaviour change when
 * the evidence changes.
 */
export class Orchestrator {
  readonly store: IncidentStore;
  private readonly kernel = new ReasoningKernel();
  private readonly planner: Planner;
  private readonly ledger = new IdempotencyLedger();
  private readonly llm?: LlmClient;
  private stopped = false;
  /** Pacing between steps. Zero in tests and on the CLI; non-zero makes a live run watchable. */
  private readonly stepDelayMs: number;

  constructor(
    store: IncidentStore,
    readonly providers: Providers,
    readonly config: RescueConfig,
    opts: { llm?: LlmClient | null; planner?: Planner; stepDelayMs?: number } = {},
  ) {
    this.store = store;
    this.stepDelayMs = opts.stepDelayMs ?? Number(process.env.RESCUE_STEP_DELAY_MS ?? 0);
    this.llm = opts.llm === null ? undefined : (opts.llm ?? buildLlmClient());
    this.planner = opts.planner ?? (this.llm ? new LlmPlanner(this.kernel, this.llm) : this.kernel);
    this.store.setIntegrations(integrationStatuses(providers));
    this.store.record('INCIDENT_OPENED', 'system', `${store.state.id}: ${store.state.title}`, {
      scenario: config.scenarioId,
      repo: config.repo,
      signal: store.state.signal,
      planner: this.llm ? `llm (${this.llm.provider}/${this.llm.model}) over the reasoning kernel` : 'reasoning kernel',
      stepDelayMs: this.stepDelayMs,
      allowRemediation: config.allowRemediation,
    });
  }

  stop(): void {
    this.stopped = true;
  }

  /** Runs until the planner has nothing left to do, the incident closes, or the step budget runs out. */
  async run(): Promise<IncidentState> {
    while (!this.stopped && this.store.state.steps < this.store.state.maxSteps) {
      const done = await this.step();
      if (done) break;
      if (this.stepDelayMs > 0) await new Promise((r) => setTimeout(r, this.stepDelayMs));
    }

    if (this.store.state.steps >= this.store.state.maxSteps && this.store.state.phase !== 'CLOSED') {
      this.store.block(`Step budget of ${this.store.state.maxSteps} exhausted before the incident reached a conclusion.`);
    }
    return this.store.state;
  }

  /** One reason-act-observe cycle. Returns true when the loop should end. */
  async step(): Promise<boolean> {
    const decision = await this.planner.plan({ store: this.store, config: this.config, llm: this.llm });
    this.store.recordPlannerDecision(decision);

    if (decision.done || !decision.agent) {
      logger.info(`stopping: ${decision.reason}`);
      return true;
    }

    const agent = AGENT_REGISTRY.get(decision.agent);
    if (!agent) {
      this.store.record('AGENT_FAILED', 'orchestrator', `No such agent: ${decision.agent}`, { agent: decision.agent });
      return false;
    }

    this.store.agentStatus(agent.id, 'WORKING', decision.directive);
    this.store.record('AGENT_DISPATCHED', 'orchestrator', `${agent.id}: ${decision.directive}`, {
      agent: agent.id,
      directive: decision.directive,
      reason: decision.reason,
      source: decision.source,
    });

    const ctx = createAgentContext({
      agent: agent.id,
      store: this.store,
      providers: this.providers,
      config: this.config,
      ledger: this.ledger,
      directive: decision.directive,
      inputs: decision.inputs ?? {},
      llm: this.llm,
    });

    const started = Date.now();
    const evidenceBefore = this.store.state.evidence.length;
    try {
      const result = await agent.run(ctx);
      this.store.agentStatus(agent.id, result.ok ? 'DONE' : 'FAILED', undefined);
      this.store.record(result.ok ? 'AGENT_COMPLETED' : 'AGENT_FAILED', agent.id, result.summary, {
        agent: agent.id,
        ok: result.ok,
        durationMs: Date.now() - started,
        error: result.error,
      });
      // Dispatching an agent in answer to a message closes that message.
      if (decision.inputs?.messageId) this.store.resolveMessage(String(decision.inputs.messageId), agent.id);

      // An evidence gap the planner dispatched is closed once the agent has actually produced
      // evidence for it. Without this the same gap is re-dispatched forever; with it, an agent
      // that produced nothing leaves the gap open so the planner can retry or escalate.
      const requirementId = decision.inputs?.requirementId ? String(decision.inputs.requirementId) : undefined;
      const produced = this.store.state.evidence.slice(evidenceBefore);
      if (requirementId && result.ok && produced.length > 0 && !this.store.requirement(requirementId)?.satisfied) {
        this.store.satisfyRequirement(requirementId, agent.id, produced.map((e) => e.id), result.summary);
      }
    } catch (err) {
      // An agent throwing is a bug in that agent, not a reason to abandon the incident.
      const message = err instanceof Error ? err.message : String(err);
      this.store.agentStatus(agent.id, 'FAILED', undefined);
      this.store.record('AGENT_FAILED', agent.id, `Unhandled error: ${message}`, { agent: agent.id, stack: err instanceof Error ? err.stack?.slice(0, 1200) : undefined });
      logger.error(`${agent.id} threw`, { message });
    }

    if (this.store.state.phase === 'CLOSED') return true;
    if (this.store.state.phase === 'BLOCKED') return true;
    return false;
  }
}

export interface RunOptions {
  store: IncidentStore;
  providers: Providers;
  config: RescueConfig;
  llm?: LlmClient | null;
  onEvent?: (state: IncidentState) => void;
}

export async function runIncident(opts: RunOptions): Promise<IncidentState> {
  const orchestrator = new Orchestrator(opts.store, opts.providers, opts.config, { llm: opts.llm });
  if (opts.onEvent) opts.store.on('change', opts.onEvent);
  try {
    return await orchestrator.run();
  } finally {
    if (opts.onEvent) opts.store.off('change', opts.onEvent);
  }
}

export type { AgentId };
