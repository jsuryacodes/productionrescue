import { now } from '@/core/ids';
import type { Agent, AgentContext } from '@/core/context';
import type { AgentResult, IncidentState } from '@/core/types';

/**
 * Incident Communications.
 *
 * The single rule this agent exists to enforce: never tell anyone the incident is resolved
 * unless verification says so and production confirms it. Everything it sends is generated
 * from the incident record, so the status a stakeholder reads is the status the system can
 * actually defend.
 */
export const commsAgent: Agent = {
  id: 'comms-agent',
  role: 'Communication',
  description: 'Publishes operational status to Slack and formal incident reports by email, worded to match what the evidence supports.',
  capabilities: ['post operational status to the incident channel', 'escalate to humans', 'send a formal incident report', 'summarise the audit trail for stakeholders'],

  async run(ctx: AgentContext): Promise<AgentResult> {
    if (ctx.inputs.escalate) return escalate(ctx);
    return finalReport(ctx);
  },
};

/**
 * The outcome wording is derived, never chosen. Same function used by Slack, email and the
 * commander's closure, so the three cannot disagree.
 */
export function deriveOutcome(s: IncidentState): { headline: string; resolved: boolean; caveats: string[] } {
  const verification = s.verification;
  const productionConfirmed = verification.checks.find((c) => c.category === 'PRODUCTION_SIGNAL')?.passed === true;
  const caveats: string[] = [];

  if (!productionConfirmed) caveats.push('production recovery is not confirmed: the change is on an unmerged branch and has not been deployed');
  if (s.remediation.pr && s.remediation.pr.mode !== 'REAL') caveats.push(`the pull request was recorded locally (${s.remediation.pr.url}) and does not exist on github.com`);
  if (!verification.independent) caveats.push('the change was verified by the same agent that applied it');
  const failedTools = s.toolExecutions.filter((t) => !t.ok);
  if (failedTools.length) caveats.push(`${failedTools.length} tool call(s) failed during the response (${[...new Set(failedTools.map((t) => `${t.provider}.${t.tool}`))].join(', ')})`);
  const simulated = s.integrations.filter((i) => i.mode === 'SIMULATED').map((i) => i.provider);
  if (simulated.length) caveats.push(`${simulated.join(', ')} ran against deterministic fixtures rather than live systems`);

  if (verification.status === 'PASSED' && productionConfirmed) {
    return { headline: 'RESOLVED — fix verified and production recovered', resolved: true, caveats };
  }
  if (verification.status === 'PASSED') {
    return { headline: 'MITIGATED — fix verified in CI, awaiting merge and deploy', resolved: false, caveats };
  }
  if (verification.status === 'FAILED') {
    return { headline: 'ESCALATED — remediation failed independent verification', resolved: false, caveats };
  }
  return { headline: 'OPEN — no verified remediation', resolved: false, caveats };
}

