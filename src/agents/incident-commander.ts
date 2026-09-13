import type { Agent, AgentContext } from '@/core/context';
import type { AgentResult, Severity } from '@/core/types';

/**
 * Incident Commander — owns the lifecycle.
 *
 * Sets scope and severity from the signal, opens the collaboration channel, delegates the
 * first investigations, and decides when the incident may close. It closes on the evidence
 * the record actually contains: if production improvement was never demonstrated, the
 * outcome is MITIGATED, not RESOLVED.
 */
export const incidentCommander: Agent = {
  id: 'incident-commander',
  role: 'Incident lifecycle',
  description: 'Owns triage, severity, delegation, conflict resolution and closure.',
  capabilities: ['triage an incoming signal', 'set severity and scope', 'open the incident channel', 'delegate investigations', 'close the incident with an accurate outcome'],

  async run(ctx: AgentContext): Promise<AgentResult> {
    if (ctx.inputs.duplicate) return closeAsDuplicate(ctx);
    if (ctx.inputs.close) return closeIncident(ctx);
    return triage(ctx);
  },
};

async function triage(ctx: AgentContext): Promise<AgentResult> {
  const s = ctx.store.state;

  // Establish the collaboration channel first: everything after this is visible to humans
  // in the same place the agents are talking.
  const channelOutcome = await ctx.tool({
    provider: 'slack',
    tool: 'ensureChannel',
    input: { name: ctx.config.slackChannel },
    retries: 1,
    summarize: (c) => `${(c as { name: string }).name} (${(c as { created: boolean }).created ? 'created' : 'existing'})`,
    fn: () => ctx.providers.slack.ensureChannel(ctx.config.slackChannel),
  });
  if (channelOutcome.ok && channelOutcome.value) {
    ctx.store.addExternalRef({
      provider: 'slack',
      kind: 'channel',
      id: channelOutcome.value.id,
      title: `#${channelOutcome.value.name}`,
      mode: ctx.providers.slack.mode,
      at: new Date().toISOString(),
    });
  }

  const severity = deriveSeverity(ctx);
  ctx.store.setSeverity(severity.level, ctx.agent, severity.why);
  ctx.store.setPhase('INVESTIGATION', ctx.agent, 'triage complete, investigations delegated');

  ctx.observe({
    kind: 'FACT',
    claim: `Incident opened from ${s.signal.source} signal ${s.signal.externalId}: ${s.signal.title}. ${s.signal.detail}`,
    source: s.signal.source,
    sourceType: 'incident_signal',
    ref: s.signal.externalId,
    confidence: 1,
    mode: 'REAL',
    observedAt: s.signal.receivedAt,
  });

  ctx.observe({
    kind: 'INFERENCE',
    claim: `Severity assessed as ${severity.level}: ${severity.why}`,
    source: 'agent',
    sourceType: 'triage',
    confidence: 0.8,
    mode: 'REAL',
  });

  await ctx.say({
    type: 'STATUS',
    to: 'ALL',
    subject: `${s.id} opened — ${severity.level} — ${s.title}`,
    body: [
      `Signal: ${s.signal.source} ${s.signal.externalId}. ${s.signal.detail}`,
      `Severity ${severity.level}: ${severity.why}`,
      `Integrations for this run: ${s.integrations.map((i) => `${i.provider}=${i.mode}`).join(', ')}.`,
      'Ground rules for this incident: claims must be labelled FACT or INFERENCE; no consequential action executes without Guardian authorization; the fix is verified by an agent other than the one that wrote it.',
    ].join('\n'),
  });

  await ctx.say({
    type: 'REQUEST',
    to: 'sentry-investigator',
    subject: `Establish what production is actually reporting for ${s.signal.externalId}`,
    body: 'I need the events, the stack trace, the frequency profile over time, and whether anything else started failing in the same window. Facts only — I will take inferences separately and labelled.',
  });

  return { summary: `Triaged as ${severity.level}; investigation delegated.`, ok: true };
}

/** Severity from the signal's own numbers rather than a fixed default. */
function deriveSeverity(ctx: AgentContext): { level: Severity; why: string } {
  const detail = ctx.store.state.signal.detail;
  const users = Number(/(\d[\d,]*)\s+users?/.exec(detail)?.[1]?.replace(/,/g, '') ?? 0);
  const events = Number(/(\d[\d,]*)\s+events?/.exec(detail)?.[1]?.replace(/,/g, '') ?? 0);
  const revenuePath = /checkout|payment|billing|order|cart/i.test(`${ctx.store.state.title} ${detail}`);

  if (users >= 500 && revenuePath) return { level: 'SEV1', why: `${users} users affected on a revenue-critical path` };
  if (users >= 100 || (events >= 1000 && revenuePath)) return { level: 'SEV2', why: `${users} users / ${events} events on ${revenuePath ? 'a revenue-critical' : 'a non-critical'} path` };
  if (events >= 100) return { level: 'SEV3', why: `${events} events, limited user impact` };
  return { level: 'SEV4', why: 'low volume, no confirmed user impact' };
}

