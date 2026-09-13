import { createHash, randomUUID } from 'node:crypto';

/**
 * Deterministic-friendly id generation. When RESCUE_DETERMINISTIC=1 ids are derived from a
 * per-process counter so that two runs of the same scenario produce comparable transcripts
 * (used by tests and by the reproducible demo).
 */
const counters = new Map<string, number>();
const deterministic = () => process.env.RESCUE_DETERMINISTIC === '1';

export function id(prefix: string): string {
  if (deterministic()) {
    const n = (counters.get(prefix) ?? 0) + 1;
    counters.set(prefix, n);
    return `${prefix}_${String(n).padStart(4, '0')}`;
  }
  return `${prefix}_${randomUUID().slice(0, 8)}`;
}

export function resetIds(): void {
  counters.clear();
}

/** Stable hash used for idempotency keys and incident fingerprints. */
export function fingerprint(...parts: unknown[]): string {
  return createHash('sha256').update(parts.map((p) => JSON.stringify(p ?? null)).join('|')).digest('hex').slice(0, 16);
}

let clockOffset = 0;
let frozenNow: number | null = null;

/** Tests freeze the clock so audit ordering is reproducible. */
export function freezeClock(iso: string): void {
  frozenNow = new Date(iso).getTime();
}
export function unfreezeClock(): void {
  frozenNow = null;
  clockOffset = 0;
}
export function now(): string {
  if (frozenNow !== null) {
    clockOffset += 1000;
    return new Date(frozenNow + clockOffset).toISOString();
  }
  return new Date().toISOString();
}