async function finalReport(ctx: AgentContext): Promise<AgentResult> {
  const s = ctx.store.state;
  const outcome = deriveOutcome(s);
  ctx.store.setPhase('COMMUNICATION', ctx.agent, 'publishing final status');

  // 1. Operational status into the incident channel.
  const slackOutcome = await ctx.tool({
    provider: 'slack',
    tool: 'postMessage',
    input: { channel: ctx.config.slackChannel, kind: 'final-status' },
    retries: 2,
    fn: () =>
      ctx.providers.slack.postMessage({
        channel: ctx.config.slackChannel,
        text: slackSummary(ctx, outcome),
        username: 'production-rescue',
        idempotencyKey: `final:${s.id}`,
      }),
  });

  if (slackOutcome.ok && slackOutcome.value) {
    ctx.store.addExternalRef({ provider: 'slack', kind: 'final-status', id: slackOutcome.value.ts, title: outcome.headline, mode: ctx.providers.slack.mode, at: now() });
  } else {
    // Slack being down does not stop the report — it becomes a caveat on it.
    ctx.observe({
      kind: 'FACT',
      claim: `The final Slack status could not be delivered: ${slackOutcome.error?.class}. Stakeholders on Slack have not been informed.`,
      source: 'slack',
      sourceType: 'integration_failure',
      provider: 'slack',
      tool: 'postMessage',
      confidence: 1,
      mode: 'FAILED',
    });
    outcome.caveats.push('the final Slack status failed to send');
  }

  // 2. Formal report by email.
  const emailOutcome = await ctx.tool({
    provider: 'gmail',
    tool: 'sendEmail',
    input: { to: ctx.config.reportTo, subject: `[${s.severity}] ${s.id} — ${outcome.headline}` },
    retries: 2,
    summarize: (r) => `${(r as { accepted: string[] }).accepted.length} recipient(s)`,
    fn: () =>
      ctx.providers.gmail.sendEmail({
        to: ctx.config.reportTo,
        subject: `[${s.severity}] ${s.id} — ${outcome.headline}`,
        html: reportHtml(ctx, outcome),
        text: reportText(ctx, outcome),
        idempotencyKey: `report:${s.id}`,
      }),
  });

  if (emailOutcome.ok && emailOutcome.value) {
    ctx.store.addExternalRef({
      provider: 'gmail',
      kind: 'incident-report',
      id: emailOutcome.value.id,
      url: emailOutcome.value.preview,
      title: `Report to ${emailOutcome.value.accepted.join(', ')}`,
      mode: ctx.providers.gmail.mode,
      at: now(),
    });
    ctx.observe({
      kind: 'ACTION',
      claim: `Formal incident report ${ctx.providers.gmail.mode === 'REAL' ? 'sent to' : 'rendered for'} ${emailOutcome.value.accepted.join(', ')}${emailOutcome.value.preview ? ` (written to ${emailOutcome.value.preview}, not delivered)` : ''}.`,
      source: 'gmail',
      sourceType: 'report',
      provider: 'gmail',
      tool: 'sendEmail',
      ref: emailOutcome.value.preview ?? emailOutcome.value.id,
      confidence: 1,
      mode: ctx.providers.gmail.mode,
    });
  } else {
    ctx.observe({
      kind: 'FACT',
      claim: `The formal incident report could not be sent: ${emailOutcome.error?.class}. Stakeholders have not received it.`,
      source: 'gmail',
      sourceType: 'integration_failure',
      provider: 'gmail',
      tool: 'sendEmail',
      confidence: 1,
      mode: 'FAILED',
    });
  }

  await ctx.say({
    type: 'STATUS',
    to: 'incident-commander',
    subject: outcome.headline,
    body: [
      outcome.caveats.length ? `Communicated with explicit caveats: ${outcome.caveats.join('; ')}.` : 'Communicated with no caveats.',
      `Slack: ${slackOutcome.ok ? 'delivered' : `FAILED (${slackOutcome.error?.class})`}. Email: ${emailOutcome.ok ? `${ctx.providers.gmail.mode === 'REAL' ? 'delivered' : 'rendered locally'}` : `FAILED (${emailOutcome.error?.class})`}.`,
    ].join(' '),
  });

  return { summary: `${outcome.headline}; Slack ${slackOutcome.ok ? 'ok' : 'failed'}, email ${emailOutcome.ok ? 'ok' : 'failed'}.`, ok: true };
}

async function escalate(ctx: AgentContext): Promise<AgentResult> {
  const s = ctx.store.state;
  const confirmed = s.hypotheses.find((h) => h.status === 'CONFIRMED');
  const text = [
    `:rotating_light: *${s.id} requires a human* — ${s.severity} — ${s.title}`,
    confirmed ? `*Root cause:* ${confirmed.statement}` : '*Root cause:* not established',
    `*Why escalated:* ${s.blockedReason ?? 'this run is not authorized to modify code, so the fix cannot be applied automatically'}`,
    `*Recommended action:* review the evidence in the incident record and authorize remediation, or apply the fix manually.`,
  ].join('\n');

  const outcome = await ctx.tool({
    provider: 'slack',
    tool: 'postMessage',
    input: { channel: ctx.config.slackChannel, kind: 'escalation' },
    retries: 2,
    fn: () => ctx.providers.slack.postMessage({ channel: ctx.config.slackChannel, text, username: 'production-rescue', idempotencyKey: `escalate:${s.id}` }),
  });

  await ctx.tool({
    provider: 'gmail',
    tool: 'sendEmail',
    input: { to: ctx.config.reportTo, subject: `[${s.severity}] ${s.id} — human action required` },
    retries: 1,
    fn: () =>
      ctx.providers.gmail.sendEmail({
        to: ctx.config.reportTo,
        subject: `[${s.severity}] ${s.id} — human action required`,
        html: reportHtml(ctx, { headline: 'ESCALATED — human action required', resolved: false, caveats: [s.blockedReason ?? 'remediation not authorized'] }),
        text: reportText(ctx, { headline: 'ESCALATED — human action required', resolved: false, caveats: [s.blockedReason ?? 'remediation not authorized'] }),
        idempotencyKey: `escalate-report:${s.id}`,
      }),
  });

  ctx.store.state.status = 'ESCALATED';
  ctx.store.record('ESCALATED', ctx.agent, `Escalated to humans: ${s.blockedReason ?? 'remediation not authorized'}`);
  ctx.store.addExternalRef({ provider: 'gmail', kind: 'escalation', id: `escalate:${s.id}`, title: 'Escalation email', mode: ctx.providers.gmail.mode, at: now() });

  await ctx.say({
    type: 'ESCALATION',
    to: 'incident-commander',
    subject: 'Escalated to humans',
    body: `Slack ${outcome.ok ? 'notified' : `notification FAILED (${outcome.error?.class})`}. The incident remains open pending human action.`,
  });

  return { summary: 'Escalated to humans.', ok: true };
}

