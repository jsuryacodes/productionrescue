import type { z } from 'zod';
import { log } from './logger';

/**
 * Optional model-backed reasoning.
 *
 * Production Rescue does not require an LLM to function: the reasoning kernel makes every
 * decision from incident state. When a key is configured the same decisions are made by a
 * model instead, through this one interface, and the choice is recorded on every decision
 * (`source: 'reasoning-kernel' | 'llm'`) so nobody has to guess which one ran.
 *
 * Failures here are never fatal — a model error falls back to the kernel.
 */

const logger = log.scope('llm');

export interface LlmClient {
  readonly model: string;
  readonly provider: 'anthropic' | 'gateway';
  /** Returns null on any failure, including schema-invalid output. */
  decide<T>(input: { system: string; prompt: string; schema: z.ZodType<T>; maxTokens?: number; temperature?: number }): Promise<T | null>;
}

class AnthropicClient implements LlmClient {
  readonly provider = 'anthropic' as const;
  constructor(
    private readonly apiKey: string,
    readonly model: string,
  ) {}

  async decide<T>(input: { system: string; prompt: string; schema: z.ZodType<T>; maxTokens?: number; temperature?: number }): Promise<T | null> {
    try {
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': this.apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({
          model: this.model,
          max_tokens: input.maxTokens ?? 1600,
          temperature: input.temperature ?? 0,
          system: `${input.system}\n\nRespond with a single JSON object and nothing else.`,
          messages: [{ role: 'user', content: input.prompt }],
        }),
        signal: AbortSignal.timeout(Number(process.env.RESCUE_LLM_TIMEOUT_MS ?? 30_000)),
      });
      if (!res.ok) {
        logger.warn(`anthropic ${res.status}; falling back to the reasoning kernel`);
        return null;
      }
      const body = (await res.json()) as { content?: { type: string; text?: string }[] };
      const text = body.content?.find((c) => c.type === 'text')?.text ?? '';
      return parseJson(text, input.schema);
    } catch (err) {
      logger.warn(`anthropic call failed: ${(err as Error).message}`);
      return null;
    }
  }
}

class GatewayClient implements LlmClient {
  readonly provider = 'gateway' as const;
  constructor(
    private readonly apiKey: string,
    readonly model: string,
    private readonly baseUrl: string,
  ) {}

  async decide<T>(input: { system: string; prompt: string; schema: z.ZodType<T>; maxTokens?: number; temperature?: number }): Promise<T | null> {
    try {
      const res = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: this.model,
          max_tokens: input.maxTokens ?? 1600,
          temperature: input.temperature ?? 0,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: `${input.system}\n\nRespond with a single JSON object and nothing else.` },
            { role: 'user', content: input.prompt },
          ],
        }),
        signal: AbortSignal.timeout(Number(process.env.RESCUE_LLM_TIMEOUT_MS ?? 30_000)),
      });
      if (!res.ok) {
        logger.warn(`gateway ${res.status}; falling back to the reasoning kernel`);
        return null;
      }
      const body = (await res.json()) as { choices?: { message?: { content?: string } }[] };
      return parseJson(body.choices?.[0]?.message?.content ?? '', input.schema);
    } catch (err) {
      logger.warn(`gateway call failed: ${(err as Error).message}`);
      return null;
    }
  }
}

function parseJson<T>(text: string, schema: z.ZodType<T>): T | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const parsed = schema.safeParse(JSON.parse(text.slice(start, end + 1)));
    if (!parsed.success) {
      logger.warn(`model output failed schema validation: ${parsed.error.issues[0]?.message}`);
      return null;
    }
    return parsed.data;
  } catch {
    return null;
  }
}

/** Returns undefined when no model credentials are configured — the normal zero-cost path. */
export function buildLlmClient(): LlmClient | undefined {
  if (process.env.RESCUE_DISABLE_LLM === '1') return undefined;
  if (process.env.ANTHROPIC_API_KEY) {
    return new AnthropicClient(process.env.ANTHROPIC_API_KEY, process.env.RESCUE_LLM_MODEL ?? 'claude-sonnet-5');
  }
  if (process.env.AI_GATEWAY_API_KEY) {
    return new GatewayClient(
      process.env.AI_GATEWAY_API_KEY,
      process.env.RESCUE_LLM_MODEL ?? 'anthropic/claude-sonnet-5',
      process.env.AI_GATEWAY_URL ?? 'https://ai-gateway.vercel.sh/v1',
    );
  }
  return undefined;
}
