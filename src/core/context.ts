import { IdempotencyLedger, runTool, type ToolOutcome } from './resilience';
import type { IncidentStore } from './state';
import type { Policy } from './authz';
import type { AgentId, AgentMessage, Evidence, ExecutionMode, MessageType, ProviderName } from './types';
import type { Providers } from '@/providers/types';
import type { LlmClient } from './llm';

export interface RescueConfig {
  scenarioId: string;
  /** `owner/name` of the repository under investigation. */
  repo: string;
  baseBranch: string;
  /** Sentry project slug and issue id that opened the incident. */
  sentryProject: string;
  sentryIssueId: string;
  slackChannel: string;
  reportTo: string[];
  /** Test command run inside the workspace. */
  testCommand?: string;
  maxSteps: number;
  policy: Policy;
  /** When false the run stops before any code modification (investigation-only mode). */
  allowRemediation: boolean;
}

export interface AgentContext {
  readonly agent: AgentId;
  readonly store: IncidentStore;
  readonly providers: Providers;
  readonly config: RescueConfig;
  readonly policy: Policy;
  readonly ledger: IdempotencyLedger;
  readonly llm?: LlmClient;
  /** What the planner asked this agent to do on this invocation. */
  readonly directive: string;
  readonly inputs: Record<string, unknown>;

  /** Run a provider call with timeout, retry, structured errors and an audit record. */
  tool<T>(opts: {
    provider: ProviderName;
    tool: string;
    input: unknown;
    mode?: ExecutionMode;
    retries?: number;
    timeoutMs?: number;
    summarize?: (out: T) => string;
    fn: () => Promise<T>;
  }): Promise<ToolOutcome<T>>;

  /** Record an observation with provenance. */
  observe(input: Omit<Evidence, 'id' | 'recordedAt' | 'producedBy'>): Evidence;

  /** Say something to another agent. Mirrored to Slack as it happens. */
  say(msg: Omit<AgentMessage, 'id' | 'at' | 'from'>): Promise<AgentMessage>;
}

export interface Agent {
  readonly id: AgentId;
  readonly role: string;
  readonly description: string;
  /** Capabilities the planner uses to decide whether this agent can close a given gap. */
  readonly capabilities: string[];
  run(ctx: AgentContext): Promise<import('./types').AgentResult>;
}

export function createAgentContext(input: {
  agent: AgentId;
  store: IncidentStore;
  providers: Providers;
  config: RescueConfig;
  ledger: IdempotencyLedger;
  directive: string;
  inputs?: Record<string, unknown>;
  llm?: LlmClient;
}): AgentContext {
  const { agent, store, providers, config, ledger } = input;

  const providerMode = (provider: ProviderName): ExecutionMode => {
    switch (provider) {
      case 'sentry':
        return providers.sentry.mode;
      case 'github':
        return providers.github.mode;
      case 'linear':
        return providers.linear.mode;
      case 'slack':
        return providers.slack.mode;
      case 'gmail':
        return providers.gmail.mode;
      case 'runtime':
        return providers.workspace.mode;
    }
  };

  const ctx: AgentContext = {
    agent,
    store,
    providers,
    config,
    policy: config.policy,
    ledger,
    llm: input.llm,
    directive: input.directive,
    inputs: input.inputs ?? {},

    async tool(opts) {
      return runTool({
        agent,
        provider: opts.provider,
        tool: opts.tool,
        input: opts.input,
        mode: opts.mode ?? providerMode(opts.provider),
        fn: opts.fn,
        retries: opts.retries,
        timeoutMs: opts.timeoutMs,
        summarize: opts.summarize,
        onExecution: (exec) => store.recordToolExecution(exec),
      });
    },

    observe(evidenceInput) {
      const ev = store.addEvidence(agent, evidenceInput);
      store.countFinding(agent);
      return ev;
    },

    async say(msg) {
      const message = store.postMessage(agent, msg);
      await mirrorToSlack(ctx, message);
      return message;
    },
  };

  return ctx;
}

const SLACK_ICON: Record<MessageType, string> = {
  FINDING: ':mag:',
  REQUEST: ':raising_hand:',
  HYPOTHESIS: ':thought_balloon:',
  CHALLENGE: ':warning:',
  HANDOFF: ':arrow_right:',
  ACTION_PROPOSED: ':hammer_and_wrench:',
  ACTION_RESULT: ':white_check_mark:',
  GUARDIAN_DECISION: ':shield:',
  VERIFICATION: ':test_tube:',
  STATUS: ':information_source:',
  ESCALATION: ':rotating_light:',
};

/**
 * Mirror an agent message into the incident Slack channel.
 *
 * A Slack failure must never stop an investigation, so this degrades to recording the
 * failure mode on the message rather than throwing.
 */
async function mirrorToSlack(ctx: AgentContext, message: AgentMessage): Promise<void> {
  const text = [
    `${SLACK_ICON[message.type]} *${message.from}* → *${message.to}* · \`${message.type}\``,
    `*${message.subject}*`,
    message.body,
    refsLine(message),
  ]
    .filter(Boolean)
    .join('\n');

  const outcome = await ctx.tool({
    provider: 'slack',
    tool: 'postMessage',
    input: { channel: ctx.config.slackChannel, type: message.type, subject: message.subject },
    retries: 1,
    summarize: (m) => `ts=${(m as { ts: string }).ts}`,
    fn: () =>
      ctx.providers.slack.postMessage({
        channel: ctx.config.slackChannel,
        text,
        username: message.from,
        idempotencyKey: message.id,
      }),
  });

  if (outcome.ok && outcome.value) {
    message.slack = { channel: ctx.config.slackChannel, ts: outcome.value.ts, mode: ctx.providers.slack.mode, permalink: outcome.value.permalink };
  } else {
    message.slack = { channel: ctx.config.slackChannel, ts: '', mode: 'FAILED' };
  }
}

function refsLine(message: AgentMessage): string {
  const parts: string[] = [];
  if (message.refs?.evidence?.length) parts.push(`evidence: ${message.refs.evidence.join(', ')}`);
  if (message.refs?.hypothesis?.length) parts.push(`hypothesis: ${message.refs.hypothesis.join(', ')}`);
  if (message.refs?.action?.length) parts.push(`action: ${message.refs.action.join(', ')}`);
  return parts.length ? `_${parts.join(' · ')}_` : '';
}

export { IdempotencyLedger };