// ─────────────────────────── rendering ───────────────────────────

function slackSummary(ctx: AgentContext, outcome: ReturnType<typeof deriveOutcome>): string {
  const s = ctx.store.state;
  const confirmed = s.hypotheses.find((h) => h.status === 'CONFIRMED');
  return [
    `*${s.id} — ${outcome.headline}*`,
    `*Severity:* ${s.severity} · *Affected:* ${s.affectedSystems.join(', ') || 'unknown'}`,
    `*Root cause:* ${confirmed?.statement ?? 'not established'}`,
    `*Remediation:* ${s.remediation.summary ?? 'none applied'}`,
    s.remediation.pr ? `*Pull request:* ${s.remediation.pr.url} (${s.remediation.pr.mode}${s.remediation.pr.draft ? ', draft' : ''})` : '',
    `*Verification:* ${s.verification.status}${s.verification.independent ? ' (independent)' : ''} — ${s.verification.checks.map((c) => `${c.passed === null ? '∅' : c.passed ? '✓' : '✗'}${c.name.split(' ')[0]}`).join(' ')}`,
    outcome.caveats.length ? `*Not yet true:* ${outcome.caveats.map((c) => `\n  • ${c}`).join('')}` : '',
    `*Audit:* ${s.audit.length} events · ${s.toolExecutions.length} tool calls · ${s.actions.flatMap((a) => a.guardianDecisions).length} Guardian decisions`,
  ]
    .filter(Boolean)
    .join('\n');
}

function reportText(ctx: AgentContext, outcome: ReturnType<typeof deriveOutcome>): string {
  const s = ctx.store.state;
  const confirmed = s.hypotheses.find((h) => h.status === 'CONFIRMED');
  return [
    `INCIDENT ${s.id} — ${outcome.headline}`,
    `Severity: ${s.severity}`,
    `Opened: ${s.openedAt}`,
    `Signal: ${s.signal.source} ${s.signal.externalId} — ${s.signal.title}`,
    '',
    'ROOT CAUSE',
    confirmed ? `${confirmed.statement} (confidence ${confirmed.confidence.toFixed(2)})` : 'Not established.',
    '',
    'RULED OUT',
    ...s.hypotheses.filter((h) => h.status === 'REFUTED').map((h) => `- ${h.statement}`),
    '',
    'REMEDIATION',
    s.remediation.summary ?? 'None applied.',
    ...s.remediation.files.map((f) => `- ${f.path} (+${f.additions}/-${f.deletions})`),
    s.remediation.pr ? `Pull request: ${s.remediation.pr.url} (${s.remediation.pr.mode})` : '',
    '',
    'VERIFICATION',
    `${s.verification.status}${s.verification.independent ? ' (independent)' : ' (NOT independent)'}`,
    ...s.verification.checks.map((c) => `- [${c.passed === null ? 'INCONCLUSIVE' : c.passed ? 'PASS' : 'FAIL'}] ${c.name}: ${c.detail}`),
    '',
    'AUTHORIZATION',
    ...s.actions.flatMap((a) => a.guardianDecisions.map((d) => `- ${d.verdict} on ${a.actionClass} "${a.title}": ${d.reasons.join(' ')}`)),
    '',
    'WHAT IS NOT YET TRUE',
    ...(outcome.caveats.length ? outcome.caveats.map((c) => `- ${c}`) : ['- nothing outstanding']),
    '',
    `Audit: ${s.audit.length} events, ${s.toolExecutions.length} tool executions, ${s.evidence.length} evidence records.`,
    'Generated by Production Rescue.',
  ]
    .filter((l) => l !== undefined)
    .join('\n');
}

