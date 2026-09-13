import { now } from '@/core/ids';
import type { Agent, AgentContext } from '@/core/context';
import type { AgentResult } from '@/core/types';

/**
 * Linear Coordinator — the system of record.
 *
 * Keeps the tracking issue honest: it reflects what the incident record actually contains,
 * including what is still unproven. The issue never moves to "Done" on the strength of a
 * pull request existing.
 */
export const linearCoordinator: Agent = {
  id: 'linear-coordinator',
  role: 'Work tracking',
  description: 'Creates and maintains the incident work item, mirroring root cause, remediation, verification and outstanding risk.',
  capabilities: ['create the incident tracking issue', 'record root cause and remediation references', 'move the issue to a state that matches the evidence', 'comment with the audit summary'],

  async run(ctx: AgentContext): Promise<AgentResult> {
    const existing = ctx.store.state.externalRefs.find((r) => r.provider === 'linear' && r.kind === 'issue');
    return existing ? updateIssue(ctx, existing.id) : createIssue(ctx);
  },
};

async function createIssue(ctx: AgentContext): Promise<AgentResult> {
  const s = ctx.store.state;
  const outcome = await ctx.tool({
    provider: 'linear',
    tool: 'createIssue',
    input: { title: s.title },
    retries: 1,
    summarize: (i) => (i as { identifier: string }).identifier,
    fn: () =>
      ctx.providers.linear.createIssue({
        title: `[${s.severity}] ${s.title}`,
        description: initialDescription(ctx),
        priority: s.severity === 'SEV1' ? 1 : s.severity === 'SEV2' ? 2 : 3,
        labels: ['incident', 'production-rescue'],
        // Keyed on the incident, so a retried step reuses the issue instead of creating a second one.
        idempotencyKey: `incident:${s.id}`,
      }),
  });

  if (!outcome.ok || !outcome.value) {
    ctx.observe({
      kind: 'FACT',
      claim: `The incident could not be recorded in Linear: ${outcome.error?.class} — ${outcome.error?.message}. There is no work item tracking this incident.`,
      source: 'linear',
      sourceType: 'integration_failure',
      provider: 'linear',
      tool: 'createIssue',
      confidence: 1,
      mode: 'FAILED',
    });
    await ctx.say({
      type: 'STATUS',
      to: 'incident-commander',
      subject: 'Linear is unavailable — no work item exists',
      body: `Linear returned ${outcome.error?.class}. The investigation continues, but there is no tracking issue and the final report must say so.`,
    });
    return { summary: `Linear unavailable (${outcome.error?.class}); recorded the gap.`, ok: false, error: outcome.error };
  }

  const issue = outcome.value;
  ctx.store.addExternalRef({ provider: 'linear', kind: 'issue', id: issue.id, url: issue.url, title: issue.identifier, mode: ctx.providers.linear.mode, at: now() });
  ctx.observe({
    kind: 'ACTION',
    claim: `Incident tracked as Linear ${issue.identifier} (${issue.url}), state ${issue.state}.`,
    source: 'linear',
    sourceType: 'work_item',
    provider: 'linear',
    tool: 'createIssue',
    ref: issue.url,
    confidence: 1,
    mode: ctx.providers.linear.mode,
  });

  await ctx.say({
    type: 'STATUS',
    to: 'ALL',
    subject: `Tracking as ${issue.identifier}`,
    body: `${issue.url} — priority ${issue.priority}, state ${issue.state}. I will update it as the root cause and verification land.`,
  });

  return { summary: `Created ${issue.identifier}.`, ok: true };
}

