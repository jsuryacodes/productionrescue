type Level = 'debug' | 'info' | 'warn' | 'error';

const LEVELS: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const threshold = LEVELS[(process.env.RESCUE_LOG_LEVEL as Level) ?? 'info'] ?? 20;

/** Values that must never reach logs, even if a provider echoes them back. */
const SECRET_KEYS = /(token|secret|password|authorization|api[-_]?key|bearer|cookie|credential)/i;

export function redact<T>(value: T): T {
  if (value == null) return value;
  if (typeof value === 'string') {
    // Redact anything that looks like a credential regardless of the key it arrived under.
    return value
      .replace(/gh[pousr]_[A-Za-z0-9]{16,}/g, 'gh*_[REDACTED]')
      .replace(/xox[bpasr]-[A-Za-z0-9-]{10,}/g, 'xox*-[REDACTED]')
      .replace(/lin_api_[A-Za-z0-9]{16,}/g, 'lin_api_[REDACTED]')
      .replace(/sk-[A-Za-z0-9-_]{20,}/g, 'sk-[REDACTED]')
      .replace(/Bearer\s+[A-Za-z0-9._-]{12,}/gi, 'Bearer [REDACTED]') as unknown as T;
  }
  if (Array.isArray(value)) return value.map(redact) as unknown as T;
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SECRET_KEYS.test(k) ? '[REDACTED]' : redact(v);
    }
    return out as T;
  }
  return value;
}

function emit(level: Level, scope: string, msg: string, data?: unknown) {
  if (LEVELS[level] < threshold) return;
  const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${scope}] ${msg}`;
  if (data === undefined) console[level === 'debug' ? 'log' : level](line);
  else console[level === 'debug' ? 'log' : level](line, JSON.stringify(redact(data)));
}

export const log = {
  scope: (scope: string) => ({
    debug: (m: string, d?: unknown) => emit('debug', scope, m, d),
    info: (m: string, d?: unknown) => emit('info', scope, m, d),
    warn: (m: string, d?: unknown) => emit('warn', scope, m, d),
    error: (m: string, d?: unknown) => emit('error', scope, m, d),
  }),
};
