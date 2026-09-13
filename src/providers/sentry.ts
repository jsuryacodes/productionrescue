import { z } from 'zod';
import { ProviderError } from '@/core/resilience';
import type { ExecutionMode, IntegrationStatus } from '@/core/types';
import { faults } from './fault';
import type { SentryEvent, SentryEventCountPoint, SentryIssue, SentryProvider, SentryRelease } from './types';

/**
 * Sentry.
 *
 * `SentryApiProvider` talks to sentry.io when SENTRY_AUTH_TOKEN + SENTRY_ORG are set.
 * `SentryFixtureProvider` serves a deterministic incident. Both satisfy the same interface,
 * so the agents, the Guardian and the audit trail are identical in either mode.
 */

// Response validation: a provider that returns something unexpected must fail loudly as a
// MALFORMED_RESPONSE rather than silently feeding undefined into an agent's reasoning.
const IssueSchema = z.object({
  id: z.string(),
  shortId: z.string().optional(),
  title: z.string(),
  culprit: z.string().nullish(),
  level: z.string().optional(),
  status: z.string().optional(),
  count: z.union([z.string(), z.number()]).optional(),
  userCount: z.number().optional(),
  firstSeen: z.string().optional(),
  lastSeen: z.string().optional(),
  permalink: z.string().optional(),
  project: z.object({ slug: z.string() }).optional(),
});

// ─────────────────────────── fixtures ───────────────────────────

const DEPLOY_AT = '2026-09-11T14:32:00.000Z';

function frame(filename: string, fn: string, lineno: number, contextLine: string, inApp = true) {
  return { filename, function: fn, lineno, colno: 20, inApp, contextLine };
}

/**
 * The incident. Three things make it non-trivial:
 *   - the stack trace's innermost frame is in `money.js`, but the defect is in its caller;
 *   - the 2.4.0 release contains three commits, two of which look plausible;
 *   - a second, unrelated issue spiked in the same window.
 */
export const FIXTURE_ISSUES: Record<string, SentryIssue> = {
  'CHECKOUT-API-4F2': {
    id: 'CHECKOUT-API-4F2',
    shortId: 'CHECKOUT-API-4F2',
    title: "TypeError: Cannot read properties of undefined (reading 'format')",
    culprit: 'formatMoney(src/money.js)',
    level: 'error',
    status: 'unresolved',
    count: 1847,
    userCount: 612,
    firstSeen: '2026-09-11T14:36:12.000Z',
    lastSeen: '2026-09-13T08:05:44.000Z',
    project: 'checkout-api',
    permalink: 'https://sentry.io/organizations/acme/issues/CHECKOUT-API-4F2/',
    firstRelease: 'checkout-api@2.4.0',
    lastRelease: 'checkout-api@2.4.0',
    tags: { environment: 'production', 'checkout.step': 'pricing', handled: 'no' },
  },
  'CHECKOUT-API-5A1': {
    id: 'CHECKOUT-API-5A1',
    shortId: 'CHECKOUT-API-5A1',
    title: 'TimeoutError: tax-service request exceeded 2000ms',
    culprit: 'taxRateFor(src/tax.js)',
    level: 'warning',
    status: 'unresolved',
    count: 47,
    userCount: 41,
    firstSeen: '2026-09-11T15:02:00.000Z',
    lastSeen: '2026-09-13T07:11:00.000Z',
    project: 'checkout-api',
    permalink: 'https://sentry.io/organizations/acme/issues/CHECKOUT-API-5A1/',
    firstRelease: 'checkout-api@2.4.0',
    lastRelease: 'checkout-api@2.4.0',
    tags: { environment: 'production', 'checkout.step': 'tax', handled: 'yes' },
  },
};