async function updateIssue(ctx: AgentContext, issueId: string): Promise<AgentResult> {
  const s = ctx.store.state;
  const verification = s.verification;

  // The state reflects what was demonstrated, not what was attempted.
  const state =
    verification.status === 'PASSED' && s.remediation.pr
      ? 'In Review'
      : verification.status === 'FAILED'
        ? 'Todo'
        : verification.status === 'PASSED'
          ? 'In Progress'
          : 'In Progress';

  const updateOutcome = await ctx.tool({
    provider: 'linear',
    tool: 'updateIssue',
    input: { id: issueId, state },
    retries: 1,
    fn: () => ctx.providers.linear.updateIssue({ id: issueId, state, description: fullDescription(ctx) }),
  });

  const commentOutcome = await ctx.tool({
    provider: 'linear',
    tool: 'addComment',
    input: { issueId },
    retries: 1,
    fn: () => ctx.providers.linear.addComment({ issueId, body: auditComment(ctx) }),
  });

  if (!updateOutcome.ok && !commentOutcome.ok) {
    ctx.observe({
      kind: 'FACT',
      claim: `The Linear work item could not be updated: ${updateOutcome.error?.class}. The system of record is stale.`,
      source: 'linear',
      sourceType: 'integration_failure',
      provider: 'linear',
      tool: 'updateIssue',
      confidence: 1,
      mode: 'FAILED',
    });
    return { summary: `Linear update failed (${updateOutcome.error?.class}).`, ok: false, error: updateOutcome.error };
  }

  ctx.store.addExternalRef({
    provider: 'linear',
    kind: 'issue-updated',
    id: issueId,
    url: updateOutcome.value?.url,
    title: `state → ${state}`,
    mode: ctx.providers.linear.mode,
    at: now(),
  });
  ctx.observe({
    kind: 'ACTION',
    claim: `Linear work item moved to "${state}" with the root cause, remediation references and outstanding risk recorded.`,
    source: 'linear',
    sourceType: 'work_item',
    provider: 'linear',
    tool: 'updateIssue',
    ref: issueId,
    confidence: 1,
    mode: ctx.providers.linear.mode,
  });

  await ctx.say({
    type: 'STATUS',
    to: 'comms-agent',
    subject: `Work item updated to "${state}"`,
    body: `Root cause, remediation and verification status are recorded. ${verification.status === 'PASSED' && !s.remediation.pr?.mode.includes('REAL') ? 'Note for the report: the PR was recorded locally, not opened on github.com.' : ''}`,
  });

  return { summary: `Linear updated to "${state}".`, ok: true };
}

function initialDescription(ctx: AgentContext): string {
  const s = ctx.store.state;
  return [
    `**Incident ${s.id}** — opened from ${s.signal.source} \`${s.signal.externalId}\``,
    '',
    s.signal.detail,
    '',
    `- Severity: ${s.severity}`,
    `- Affected: ${s.affectedSystems.join(', ') || 'under investigation'}`,
    `- Integrations: ${s.integrations.map((i) => `${i.provider}=${i.mode}`).join(', ')}`,
    '',
    '_Opened by Production Rescue. Investigation in progress._',
  ].join('\n');
}

function fullDescription(ctx: AgentContext): string {
  const s = ctx.store.state;
  const confirmed = s.hypotheses.find((h) => h.status === 'CONFIRMED');
  const refuted = s.hypotheses.filter((h) => h.status === 'REFUTED');
  return [
    `**Incident ${s.id}** — ${s.severity} — ${s.title}`,
    '',
    '## Root cause',
    confirmed ? `${confirmed.statement} (confidence ${confirmed.confidence.toFixed(2)})` : 'Not established.',
    '',
    refuted.length ? `## Ruled out\n${refuted.map((h) => `- ${h.statement}`).join('\n')}` : '',
    '',
    '## Remediation',
    s.remediation.summary ?? 'None applied.',
    s.remediation.pr ? `PR ${s.remediation.pr.url} (${s.remediation.pr.mode}${s.remediation.pr.draft ? ', draft' : ''})` : '',
    '',
    '## Verification',
    `${s.verification.status}${s.verification.independent ? ' — performed independently' : ' — NOT independent'}`,
    ...s.verification.checks.map((c) => `- ${c.passed === null ? '∅' : c.passed ? '✓' : '✗'} ${c.name}: ${c.detail}`),
    '',
    '## Authorization',
    ...s.actions.flatMap((a) => a.guardianDecisions.map((d) => `- ${d.verdict} on ${a.actionClass}: ${d.reasons[0] ?? ''}`)),
  ]
    .filter((l) => l !== undefined)
    .join('\n');
}

function auditComment(ctx: AgentContext): string {
  const s = ctx.store.state;
  return [
    `Production Rescue audit summary for ${s.id}:`,
    `- ${s.audit.length} audit events, ${s.toolExecutions.length} tool executions (${s.toolExecutions.filter((t) => !t.ok).length} failed)`,
    `- ${s.evidence.length} evidence records (${s.evidence.filter((e) => e.kind === 'FACT').length} facts)`,
    `- ${s.hypotheses.length} hypotheses, ${s.hypotheses.filter((h) => h.status === 'REFUTED').length} refuted`,
    `- ${s.actions.flatMap((a) => a.guardianDecisions).length} Guardian decisions (${s.actions.flatMap((a) => a.guardianDecisions).filter((d) => d.verdict !== 'APPROVE').length} withheld authorization)`,
    `- ${s.messages.length} inter-agent messages`,
  ].join('\n');
}
