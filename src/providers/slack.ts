import { ProviderError } from '@/core/resilience';
import type { ExecutionMode, IntegrationStatus } from '@/core/types';
import { faults } from './fault';
import type { SlackMessage, SlackProvider } from './types';

/**
 * Slack — the agent collaboration layer.
 *
 * Agents post their findings, challenges, handoffs and Guardian decisions into an incident
 * channel and reply in-thread. This is not a UI decoration: the channel transcript is the
 * record of inter-agent communication, and the UI renders it from the same messages.
 */

export class SlackMockProvider implements SlackProvider {
  readonly name = 'slack' as const;
  readonly implementation = 'mock' as const;
  readonly mode: ExecutionMode = 'SIMULATED';
  private readonly channels = new Map<string, { id: string; name: string }>();
  private readonly messages = new Map<string, SlackMessage[]>();
  private readonly sent = new Map<string, SlackMessage>();
  private ts = 1_757_750_000;

  status(): IntegrationStatus {
    return {
      provider: 'slack',
      mode: 'SIMULATED',
      implementation: 'mock',
      detail:
        'In-memory Slack workspace. The full agent collaboration transcript is produced and readable, but no message is delivered to a real Slack workspace. Set SLACK_BOT_TOKEN for live Slack.',
      configuredVia: ['SLACK_BOT_TOKEN', 'SLACK_INCIDENT_CHANNEL'],
    };
  }

  async ensureChannel(name: string): Promise<{ id: string; name: string; created: boolean }> {
    faults.maybeThrow('slack', 'ensureChannel');
    const existing = this.channels.get(name);
    if (existing) return { ...existing, created: false };
    const channel = { id: `C${(this.channels.size + 1).toString().padStart(8, '0')}`, name };
    this.channels.set(name, channel);
    this.messages.set(name, []);
    return { ...channel, created: true };
  }

  async postMessage(input: { channel: string; text: string; blocks?: unknown[]; threadTs?: string; username?: string; idempotencyKey?: string }): Promise<SlackMessage> {
    faults.maybeThrow('slack', 'postMessage');
    if (input.idempotencyKey && this.sent.has(input.idempotencyKey)) return this.sent.get(input.idempotencyKey)!;
    await this.ensureChannel(input.channel);
    const message: SlackMessage = {
      channel: input.channel,
      ts: `${this.ts++}.000100`,
      text: input.text,
      threadTs: input.threadTs,
      author: input.username ?? 'production-rescue',
    };
    this.messages.get(input.channel)!.push(message);
    if (input.idempotencyKey) this.sent.set(input.idempotencyKey, message);
    return message;
  }

  async readChannel(channel: string, limit = 100): Promise<SlackMessage[]> {
    faults.maybeThrow('slack', 'readChannel');
    return (this.messages.get(channel) ?? []).slice(-limit);
  }
}

export class SlackApiProvider implements SlackProvider {
  readonly name = 'slack' as const;
  readonly implementation = 'real' as const;
  readonly mode: ExecutionMode = 'REAL';
  private readonly channelIds = new Map<string, string>();
  private readonly sent = new Map<string, SlackMessage>();

  private identity?: { user_id: string; bot_id?: string; team_id?: string };

  constructor(private readonly token: string, private readonly configuredChannel?: string) {}

  status(): IntegrationStatus {
    return {
      provider: 'slack',
      mode: 'REAL',
      implementation: 'real',
      detail: 'Live Slack Web API. Agent collaboration messages are delivered to the configured incident channel.',
      configuredVia: ['SLACK_BOT_TOKEN', 'SLACK_INCIDENT_CHANNEL'],
    };
  }