export const FIXTURE_EVENTS: Record<string, SentryEvent[]> = {
  'CHECKOUT-API-4F2': [
    {
      id: '7d41f0a2c1b34e75a0f9e2d1b6c48a31',
      issueId: 'CHECKOUT-API-4F2',
      timestamp: '2026-09-13T08:05:44.000Z',
      message: "TypeError: Cannot read properties of undefined (reading 'format')",
      release: 'checkout-api@2.4.0',
      environment: 'production',
      user: { id: 'usr_88213' },
      stacktrace: [
        frame('src/server/checkout.js', 'handleCheckout', 118, 'const priced = applyDiscount(cart, coupon);'),
        frame('src/discount.js', 'applyDiscount', 26, 'display: formatMoney(totalMinor, cart.currencyCode),'),
        frame('src/money.js', 'formatMoney', 20, 'return formatter.format(amountMinor / 100);'),
      ],
      tags: { 'checkout.has_coupon': 'true', 'cart.currency': 'USD', release: 'checkout-api@2.4.0' },
      contexts: {
        cart: { id: 'cart_9f31', currency: 'USD', lineCount: 1, hasCoupon: true },
        // The captured local shows the argument that actually reached the formatter.
        vars: { amountMinor: 116910, currency: undefined },
      },
    },
    {
      id: '13c9ab77d2f04e6bb1a7c3e9f0d25c84',
      issueId: 'CHECKOUT-API-4F2',
      timestamp: '2026-09-12T22:41:09.000Z',
      message: "TypeError: Cannot read properties of undefined (reading 'format')",
      release: 'checkout-api@2.4.0',
      environment: 'production',
      user: { id: 'usr_41902' },
      stacktrace: [
        frame('src/server/checkout.js', 'handleCheckout', 118, 'const priced = applyDiscount(cart, coupon);'),
        frame('src/discount.js', 'applyDiscount', 26, 'display: formatMoney(totalMinor, cart.currencyCode),'),
        frame('src/money.js', 'formatMoney', 20, 'return formatter.format(amountMinor / 100);'),
      ],
      tags: { 'checkout.has_coupon': 'true', 'cart.currency': 'EUR', release: 'checkout-api@2.4.0' },
      contexts: {
        cart: { id: 'cart_2b70', currency: 'EUR', lineCount: 1, hasCoupon: true },
        vars: { amountMinor: 35000, currency: undefined },
      },
    },
    {
      id: 'a0417bb9e3c1420f8d6b5a2c7e09f114',
      issueId: 'CHECKOUT-API-4F2',
      timestamp: '2026-09-11T14:36:12.000Z',
      message: "TypeError: Cannot read properties of undefined (reading 'format')",
      release: 'checkout-api@2.4.0',
      environment: 'production',
      user: { id: 'usr_10553' },
      stacktrace: [
        frame('src/server/checkout.js', 'handleCheckout', 118, 'const priced = applyDiscount(cart, coupon);'),
        frame('src/discount.js', 'applyDiscount', 26, 'display: formatMoney(totalMinor, cart.currencyCode),'),
        frame('src/money.js', 'formatMoney', 20, 'return formatter.format(amountMinor / 100);'),
      ],
      tags: { 'checkout.has_coupon': 'true', 'cart.currency': 'GBP', release: 'checkout-api@2.4.0' },
      contexts: { cart: { id: 'cart_01aa', currency: 'GBP', lineCount: 3, hasCoupon: true }, vars: { amountMinor: 8990, currency: undefined } },
    },
  ],
  'CHECKOUT-API-5A1': [
    {
      id: 'ff2a91c4b8e7401d9c3a6f5b2e8d0173',
      issueId: 'CHECKOUT-API-5A1',
      timestamp: '2026-09-13T07:11:00.000Z',
      message: 'TimeoutError: tax-service request exceeded 2000ms',
      release: 'checkout-api@2.4.0',
      environment: 'production',
      stacktrace: [
        frame('src/server/checkout.js', 'handleCheckout', 131, 'const tax = await taxMinor(total, country);'),
        frame('src/tax.js', 'taxRateFor', 9, 'if (cache.has(countryCode)) return cache.get(countryCode);'),
      ],
      tags: { 'checkout.step': 'tax', release: 'checkout-api@2.4.0' },
    },
  ],
};

/** Flat before the 2.4.0 deploy, then a step change. Correlates the spike with a release. */
export const FIXTURE_TIMESERIES: SentryEventCountPoint[] = [
  { bucketStart: '2026-09-11T09:00:00.000Z', count: 0, release: 'checkout-api@2.3.9' },
  { bucketStart: '2026-09-11T10:00:00.000Z', count: 0, release: 'checkout-api@2.3.9' },
  { bucketStart: '2026-09-11T11:00:00.000Z', count: 0, release: 'checkout-api@2.3.9' },
  { bucketStart: '2026-09-11T12:00:00.000Z', count: 0, release: 'checkout-api@2.3.9' },
  { bucketStart: '2026-09-11T13:00:00.000Z', count: 0, release: 'checkout-api@2.3.9' },
  { bucketStart: '2026-09-11T14:00:00.000Z', count: 23, release: 'checkout-api@2.4.0' },
  { bucketStart: '2026-09-11T15:00:00.000Z', count: 171, release: 'checkout-api@2.4.0' },
  { bucketStart: '2026-09-11T16:00:00.000Z', count: 188, release: 'checkout-api@2.4.0' },
  { bucketStart: '2026-09-12T09:00:00.000Z', count: 205, release: 'checkout-api@2.4.0' },
  { bucketStart: '2026-09-13T08:00:00.000Z', count: 164, release: 'checkout-api@2.4.0' },
];

