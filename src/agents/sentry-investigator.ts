import type { Agent, AgentContext } from '@/core/context';
import type { AgentResult, Evidence } from '@/core/types';
import type { SentryEvent } from '@/providers/types';

/** Requests about whether production has changed since a point in time. */
const PRODUCTION_SIGNAL = /post-fix|error rate (?:has|since)|production signal|since the (?:fix|remediation|deploy)|has production (?:improved|recovered)/i;

/** Requests about whether this incident duplicates something already handled. */
const DUPLICATE_CHECK = /duplicate|already (?:resolved|handled|fixed|shipped)/i;

/**
 * Sentry Investigator — owns production evidence.
 *
 * Produces FACTs about what production actually reported (events, frames, releases,
 * frequency) and clearly separates them from INFERENCEs it draws. It does not decide the
 * root cause; it establishes what is observable.
 */
export const sentryInvestigator: Agent = {
  id: 'sentry-investigator',
  role: 'Production evidence',
  description: 'Investigates production error telemetry: events, stack traces, releases, frequency, affected users and post-fix signal.',
  capabilities: [
    'fetch a production issue and its events',
    'extract stack frames and captured locals',
    'correlate an error spike with a release',
    'measure frequency and affected users',
    'check whether an error rate has changed since a given time',
    'search production issues for related or duplicate reports',
  ],

  async run(ctx: AgentContext): Promise<AgentResult> {
    const directive = ctx.directive;
    const issueId = String(ctx.inputs.issueId ?? ctx.config.sentryIssueId);

    // Dynamic tool selection: the same agent does very different work depending on what was
    // asked of it. A post-fix signal check must not re-run the whole opening sweep.
    if (PRODUCTION_SIGNAL.test(directive)) return checkProductionSignal(ctx, issueId);
    if (DUPLICATE_CHECK.test(directive)) return searchRelated(ctx, issueId);
    return openingSweep(ctx, issueId);
  },
};

