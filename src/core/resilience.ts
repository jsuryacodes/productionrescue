import { id, now } from './ids';
import type { AgentId, ErrorClass, ExecutionMode, ProviderName, StructuredError, ToolExecution } from './types';

/**
 * Every provider call goes through `runTool`. It produces a `ToolExecution` record
 * whether it succeeded or failed, so the audit trail shows retries, timeouts and
 * error classes rather than only happy-path results.
 */

export class ProviderError extends Error {
  constructor(
    readonly errorClass: ErrorClass,
    message: string,
    readonly provider?: ProviderName,
    readonly detail?: string,
  ) {
    super(message);
    this.name = 'ProviderError';
  }

  get retryable(): boolean {
    return RETRYABLE.has(this.errorClass);
  }

  toStructured(): StructuredError {
    return { class: this.errorClass, message: this.message, provider: this.provider, retryable: this.retryable, detail: this.detail };
  }
}

const RETRYABLE = new Set<ErrorClass>(['TIMEOUT', 'RATE_LIMIT', 'UNAVAILABLE', 'MALFORMED_RESPONSE']);

export function toStructuredError(err: unknown, provider?: ProviderName): StructuredError {
  if (err instanceof ProviderError) return err.toStructured();
  const message = err instanceof Error ? err.message : String(err);
  // Map common transport failures onto our error classes so agents can react uniformly.
  const cls: ErrorClass = /timed? out|ETIMEDOUT|AbortError/i.test(message)
    ? 'TIMEOUT'
    : /rate limit|429|too many requests/i.test(message)
      ? 'RATE_LIMIT'
      : /401|unauthor|invalid token|bad credentials/i.test(message)
        ? 'AUTH'
        : /403|forbidden|permission/i.test(message)
          ? 'PERMISSION'
          : /404|not found/i.test(message)
            ? 'NOT_FOUND'
            : /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|503|502/i.test(message)
              ? 'UNAVAILABLE'
              : /json|unexpected token|malformed|schema/i.test(message)
                ? 'MALFORMED_RESPONSE'
                : 'UNKNOWN';
  return { class: cls, message, provider, retryable: RETRYABLE.has(cls) };
}

export interface RunToolOptions<T> {
  agent: AgentId;
  provider: ProviderName;
  tool: string;
  input: unknown;
  mode: ExecutionMode;
  fn: () => Promise<T>;
  timeoutMs?: number;
  retries?: number;
  /** Summarise the output for the audit trail without dumping large payloads. */
  summarize?: (out: T) => string;
  onExecution: (exec: ToolExecution) => void;
}

export interface ToolOutcome<T> {
  ok: boolean;
  value?: T;
  error?: StructuredError;
  execution: ToolExecution;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function runTool<T>(opts: RunToolOptions<T>): Promise<ToolOutcome<T>> {
  const timeoutMs = opts.timeoutMs ?? Number(process.env.RESCUE_TOOL_TIMEOUT_MS ?? 15_000);
  const maxAttempts = (opts.retries ?? 2) + 1;
  const exec: ToolExecution = {
    id: id('t'),
    agent: opts.agent,
    provider: opts.provider,
    tool: opts.tool,
    input: opts.input,
    startedAt: now(),
    mode: opts.mode,
    ok: false,
    attempts: 0,
    attemptLog: [],
  };

  let lastError: StructuredError | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const t0 = Date.now();
    exec.attempts = attempt;
    try {
      const value = await withTimeout(opts.fn(), timeoutMs, opts.provider, opts.tool);
      const ms = Date.now() - t0;
      exec.attemptLog.push({ attempt, ok: true, ms });
      exec.ok = true;
      exec.finishedAt = now();
      exec.durationMs = Date.now() - new Date(exec.startedAt).getTime();
      exec.output = value;
      exec.outputSummary = opts.summarize ? safeSummary(() => opts.summarize!(value)) : undefined;
      opts.onExecution(exec);
      return { ok: true, value, execution: exec };
    } catch (err) {
      const ms = Date.now() - t0;
      const structured = toStructuredError(err, opts.provider);
      lastError = structured;
      exec.attemptLog.push({ attempt, ok: false, ms, error: structured });
      if (!structured.retryable || attempt === maxAttempts) break;
      // Exponential backoff; kept short so demos stay responsive.
      await sleep(Math.min(200 * 2 ** (attempt - 1), 1500));
    }
  }

  exec.ok = false;
  exec.finishedAt = now();
  exec.durationMs = Date.now() - new Date(exec.startedAt).getTime();
  exec.error = lastError;
  exec.mode = 'FAILED';
  opts.onExecution(exec);
  return { ok: false, error: lastError, execution: exec };
}

async function withTimeout<T>(p: Promise<T>, ms: number, provider: ProviderName, tool: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ProviderError('TIMEOUT', `${provider}.${tool} timed out after ${ms}ms`, provider)), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer!);
  }
}

function safeSummary(fn: () => string): string {
  try {
    return fn();
  } catch {
    return '(unsummarizable output)';
  }
}

/**
 * Deduplicates side-effecting calls by key within a run. Providers use this so a retried
 * orchestration step cannot create two branches or two PRs for the same remediation.
 */
export class IdempotencyLedger {
  private readonly entries = new Map<string, unknown>();

  has(key: string): boolean {
    return this.entries.has(key);
  }

  get<T>(key: string): T | undefined {
    return this.entries.get(key) as T | undefined;
  }

  async once<T>(key: string, fn: () => Promise<T>): Promise<{ value: T; deduped: boolean }> {
    if (this.entries.has(key)) return { value: this.entries.get(key) as T, deduped: true };
    const value = await fn();
    this.entries.set(key, value);
    return { value, deduped: false };
  }

  clear(): void {
    this.entries.clear();
  }
}