export interface SentryFixtureOptions {
  /** Resolves a commit subject to a real sha in the materialised repository. */
  resolveCommit?: (subject: string) => string | undefined;
  /** Overrides for scenario variants (missing evidence, conflicting evidence, ...). */
  issues?: Record<string, SentryIssue>;
  events?: Record<string, SentryEvent[]>;
  timeseries?: SentryEventCountPoint[];
  /** Post-fix production signal. `null` means "no data in the window yet". */
  recentErrorRate?: { count: number; since: string } | null;
}

export class SentryFixtureProvider implements SentryProvider {
  readonly name = 'sentry' as const;
  readonly implementation = 'mock' as const;
  readonly mode: ExecutionMode = 'SIMULATED';

  constructor(private readonly opts: SentryFixtureOptions = {}) {}

  status(): IntegrationStatus {
    return {
      provider: 'sentry',
      mode: 'SIMULATED',
      implementation: 'mock',
      detail:
        'Deterministic Sentry fixture for issue CHECKOUT-API-4F2. Issues, events, stack traces, releases and time series are fixture data, not live production telemetry. Set SENTRY_AUTH_TOKEN and SENTRY_ORG to use sentry.io.',
      configuredVia: ['SENTRY_AUTH_TOKEN', 'SENTRY_ORG', 'SENTRY_PROJECT'],
    };
  }

  private issues(): Record<string, SentryIssue> {
    return this.opts.issues ?? FIXTURE_ISSUES;
  }

  async getIssue(issueId: string): Promise<SentryIssue> {
    faults.maybeThrow('sentry', 'getIssue');
    const issue = this.issues()[issueId];
    if (!issue) throw new ProviderError('NOT_FOUND', `Sentry issue ${issueId} not found`, 'sentry');
    return structuredClone(issue);
  }

  async listEvents(issueId: string, limit = 10): Promise<SentryEvent[]> {
    faults.maybeThrow('sentry', 'listEvents');
    const events = (this.opts.events ?? FIXTURE_EVENTS)[issueId];
    if (!events) throw new ProviderError('NOT_FOUND', `No events for Sentry issue ${issueId}`, 'sentry');
    return structuredClone(events.slice(0, limit));
  }

  async getLatestEvent(issueId: string): Promise<SentryEvent> {
    faults.maybeThrow('sentry', 'getLatestEvent');
    const events = await this.listEvents(issueId, 1);
    const latest = events[0];
    if (!latest) throw new ProviderError('NOT_FOUND', `Sentry issue ${issueId} has no events`, 'sentry');
    return latest;
  }

  async listReleases(project: string, limit = 5): Promise<SentryRelease[]> {
    faults.maybeThrow('sentry', 'listReleases');
    const { RELEASE_MAP } = await import('./fixtures/repo-history');
    const releases: SentryRelease[] = Object.entries(RELEASE_MAP).map(([version, subjects]) => ({
      version: `checkout-api@${version}`,
      dateCreated: version === '2.4.0' ? '2026-09-11T14:20:00.000Z' : '2026-08-14T03:50:00.000Z',
      dateReleased: version === '2.4.0' ? DEPLOY_AT : '2026-08-14T04:10:00.000Z',
      commits: subjects.map((s) => this.opts.resolveCommit?.(s) ?? s),
      newGroups: version === '2.4.0' ? 2 : 0,
      projects: [project],
    }));
    return releases.sort((a, b) => b.dateCreated.localeCompare(a.dateCreated)).slice(0, limit);
  }

  async getRelease(project: string, version: string): Promise<SentryRelease> {
    faults.maybeThrow('sentry', 'getRelease');
    const all = await this.listReleases(project, 20);
    const found = all.find((r) => r.version === version || r.version.endsWith(`@${version}`));
    if (!found) throw new ProviderError('NOT_FOUND', `Sentry release ${version} not found`, 'sentry');
    return found;
  }