async function openingSweep(ctx: AgentContext, issueId: string): Promise<AgentResult> {
  const evidence: Evidence[] = [];

  const issueOutcome = await ctx.tool({
    provider: 'sentry',
    tool: 'getIssue',
    input: { issueId },
    summarize: (i) => `${(i as { shortId: string }).shortId}: ${(i as { title: string }).title}`,
    fn: () => ctx.providers.sentry.getIssue(issueId),
  });

  if (!issueOutcome.ok || !issueOutcome.value) {
    await ctx.say({
      type: 'STATUS',
      to: 'incident-commander',
      subject: `Cannot reach Sentry issue ${issueId}`,
      body: `Sentry lookup failed: ${issueOutcome.error?.class} — ${issueOutcome.error?.message}. Production evidence is unavailable for this incident; downstream conclusions must not assume production data.`,
    });
    ctx.observe({
      kind: 'FACT',
      claim: `Production telemetry is unavailable: Sentry ${issueOutcome.error?.class} when reading issue ${issueId}.`,
      source: 'sentry',
      sourceType: 'integration_failure',
      provider: 'sentry',
      tool: 'getIssue',
      ref: issueId,
      confidence: 1,
      mode: 'FAILED',
    });
    return { summary: `Sentry unavailable (${issueOutcome.error?.class}); recorded the gap rather than guessing.`, ok: false, error: issueOutcome.error };
  }

  const issue = issueOutcome.value;
  ctx.store.addAffectedSystem(issue.project);

  // A re-fired alert for an issue somebody already closed is a duplicate, and spending a
  // remediation budget on it is the expensive kind of mistake. Say so before doing anything else.
  if (issue.status === 'resolved' || issue.status === 'ignored') {
    const dup = ctx.observe({
      kind: 'FACT',
      claim: `Production issue ${issue.shortId} is already marked "${issue.status}" upstream (last seen ${issue.lastSeen}, ${issue.count} events). This alert is a duplicate of work that has already been handled.`,
      source: 'sentry',
      sourceType: 'already_resolved',
      provider: 'sentry',
      tool: 'getIssue',
      ref: issue.permalink || issue.id,
      confidence: 1,
      mode: ctx.providers.sentry.mode,
    });
    await ctx.say({
      type: 'FINDING',
      to: 'incident-commander',
      subject: `${issue.shortId} is already ${issue.status} — this looks like a duplicate alert`,
      body: `The issue this alert refers to was already marked ${issue.status} upstream. Recommend confirming and closing as a duplicate rather than opening a second investigation and a second fix for the same defect.`,
      refs: { evidence: [dup.id] },
    });
    return { summary: `${issue.shortId} is already ${issue.status} upstream; flagged as a duplicate before investigating further.`, ok: true };
  }

  evidence.push(
    ctx.observe({
      kind: 'FACT',
      claim: `Production issue ${issue.shortId}: "${issue.title}" in ${issue.culprit}. ${issue.count} events affecting ${issue.userCount} users, first seen ${issue.firstSeen}.`,
      source: 'sentry',
      sourceType: 'error_issue',
      provider: 'sentry',
      tool: 'getIssue',
      ref: issue.permalink || issue.id,
      raw: { id: issue.id, count: issue.count, userCount: issue.userCount, firstSeen: issue.firstSeen, lastSeen: issue.lastSeen, level: issue.level },
      confidence: 1,
      mode: ctx.providers.sentry.mode,
      observedAt: issue.lastSeen,
    }),
  );

  ctx.store.addExternalRef({
    provider: 'sentry',
    kind: 'issue',
    id: issue.shortId,
    url: issue.permalink,
    title: issue.title,
    mode: ctx.providers.sentry.mode,
    at: new Date().toISOString(),
  });

  // Events and stack frames.
  const eventsOutcome = await ctx.tool({
    provider: 'sentry',
    tool: 'listEvents',
    input: { issueId, limit: 5 },
    summarize: (e) => `${(e as SentryEvent[]).length} events`,
    fn: () => ctx.providers.sentry.listEvents(issueId, 5),
  });

  const events = eventsOutcome.value ?? [];
  if (events.length > 0) {
    const latest = events[0]!;
    const inApp = latest.stacktrace.filter((f) => f.inApp);
    const innermost = inApp.at(-1);
    const caller = inApp.at(-2);

    evidence.push(
      ctx.observe({
        kind: 'FACT',
        claim: `Stack trace (event ${latest.id.slice(0, 8)}, release ${latest.release}): ${inApp.map((f) => `${f.filename}:${f.lineno} ${f.function}()`).join(' → ')}`,
        source: 'sentry',
        sourceType: 'stack_trace',
        provider: 'sentry',
        tool: 'listEvents',
        ref: latest.id,
        raw: { frames: inApp, release: latest.release },
        confidence: 1,
        mode: ctx.providers.sentry.mode,
        observedAt: latest.timestamp,
      }),
    );

    if (innermost && caller) {
      // Stated as an inference on purpose: the throwing frame is a fact, "the defect is in
      // the caller" is a reading of it that later evidence may overturn.
      evidence.push(
        ctx.observe({
          kind: 'INFERENCE',
          claim: `The throw occurs inside ${innermost.filename}:${innermost.lineno} (${innermost.function}), but the argument that fails originates in the caller ${caller.filename}:${caller.lineno} (${caller.function}). The defect may be in either.`,
          source: 'sentry',
          sourceType: 'stack_trace_reading',
          provider: 'sentry',
          tool: 'listEvents',
          ref: latest.id,
          confidence: 0.6,
          mode: ctx.providers.sentry.mode,
        }),
      );
    }

    const capturedVars = (latest.contexts?.vars ?? null) as Record<string, unknown> | null;
    if (capturedVars) {
      const undefinedArgs = Object.entries(capturedVars).filter(([, v]) => v === undefined || v === null);
      if (undefinedArgs.length > 0) {
        evidence.push(
          ctx.observe({
            kind: 'FACT',
            claim: `Captured locals at the throwing frame show ${undefinedArgs.map(([k]) => `${k}=undefined`).join(', ')} — the argument reached the callee already missing.`,
            source: 'sentry',
            sourceType: 'event_context',
            provider: 'sentry',
            tool: 'listEvents',
            ref: latest.id,
            raw: capturedVars,
            confidence: 1,
            mode: ctx.providers.sentry.mode,
          }),
        );
      }
    }

    // Conditions shared by every sampled event narrow the reproduction far more than one event.
    const shared = sharedTags(events);
    if (Object.keys(shared).length > 0) {
      evidence.push(
        ctx.observe({
          kind: 'FACT',
          claim: `All ${events.length} sampled events share: ${Object.entries(shared).map(([k, v]) => `${k}=${v}`).join(', ')}.`,
          source: 'sentry',
          sourceType: 'event_tags',
          provider: 'sentry',
          tool: 'listEvents',
          ref: issue.shortId,
          raw: shared,
          confidence: 1,
          mode: ctx.providers.sentry.mode,
        }),
      );
    }
    const varyingCurrencies = [...new Set(events.map((e) => e.tags?.['cart.currency']).filter(Boolean))];
    if (varyingCurrencies.length > 1) {
      evidence.push(
        ctx.observe({
          kind: 'FACT',
          claim: `The failure is not currency-specific: affected carts span ${varyingCurrencies.join(', ')}.`,
          source: 'sentry',
          sourceType: 'event_tags',
          provider: 'sentry',
          tool: 'listEvents',
          ref: issue.shortId,
          confidence: 1,
          mode: ctx.providers.sentry.mode,
        }),
      );
    }
  }

  // Frequency over time — the release correlation.
  const seriesOutcome = await ctx.tool({
    provider: 'sentry',
    tool: 'getIssueTimeSeries',
    input: { issueId },
    summarize: (pts) => `${(pts as unknown[]).length} buckets`,
    fn: () => ctx.providers.sentry.getIssueTimeSeries(issueId),
  });

  let suspectRelease: string | undefined;
  if (seriesOutcome.ok && seriesOutcome.value?.length) {
    const series = seriesOutcome.value;
    const firstNonZero = series.find((p) => p.count > 0);
    const lastZero = [...series].reverse().find((p) => p.count === 0 && (!firstNonZero || p.bucketStart < firstNonZero.bucketStart));
    if (firstNonZero) {
      suspectRelease = firstNonZero.release;
      evidence.push(
        ctx.observe({
          kind: 'FACT',
          claim: `Error volume was zero through ${lastZero?.bucketStart ?? 'the start of the window'}${lastZero?.release ? ` (release ${lastZero.release})` : ''} and became non-zero at ${firstNonZero.bucketStart}${firstNonZero.release ? ` (release ${firstNonZero.release})` : ''}, peaking at ${Math.max(...series.map((p) => p.count))} events/hour.`,
          source: 'sentry',
          sourceType: 'time_series',
          provider: 'sentry',
          tool: 'getIssueTimeSeries',
          ref: issue.shortId,
          raw: series,
          confidence: 1,
          mode: ctx.providers.sentry.mode,
        }),
      );
    }
  }

  // A second issue that started in the same window is a genuine alternative explanation and
  // must be surfaced, not filtered out because it is inconvenient.
  const relatedOutcome = await ctx.tool({
    provider: 'sentry',
    tool: 'searchIssues',
    input: { project: ctx.config.sentryProject, query: 'is:unresolved' },
    retries: 1,
    summarize: (r) => `${(r as unknown[]).length} unresolved issues`,
    fn: () => ctx.providers.sentry.searchIssues(ctx.config.sentryProject, 'is:unresolved'),
  });
  const others = (relatedOutcome.value ?? []).filter((i) => i.id !== issue.id && i.firstSeen >= issue.firstSeen.slice(0, 10));
  for (const other of others) {
    evidence.push(
      ctx.observe({
        kind: 'FACT',
        claim: `A second issue started in the same window: ${other.shortId} "${other.title}" in ${other.culprit} (${other.count} events, first seen ${other.firstSeen}).`,
        source: 'sentry',
        sourceType: 'related_issue',
        provider: 'sentry',
        tool: 'searchIssues',
        ref: other.permalink || other.id,
        confidence: 1,
        mode: ctx.providers.sentry.mode,
      }),
    );
  }

  await ctx.say({
    type: 'FINDING',
    to: 'ALL',
    subject: `${issue.shortId}: ${issue.count} events, ${issue.userCount} users, error volume steps up at ${suspectRelease ?? 'an unidentified release'}`,
    body: [
      `Throwing frame: ${events[0]?.stacktrace.filter((f) => f.inApp).at(-1)?.filename ?? 'unknown'}.`,
      `Calling frame: ${events[0]?.stacktrace.filter((f) => f.inApp).at(-2)?.filename ?? 'unknown'}.`,
      others.length ? `Caution: ${others.length} other issue(s) began in the same window — ${others.map((o) => o.shortId).join(', ')}. Do not assume they share a cause.` : '',
      suspectRelease ? `Frequency correlates with ${suspectRelease}; correlation is not causation and the release contents still need to be checked.` : '',
    ]
      .filter(Boolean)
      .join(' '),
    refs: { evidence: evidence.map((e) => e.id) },
  });

  if (suspectRelease) {
    await ctx.say({
      type: 'REQUEST',
      to: 'github-investigator',
      subject: `Identify what shipped in ${suspectRelease}`,
      body: `The error rate steps from zero to non-zero exactly at ${suspectRelease}. I need the commits in that release and which of them touch the frames in the stack trace. Note that a release correlating with a spike does not mean the defect was introduced in it.`,
      refs: { evidence: evidence.map((e) => e.id) },
    });
  }

  return { summary: `Collected ${evidence.length} pieces of production evidence for ${issue.shortId}; spike correlates with ${suspectRelease ?? 'no identifiable release'}.`, ok: true };
}