  private async call<T>(method: string, body: Record<string, unknown>): Promise<T> {
    const res = await fetch(`https://slack.com/api/${method}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status === 429) throw new ProviderError('RATE_LIMIT', `Slack rate limited ${method}`, 'slack');
    if (!res.ok) throw new ProviderError('UNAVAILABLE', `Slack ${res.status} for ${method}`, 'slack');
    const data = (await res.json().catch(() => {
      throw new ProviderError('MALFORMED_RESPONSE', `Slack returned unparseable JSON for ${method}`, 'slack');
    })) as { ok: boolean; error?: string } & T;
    if (!data.ok) {
      const err = data.error ?? 'unknown_error';
      const cls =
        err === 'invalid_auth' || err === 'not_authed'
          ? 'AUTH'
          : err === 'missing_scope' || err === 'restricted_action'
            ? 'PERMISSION'
            : err === 'channel_not_found'
              ? 'NOT_FOUND'
              : err === 'ratelimited'
                ? 'RATE_LIMIT'
                : 'UNKNOWN';
      throw new ProviderError(cls, `Slack ${method}: ${err}`, 'slack');
    }
    return data;
  }

  async ensureChannel(name: string): Promise<{ id: string; name: string; created: boolean }> {
    faults.maybeThrow('slack', 'ensureChannel');
    const cached = this.channelIds.get(name);
    if (cached) return { id: cached, name, created: false };
    // An explicitly configured channel is used as-is rather than creating anything.
    const configured = this.configuredChannel ?? (/^[CG][A-Z0-9]+$/.test(name) ? name : process.env.SLACK_INCIDENT_CHANNEL);
    if (configured) {
      this.channelIds.set(name, configured);
      return { id: configured, name, created: false };
    }
    const list = await this.call<{ channels: { id: string; name: string }[] }>('conversations.list', { limit: 1000, exclude_archived: true });
    const found = list.channels.find((c) => c.name === name);
    if (found) {
      this.channelIds.set(name, found.id);
      return { id: found.id, name, created: false };
    }
    const created = await this.call<{ channel: { id: string; name: string } }>('conversations.create', { name, is_private: false });
    this.channelIds.set(name, created.channel.id);
    return { id: created.channel.id, name, created: true };
  }

  async postMessage(input: { channel: string; text: string; blocks?: unknown[]; threadTs?: string; username?: string; idempotencyKey?: string }): Promise<SlackMessage> {
    faults.maybeThrow('slack', 'postMessage');
    if (input.idempotencyKey && this.sent.has(input.idempotencyKey)) return this.sent.get(input.idempotencyKey)!;
    const { id } = await this.ensureChannel(input.channel);
    const res = await this.call<{ ts: string; channel: string }>('chat.postMessage', {
      channel: id,
      text: input.text,
      blocks: input.blocks,
      thread_ts: input.threadTs,
      username: input.username,
      unfurl_links: false,
    });
    const message: SlackMessage = { channel: res.channel, ts: res.ts, text: input.text, threadTs: input.threadTs, author: input.username ?? 'production-rescue' };
    if (input.idempotencyKey) this.sent.set(input.idempotencyKey, message);
    return message;
  }

  /** Authenticate the bot before operational delivery; a configured token alone is not health. */
  async authenticate(): Promise<{ user_id: string; bot_id?: string; team_id?: string }> {
    this.identity ??= await this.call<{ user_id: string; bot_id?: string; team_id?: string }>('auth.test', {});
    return this.identity;
  }

  /**
   * Read the exact acknowledged message from Slack, checking both timestamp and sender.
   * The live dispatcher consumes only this result, never arbitrary channel messages.
   */
  async readAcknowledged(channel: string, ts: string, expectedText: string): Promise<SlackMessage> {
    const identity = await this.authenticate();
    const { id } = await this.ensureChannel(channel);
    const result = await this.call<{ messages: { ts: string; text: string; user?: string; bot_id?: string }[] }>(
      'conversations.history', { channel: id, oldest: ts, latest: ts, inclusive: true, limit: 1 },
    );
    const message = result.messages.find((m) => m.ts === ts);
    if (!message || message.text !== expectedText ||
      !(message.user === identity.user_id || (identity.bot_id && message.bot_id === identity.bot_id))) {
      throw new ProviderError('PERMISSION', 'Slack operational message could not be verified against its receipt and bot identity', 'slack');
    }
    return { channel: id, ts, text: message.text, author: identity.user_id,
      permalink: `https://app.slack.com/archives/${id}/p${ts.replace('.', '')}` };
  }

  async readChannel(channel: string, limit = 100): Promise<SlackMessage[]> {
    faults.maybeThrow('slack', 'readChannel');
    const { id } = await this.ensureChannel(channel);
    const res = await this.call<{ messages: { ts: string; text: string; thread_ts?: string; username?: string }[] }>('conversations.history', {
      channel: id,
      limit,
    });
    return res.messages.map((m) => ({ channel, ts: m.ts, text: m.text, threadTs: m.thread_ts, author: m.username ?? 'production-rescue' })).reverse();
  }
}