  async getIssueTimeSeries(issueId: string): Promise<SentryEventCountPoint[]> {
    faults.maybeThrow('sentry', 'getIssueTimeSeries');
    if (!this.issues()[issueId]) throw new ProviderError('NOT_FOUND', `Sentry issue ${issueId} not found`, 'sentry');
    return structuredClone(this.opts.timeseries ?? FIXTURE_TIMESERIES);
  }

  async getRecentErrorRate(_issueId: string, _sinceIso: string): Promise<{ count: number; since: string } | null> {
    faults.maybeThrow('sentry', 'getRecentErrorRate');
    // Default: no post-fix window exists, because nothing has been deployed. Returning a
    // fabricated "0 errors since the fix" here would be the single most dishonest thing this
    // system could do, so the fixture refuses to.
    return this.opts.recentErrorRate ?? null;
  }

  async searchIssues(project: string, query: string): Promise<SentryIssue[]> {
    faults.maybeThrow('sentry', 'searchIssues');
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    return Object.values(this.issues()).filter((i) => {
      const hay = `${i.title} ${i.culprit} ${i.status} ${JSON.stringify(i.tags ?? {})}`.toLowerCase();
      return terms.every((t) => {
        const [k, v] = t.includes(':') ? t.split(':') : [null, t];
        if (k === 'is') return i.status === v;
        return hay.includes(v ?? '');
      });
    });
  }

  async updateIssueStatus(issueId: string, status: 'resolved' | 'ignored' | 'unresolved'): Promise<SentryIssue> {
    faults.maybeThrow('sentry', 'updateIssueStatus');
    const issue = await this.getIssue(issueId);
    // Fixture writes are local only; the returned object is explicitly not a live mutation.
    return { ...issue, status };
  }
}

// ─────────────────────────── real API ───────────────────────────

export class SentryApiProvider implements SentryProvider {
  readonly name = 'sentry' as const;
  readonly implementation = 'real' as const;
  readonly mode: ExecutionMode = 'REAL';

  constructor(
    private readonly token: string,
    private readonly org: string,
    private readonly baseUrl = process.env.SENTRY_URL ?? 'https://sentry.io',
  ) {}

  status(): IntegrationStatus {
    return {
      provider: 'sentry',
      mode: 'REAL',
      implementation: 'real',
      detail: `Live Sentry API at ${this.baseUrl} for organisation "${this.org}".`,
      configuredVia: ['SENTRY_AUTH_TOKEN', 'SENTRY_ORG', 'SENTRY_PROJECT', 'SENTRY_URL'],
    };
  }