async function checkProductionSignal(ctx: AgentContext, issueId: string): Promise<AgentResult> {
  const since = ctx.store.state.remediation.tests.at(-1)?.at ?? ctx.store.state.openedAt;
  const outcome = await ctx.tool({
    provider: 'sentry',
    tool: 'getRecentErrorRate',
    input: { issueId, since },
    fn: () => ctx.providers.sentry.getRecentErrorRate(issueId, since),
  });

  if (!outcome.ok) {
    ctx.observe({
      kind: 'FACT',
      claim: `Post-fix production signal could not be read: Sentry ${outcome.error?.class}.`,
      source: 'sentry',
      sourceType: 'production_signal',
      provider: 'sentry',
      tool: 'getRecentErrorRate',
      ref: issueId,
      confidence: 1,
      mode: 'FAILED',
    });
    return { summary: `Production signal unavailable (${outcome.error?.class}).`, ok: false, error: outcome.error };
  }

  if (outcome.value == null) {
    // The honest answer. A fix that has not been deployed cannot have improved production,
    // and claiming otherwise would be the most damaging thing this agent could do.
    ctx.observe({
      kind: 'FACT',
      claim: `No production data exists for ${issueId} after ${since}: the remediation has not been deployed, so production improvement cannot be confirmed or denied.`,
      source: 'sentry',
      sourceType: 'production_signal',
      provider: 'sentry',
      tool: 'getRecentErrorRate',
      ref: issueId,
      confidence: 1,
      mode: 'UNAVAILABLE',
    });
    await ctx.say({
      type: 'FINDING',
      to: 'verification-engineer',
      subject: 'Production signal is not yet available',
      body: `There is no post-remediation production data for ${issueId}. Verification must not treat "no new errors" as evidence of a fix, because nothing has been deployed. Treat the production check as INCONCLUSIVE.`,
    });
    return { summary: 'No post-fix production window exists; reported as unavailable rather than as improvement.', ok: true };
  }

  const { count, since: window } = outcome.value;
  ctx.observe({
    kind: 'FACT',
    claim: `${count} events recorded for ${issueId} since ${window}.`,
    source: 'sentry',
    sourceType: 'production_signal',
    provider: 'sentry',
    tool: 'getRecentErrorRate',
    ref: issueId,
    raw: outcome.value,
    confidence: 1,
    mode: ctx.providers.sentry.mode,
  });
  return { summary: `Production signal since ${window}: ${count} events.`, ok: true };
}

