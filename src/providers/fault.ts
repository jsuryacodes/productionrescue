import { ProviderError } from '@/core/resilience';
import type { ErrorClass, ProviderName } from '@/core/types';

/**
 * Deterministic fault injection.
 *
 * Real integrations fail in ways that are hard to reproduce on demand, so every provider
 * runs its calls through `faults.maybeThrow`. Tests (and the gauntlet) turn specific
 * failures on by name; in normal operation nothing is configured and this is a no-op.
 *
 * Configured as: RESCUE_FAULTS="sentry.getIssue=TIMEOUT,github.createPullRequest=PERMISSION:1"
 * The optional trailing `:n` fails only the first n calls, which is how retry and recovery
 * behaviour is exercised.
 */

interface Fault {
  errorClass: ErrorClass;
  remaining: number;
  message?: string;
}

class FaultInjector {
  private faults = new Map<string, Fault>();
  private parsed = false;

  private ensureParsed(): void {
    if (this.parsed) return;
    this.parsed = true;
    const spec = process.env.RESCUE_FAULTS;
    if (spec) this.configure(spec);
  }

  /** `provider.tool=CLASS[:count]` entries, comma separated. */
  configure(spec: string): void {
    this.parsed = true;
    for (const entry of spec.split(',').map((s) => s.trim()).filter(Boolean)) {
      const [key, value] = entry.split('=');
      if (!key || !value) continue;
      const [cls, count] = value.split(':');
      this.faults.set(key, {
        errorClass: (cls ?? 'UNKNOWN') as ErrorClass,
        remaining: count ? Number(count) : Number.POSITIVE_INFINITY,
      });
    }
  }

  set(key: string, errorClass: ErrorClass, count = Number.POSITIVE_INFINITY, message?: string): void {
    this.parsed = true;
    this.faults.set(key, { errorClass, remaining: count, message });
  }

  clear(): void {
    this.faults.clear();
    this.parsed = true;
  }

  reset(): void {
    this.faults.clear();
    this.parsed = false;
  }

  /** Throws a ProviderError if a fault is configured for `provider.tool`. */
  maybeThrow(provider: ProviderName, tool: string): void {
    this.ensureParsed();
    if (this.faults.size === 0) return;
    for (const key of [`${provider}.${tool}`, `${provider}.*`]) {
      const fault = this.faults.get(key);
      if (!fault || fault.remaining <= 0) continue;
      fault.remaining -= 1;
      throw new ProviderError(
        fault.errorClass,
        fault.message ?? defaultMessage(fault.errorClass, provider, tool),
        provider,
        `injected fault for ${key}`,
      );
    }
  }
}

function defaultMessage(cls: ErrorClass, provider: ProviderName, tool: string): string {
  switch (cls) {
    case 'AUTH':
      return `${provider}: 401 Unauthorized calling ${tool} (invalid or expired token)`;
    case 'PERMISSION':
      return `${provider}: 403 Forbidden calling ${tool} (token lacks required scope)`;
    case 'TIMEOUT':
      return `${provider}.${tool} timed out`;
    case 'RATE_LIMIT':
      return `${provider}: 429 Too Many Requests calling ${tool}`;
    case 'MALFORMED_RESPONSE':
      return `${provider}.${tool} returned malformed JSON that failed schema validation`;
    case 'UNAVAILABLE':
      return `${provider}: 503 Service Unavailable calling ${tool}`;
    case 'NOT_FOUND':
      return `${provider}: 404 Not Found calling ${tool}`;
    case 'CONFLICT':
      return `${provider}: 409 Conflict calling ${tool}`;
    default:
      return `${provider}.${tool} failed`;
  }
}

export const faults = new FaultInjector();