  private async api<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${this.baseUrl}/api/0${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    });
    if (res.status === 401) throw new ProviderError('AUTH', 'Sentry rejected the auth token', 'sentry');
    if (res.status === 403) throw new ProviderError('PERMISSION', 'Sentry token lacks the required scope', 'sentry');
    if (res.status === 404) throw new ProviderError('NOT_FOUND', `Sentry resource not found: ${path}`, 'sentry');
    if (res.status === 429) throw new ProviderError('RATE_LIMIT', 'Sentry rate limit exceeded', 'sentry');
    if (!res.ok) throw new ProviderError('UNAVAILABLE', `Sentry ${res.status} for ${path}`, 'sentry');
    try {
      return (await res.json()) as T;
    } catch (err) {
      throw new ProviderError('MALFORMED_RESPONSE', `Sentry returned unparseable JSON for ${path}`, 'sentry', String(err));
    }
  }

  private normalizeIssue(raw: unknown): SentryIssue {
    const parsed = IssueSchema.safeParse(raw);
    if (!parsed.success) {
      throw new ProviderError('MALFORMED_RESPONSE', `Sentry issue failed schema validation: ${parsed.error.issues[0]?.message}`, 'sentry');
    }
    const d = parsed.data;
    return {
      id: d.id,
      shortId: d.shortId ?? d.id,
      title: d.title,
      culprit: d.culprit ?? '',
      level: (d.level as SentryIssue['level']) ?? 'error',
      status: (d.status as SentryIssue['status']) ?? 'unresolved',
      count: Number(d.count ?? 0),
      userCount: d.userCount ?? 0,
      firstSeen: d.firstSeen ?? '',
      lastSeen: d.lastSeen ?? '',
      project: d.project?.slug ?? process.env.SENTRY_PROJECT ?? '',
      permalink: d.permalink ?? '',
    };
  }

  async getIssue(issueId: string): Promise<SentryIssue> {
    return this.normalizeIssue(await this.api(`/issues/${issueId}/`));
  }

  async listEvents(issueId: string, limit = 10): Promise<SentryEvent[]> {
    const raw = await this.api<Record<string, unknown>[]>(`/issues/${issueId}/events/?limit=${limit}`);
    return raw.map((e) => toEvent(e, issueId));
  }

  async getLatestEvent(issueId: string): Promise<SentryEvent> {
    return toEvent(await this.api<Record<string, unknown>>(`/issues/${issueId}/events/latest/`), issueId);
  }

  async listReleases(project: string, limit = 5): Promise<SentryRelease[]> {
    const raw = await this.api<Record<string, unknown>[]>(`/organizations/${this.org}/releases/?per_page=${limit}`);
    return raw.map((r) => ({
      version: String(r.version ?? ''),
      dateCreated: String(r.dateCreated ?? ''),
      dateReleased: r.dateReleased ? String(r.dateReleased) : undefined,
      commits: [],
      newGroups: Number(r.newGroups ?? 0),
      projects: [project],
    }));
  }

  async getRelease(project: string, version: string): Promise<SentryRelease> {
    const r = await this.api<Record<string, unknown>>(`/organizations/${this.org}/releases/${encodeURIComponent(version)}/`);
    const commits = await this.api<Record<string, unknown>[]>(
      `/organizations/${this.org}/releases/${encodeURIComponent(version)}/commits/`,
    ).catch(() => []);
    return {
      version: String(r.version ?? version),
      dateCreated: String(r.dateCreated ?? ''),
      dateReleased: r.dateReleased ? String(r.dateReleased) : undefined,
      commits: commits.map((c) => String(c.id ?? '')),
      newGroups: Number(r.newGroups ?? 0),
      projects: [project],
    };
  }

  async getIssueTimeSeries(issueId: string): Promise<SentryEventCountPoint[]> {
    const raw = await this.api<{ stats?: { '24h'?: [number, number][] } }>(`/issues/${issueId}/?statsPeriod=24h`);
    return (raw.stats?.['24h'] ?? []).map(([ts, count]) => ({ bucketStart: new Date(ts * 1000).toISOString(), count }));
  }

  async getRecentErrorRate(issueId: string, sinceIso: string): Promise<{ count: number; since: string } | null> {
    const series = await this.getIssueTimeSeries(issueId);
    const after = series.filter((p) => p.bucketStart >= sinceIso);
    if (after.length === 0) return null;
    return { count: after.reduce((s, p) => s + p.count, 0), since: sinceIso };
  }

  async searchIssues(project: string, query: string): Promise<SentryIssue[]> {
    const raw = await this.api<unknown[]>(`/projects/${this.org}/${project}/issues/?query=${encodeURIComponent(query)}`);
    return raw.map((r) => this.normalizeIssue(r));
  }

  async updateIssueStatus(issueId: string, status: 'resolved' | 'ignored' | 'unresolved'): Promise<SentryIssue> {
    return this.normalizeIssue(await this.api(`/issues/${issueId}/`, { method: 'PUT', body: JSON.stringify({ status }) }));
  }
}

function toEvent(raw: Record<string, unknown>, issueId: string): SentryEvent {
  const entries = (raw.entries ?? []) as { type: string; data?: unknown }[];
  const exception = entries.find((e) => e.type === 'exception')?.data as
    | { values?: { stacktrace?: { frames?: Record<string, unknown>[] } }[] }
    | undefined;
  const frames = exception?.values?.[0]?.stacktrace?.frames ?? [];
  return {
    id: String(raw.id ?? raw.eventID ?? ''),
    issueId,
    timestamp: String(raw.dateCreated ?? raw.dateReceived ?? ''),
    message: String(raw.title ?? raw.message ?? ''),
    release: String((raw.release as { version?: string })?.version ?? ''),
    environment: String(raw.environment ?? ''),
    stacktrace: frames.map((f) => ({
      filename: String(f.filename ?? f.module ?? ''),
      function: String(f.function ?? ''),
      lineno: Number(f.lineNo ?? f.lineno ?? 0),
      inApp: Boolean(f.inApp),
      contextLine: f.context ? String((f.context as [number, string][])?.find(() => true)?.[1] ?? '') : undefined,
    })),
    tags: Object.fromEntries(((raw.tags ?? []) as { key: string; value: string }[]).map((t) => [t.key, t.value])),
  };
}