function reportHtml(ctx: AgentContext, outcome: ReturnType<typeof deriveOutcome>): string {
  const s = ctx.store.state;
  const confirmed = s.hypotheses.find((h) => h.status === 'CONFIRMED');
  const esc = (v: unknown) => String(v ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
  const row = (label: string, value: string) => `<tr><td style="padding:6px 14px 6px 0;color:#64748b;white-space:nowrap;vertical-align:top">${label}</td><td style="padding:6px 0;color:#0f172a">${value}</td></tr>`;
  const badge = outcome.resolved ? '#059669' : s.verification.status === 'FAILED' ? '#dc2626' : '#d97706';

  return `<div style="font-family:ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:680px;color:#0f172a;line-height:1.55">
  <div style="border-left:4px solid ${badge};padding:4px 0 4px 16px;margin-bottom:20px">
    <div style="font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#64748b">Incident report · ${esc(s.severity)}</div>
    <h1 style="font-size:20px;margin:6px 0 4px">${esc(s.id)} — ${esc(s.title)}</h1>
    <div style="color:${badge};font-weight:600">${esc(outcome.headline)}</div>
  </div>
  <table style="border-collapse:collapse;font-size:14px;width:100%">
    ${row('Signal', `${esc(s.signal.source)} <code>${esc(s.signal.externalId)}</code>`)}
    ${row('Affected', esc(s.affectedSystems.join(', ') || 'unknown'))}
    ${row('Root cause', confirmed ? `${esc(confirmed.statement)} <span style="color:#64748b">(confidence ${confirmed.confidence.toFixed(2)})</span>` : '<em>not established</em>')}
    ${row('Ruled out', s.hypotheses.filter((h) => h.status === 'REFUTED').map((h) => esc(h.statement)).join('<br>') || '<em>none</em>')}
    ${row('Remediation', esc(s.remediation.summary ?? 'none applied'))}
    ${row('Files changed', s.remediation.files.map((f) => `<code>${esc(f.path)}</code> <span style="color:#64748b">+${f.additions}/-${f.deletions}</span>`).join('<br>') || '<em>none</em>')}
    ${row('Pull request', s.remediation.pr ? `${esc(s.remediation.pr.url)} <span style="color:#64748b">(${esc(s.remediation.pr.mode)})</span>` : '<em>none</em>')}
    ${row('Verification', `${esc(s.verification.status)}${s.verification.independent ? ' · independent' : ' · NOT independent'}`)}
  </table>
  <h2 style="font-size:14px;margin:24px 0 8px;text-transform:uppercase;letter-spacing:.06em;color:#64748b">Verification checks</h2>
  <ul style="font-size:14px;padding-left:18px;margin:0">${s.verification.checks
    .map((c) => `<li><strong>${c.passed === null ? '∅' : c.passed ? '✓' : '✗'} ${esc(c.name)}</strong> — ${esc(c.detail)}</li>`)
    .join('')}</ul>
  <h2 style="font-size:14px;margin:24px 0 8px;text-transform:uppercase;letter-spacing:.06em;color:#64748b">Authorization</h2>
  <ul style="font-size:14px;padding-left:18px;margin:0">${s.actions
    .flatMap((a) => a.guardianDecisions.map((d) => `<li><strong>${esc(d.verdict)}</strong> on ${esc(a.actionClass)} — ${esc(d.reasons[0] ?? '')}</li>`))
    .join('')}</ul>
  <h2 style="font-size:14px;margin:24px 0 8px;text-transform:uppercase;letter-spacing:.06em;color:#b45309">What is not yet true</h2>
  <ul style="font-size:14px;padding-left:18px;margin:0">${(outcome.caveats.length ? outcome.caveats : ['nothing outstanding']).map((c) => `<li>${esc(c)}</li>`).join('')}</ul>
  <p style="font-size:12px;color:#64748b;margin-top:28px;border-top:1px solid #e2e8f0;padding-top:12px">
    ${s.audit.length} audit events · ${s.toolExecutions.length} tool executions · ${s.evidence.length} evidence records · ${s.messages.length} inter-agent messages.<br>
    Generated by Production Rescue.
  </p>
</div>`;
}