async function closeAsDuplicate(ctx: AgentContext): Promise<AgentResult> {
  const s = ctx.store.state;
  const dup = s.evidence.find((e) => e.sourceType === 'already_resolved');

  ctx.store.close({
    outcome: 'RESOLVED',
    summary: `Closed as a duplicate: ${dup?.claim ?? 'the underlying issue was already resolved upstream'} No investigation or remediation effort was spent beyond confirming this.`,
    verifiedIndependently: false,
    at: new Date().toISOString(),
  });

  await ctx.say({
    type: 'STATUS',
    to: 'ALL',
    subject: `${s.id} closed as a duplicate`,
    body: `${dup?.claim ?? 'The issue is already resolved upstream.'} Stopping here: re-investigating a closed defect costs review time and risks a second, conflicting fix. If the error volume climbs again, this will re-open on a fresh signal.`,
    refs: { evidence: dup ? [dup.id] : [] },
  });

  return { summary: 'Closed as a duplicate of already-resolved work.', ok: true };
}

async function closeIncident(ctx: AgentContext): Promise<AgentResult> {
  const s = ctx.store.state;
  const confirmed = s.hypotheses.find((h) => h.status === 'CONFIRMED');
  const verification = s.verification;
  const productionCheck = verification.checks.find((c) => c.category === 'PRODUCTION_SIGNAL');
  const deployed = productionCheck?.passed === true;

  // The outcome is derived from what was actually demonstrated. A verified fix on an
  // unmerged branch is a mitigation, not a resolution, and saying otherwise would be a lie
  // that a human would only discover during the next incident.
  const outcome: NonNullable<typeof s.resolution>['outcome'] =
    verification.status === 'PASSED' && deployed
      ? 'RESOLVED'
      : verification.status === 'PASSED'
        ? 'MITIGATED'
        : verification.status === 'FAILED' || s.status === 'ESCALATED'
          ? 'ESCALATED'
          : 'UNRESOLVED';

  const outstanding: string[] = [];
  if (!deployed && s.remediation.status !== 'NOT_STARTED') {
    outstanding.push('the fix is on an unmerged branch and has not been deployed, so production has not been confirmed to recover');
  }
  if (s.remediation.status === 'NOT_STARTED' && confirmed) {
    outstanding.push('no remediation was applied — the root cause is identified but the fix still needs a human');
  }
  if (s.remediation.pr && s.remediation.pr.mode !== 'REAL') outstanding.push('the pull request was recorded locally rather than opened on github.com');
  if (!verification.independent) outstanding.push('verification was not performed by a different agent than the one that applied the change');
  if (s.actions.some((a) => a.status === 'FAILED')) outstanding.push(`${s.actions.filter((a) => a.status === 'FAILED').length} action(s) failed during the response`);

  ctx.store.close({
    outcome,
    rootCause: confirmed?.statement,
    rootCauseHypothesisId: confirmed?.id,
    verifiedIndependently: verification.independent && verification.status === 'PASSED',
    summary: [
      `${outcome}.`,
      confirmed ? `Root cause: ${confirmed.statement}` : 'No root cause was established.',
      verification.conclusion ?? '',
      outstanding.length ? `Outstanding: ${outstanding.join('; ')}.` : 'Nothing outstanding.',
    ]
      .filter(Boolean)
      .join(' '),
    at: new Date().toISOString(),
  });

  await ctx.say({
    type: 'STATUS',
    to: 'ALL',
    subject: `${s.id} closed — ${outcome}`,
    body: [
      confirmed ? `Root cause: ${confirmed.statement}` : 'No root cause established.',
      `Remediation: ${s.remediation.summary ?? 'none applied'}`,
      `Verification: ${verification.status}${verification.independent ? ' (independent)' : ' (NOT independent)'}.`,
      outstanding.length ? `Outstanding: ${outstanding.join('; ')}.` : '',
      `Audit: ${s.audit.length} recorded events, ${s.toolExecutions.length} tool executions, ${s.actions.flatMap((a) => a.guardianDecisions).length} Guardian decisions.`,
    ]
      .filter(Boolean)
      .join('\n'),
  });

  return { summary: `Incident closed as ${outcome}.`, ok: true };
}