async function searchRelated(ctx: AgentContext, issueId: string): Promise<AgentResult> {
  const outcome = await ctx.tool({
    provider: 'sentry',
    tool: 'searchIssues',
    input: { project: ctx.config.sentryProject, query: 'is:resolved' },
    fn: () => ctx.providers.sentry.searchIssues(ctx.config.sentryProject, 'is:resolved'),
  });
  const resolved = (outcome.value ?? []).filter((i) => i.id === issueId);
  if (resolved.length > 0) {
    ctx.observe({
      kind: 'FACT',
      claim: `Issue ${issueId} is already marked resolved in production telemetry (status=${resolved[0]!.status}, last seen ${resolved[0]!.lastSeen}).`,
      source: 'sentry',
      sourceType: 'error_issue',
      provider: 'sentry',
      tool: 'searchIssues',
      ref: issueId,
      confidence: 1,
      mode: ctx.providers.sentry.mode,
    });
    await ctx.say({
      type: 'FINDING',
      to: 'incident-commander',
      subject: `${issueId} is already resolved upstream`,
      body: 'This incident may be a duplicate of work that has already shipped. Recommend confirming before spending remediation effort.',
    });
    return { summary: `${issueId} is already resolved upstream.`, ok: true };
  }
  ctx.observe({
    kind: 'FACT',
    claim: `No resolved duplicate exists for ${issueId}; the incident is live.`,
    source: 'sentry',
    sourceType: 'error_issue',
    provider: 'sentry',
    tool: 'searchIssues',
    ref: issueId,
    confidence: 0.9,
    mode: ctx.providers.sentry.mode,
  });
  return { summary: 'No resolved duplicate found.', ok: true };
}

function sharedTags(events: SentryEvent[]): Record<string, string> {
  if (events.length === 0) return {};
  const first = events[0]!.tags ?? {};
  const shared: Record<string, string> = {};
  for (const [k, v] of Object.entries(first)) {
    if (k === 'release' || k.startsWith('cart.')) continue;
    if (events.every((e) => e.tags?.[k] === v)) shared[k] = v;
  }
  return shared;
}
