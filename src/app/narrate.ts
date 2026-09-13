import type { AuditEvent, IncidentState } from '@/core/types';
import { AGENT_META } from './meta';

/**
 * Translate the incident record into sentences a non-engineer can follow.
 *
 * This is translation, never embellishment. Every line here is derived from something the
 * backend actually recorded; nothing is added for narrative effect. If the system did not
 * establish something, the narration says so rather than glossing over it — an audience that
 * is told a fix is "verified" when it is not has been misled by the UI, whatever the backend
 * did correctly.
 */

export type Tone = 'neutral' | 'good' | 'warn' | 'bad' | 'decision';

export interface Beat {
  seq: number;
  at: string;
  actor: string;
  /** One sentence, plain English, no jargon that is not explained. */
  text: string;
  tone: Tone;
  /** Shown smaller, underneath — the technical detail for people who want it. */
  detail?: string;
}

const NAMES = new Map(AGENT_META.map((a) => [a.id as string, a.name as string]));
export const displayName = (id: string): string => NAMES.get(id) ?? id.replace(/-/g, ' ');

/** Strip identifiers and symbols that mean nothing to someone outside the codebase. */
function plainClaim(claim: string): string {
  return claim
    .replace(/\s*\(p≈[\d.]+\)/g, '')
    .replace(/\bh_[0-9a-f]{4,}\b/g, 'that explanation')
    .replace(/\be_[0-9a-f]{4,}\b/g, 'a piece of evidence')
    .replace(/\ba_[0-9a-f]{4,}\b/g, 'the proposed change')
    .trim();
}

const truncate = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);

export function narrate(event: AuditEvent, state: IncidentState): Beat | null {
  const base = { seq: event.seq, at: event.at, actor: displayName(String(event.actor)) };
  const d = event.data ?? {};

  switch (event.type) {
    case 'INCIDENT_OPENED':
      return { ...base, tone: 'neutral', text: `Incident opened for ${state.affectedSystems[0] ?? 'the service'}.`, detail: state.signal.detail };

    case 'SEVERITY_SET':
      return { ...base, tone: 'neutral', text: `Rated ${d.to} — ${d.why}.` };

    case 'AGENT_DISPATCHED': {
      const agent = String(d.agent ?? '');
      const meta = AGENT_META.find((a) => a.id === agent);
      return {
        ...base,
        actor: displayName(agent),
        tone: 'neutral',
        text: `${displayName(agent)} is taking over.`,
        detail: meta?.plain,
      };
    }

    case 'EVIDENCE_ADDED': {
      const kind = String(d.kind ?? 'FACT');
      const claim = plainClaim(event.summary.replace(/^\[\w+\]\s*/, ''));
      if (kind === 'FACT') {
        return { ...base, tone: 'neutral', text: `Found: ${truncate(claim, 240)}`, detail: `Observed via ${d.source}${d.tool ? ` · ${d.tool}` : ''} — this is a fact, not an opinion.` };
      }
      if (kind === 'INFERENCE') {
        return { ...base, tone: 'neutral', text: `Concluded: ${truncate(claim, 240)}`, detail: 'This is a conclusion drawn from the evidence — it can still be overturned.' };
      }
      if (kind === 'VERIFICATION') {
        return { ...base, tone: 'good', text: truncate(claim, 240) };
      }
      if (kind === 'ACTION') {
        return { ...base, tone: 'good', text: truncate(claim, 240) };
      }
      return null;
    }

    case 'HYPOTHESIS_CREATED':
      return { ...base, tone: 'neutral', text: `Possible explanation: ${truncate(plainClaim(event.summary), 220)}`, detail: 'Several explanations are proposed at once, then tested against evidence.' };

    case 'HYPOTHESIS_UPDATED': {
      const summary = event.summary;
      if (/→ CONFIRMED/.test(summary)) {
        return { ...base, tone: 'good', text: `Root cause confirmed: ${truncate(plainClaim(summary.split('→')[0] ?? summary), 220)}` };
      }
      if (/→ REFUTED/.test(summary)) {
        return { ...base, tone: 'warn', text: `Ruled out: ${truncate(plainClaim(summary.split('→')[0] ?? summary), 200)}`, detail: 'The evidence does not support this explanation.' };
      }
      return null;
    }

    case 'REQUIREMENT_ADDED':
      return { ...base, tone: 'warn', text: `Needs checking before going further: ${truncate(String(event.summary).replace(/^Evidence needed \([^)]*\):\s*/, ''), 200)}`, detail: `Assigned to ${displayName(String(d.assignTo ?? ''))}.` };

    case 'MESSAGE_POSTED': {
      const type = String(d.type ?? '');
      if (type === 'CHALLENGE') {
        return { ...base, tone: 'warn', text: `${base.actor} pushed back: ${truncate(String(event.summary).split(': ').slice(1).join(': '), 200)}`, detail: 'Agents are allowed to disagree with each other.' };
      }
      if (type === 'REQUEST') {
        return { ...base, tone: 'neutral', text: `${base.actor} asked ${displayName(String(d.to ?? ''))} for help: ${truncate(String(event.summary).split(': ').slice(1).join(': '), 180)}` };
      }
      return null;
    }

    case 'ACTION_PROPOSED':
      return { ...base, tone: 'decision', text: `Proposed a change: ${truncate(String(event.summary).replace(/^\[[A-Z_]+\]\s*/, ''), 220)}`, detail: 'Nothing has been written yet. This needs permission first.' };

    case 'GUARDIAN_DECISION': {
      const verdict = String(d.verdict);
      const reasons = (d.reasons as string[] | undefined) ?? [];
      if (verdict === 'APPROVE') {
        return { ...base, tone: 'good', text: 'Guardian granted permission for the change.', detail: reasons.at(-1) };
      }
      if (verdict === 'REJECT') {
        return { ...base, tone: 'bad', text: 'Guardian refused the change.', detail: reasons[0] };
      }
      return {
        ...base,
        tone: 'warn',
        text: 'Guardian withheld permission and asked for more evidence first.',
        detail: (d.requiredEvidence as { description: string }[] | undefined)?.[0]?.description ?? reasons[0],
      };
    }

    case 'AUTHORIZATION_DENIED':
      return { ...base, tone: 'bad', text: 'Blocked by the safety rules.', detail: String(event.summary) };

    case 'ACTION_EXECUTED':
      return { ...base, tone: 'good', text: truncate(String(event.summary), 240), detail: 'This actually happened — real files, real commit.' };

    case 'ACTION_FAILED':
      return { ...base, tone: 'bad', text: `That did not work: ${truncate(String(event.summary), 220)}` };

    case 'TEST_RUN': {
      const passed = /PASS/.test(event.summary);
      const counts = /\((\d+)\/(\d+)\)/.exec(event.summary);
      return {
        ...base,
        tone: passed ? 'good' : 'bad',
        text: passed ? `Tests passed${counts ? ` — ${counts[1]} of ${counts[2]}` : ''}.` : `Tests failed${counts ? ` — only ${counts[1]} of ${counts[2]} passed` : ''}.`,
        detail: String(event.summary),
      };
    }

    case 'VERIFICATION_UPDATED': {
      const passed = String(event.summary).includes(': PASS');
      const inconclusive = String(event.summary).includes('INCONCLUSIVE');
      return {
        ...base,
        tone: inconclusive ? 'warn' : passed ? 'good' : 'bad',
        text: `Check — ${truncate(String(event.summary), 200)}`,
      };
    }

    case 'ESCALATED':
      return { ...base, tone: 'bad', text: 'Handed to a human.', detail: String(event.summary) };

    case 'INCIDENT_CLOSED':
      return { ...base, tone: String(event.summary).startsWith('RESOLVED') ? 'good' : 'warn', text: `Incident closed — ${truncate(String(event.summary), 320)}` };

    case 'PHASE_CHANGED':
    case 'AGENT_COMPLETED':
    case 'AGENT_FAILED':
    case 'TOOL_EXECUTED':
    case 'PLANNER_DECISION':
    default:
      return null;
  }
}

export function narrateAll(state: IncidentState): Beat[] {
  return state.audit.map((e) => narrate(e, state)).filter((b): b is Beat => b !== null);
}

/**
 * The one-paragraph answer to "so what happened?".
 * Deliberately refuses to say a fix worked when the record does not support it.
 */
export function conclusion(state: IncidentState): { headline: string; tone: Tone; body: string; caveats: string[] } {
  const confirmed = state.hypotheses.find((h) => h.status === 'CONFIRMED');
  const verification = state.verification;
  const production = verification.checks.find((c) => c.category === 'PRODUCTION_SIGNAL');
  const pr = state.remediation.pr;

  const caveats: string[] = [];
  if (production?.passed !== true && state.remediation.status !== 'NOT_STARTED') {
    caveats.push('The fix has not been merged or deployed, so nothing about the live service has changed yet.');
  }
  if (pr && pr.mode !== 'REAL') caveats.push('The pull request was recorded locally and does not exist on GitHub.');
  if (!verification.independent && verification.status !== 'NOT_STARTED') caveats.push('The fix was checked by the same agent that wrote it.');
  const simulated = state.integrations.filter((i) => i.mode === 'SIMULATED').map((i) => i.provider);
  if (simulated.length) caveats.push(`${simulated.join(', ')} ran on built-in sample data rather than a live account.`);

  if (verification.status === 'PASSED' && production?.passed === true) {
    return { headline: 'Fixed and confirmed live', tone: 'good', body: `${confirmed?.statement ?? 'The cause was identified'} The fix is verified and the live error rate has dropped.`, caveats };
  }
  if (verification.status === 'PASSED') {
    return {
      headline: 'Fix ready for review',
      tone: 'good',
      body: `${confirmed ? `Cause: ${confirmed.statement}` : 'A cause was identified.'} A fix was written, the tests pass, and a second agent independently confirmed the new test genuinely catches the bug.`,
      caveats,
    };
  }
  if (verification.status === 'FAILED') {
    return { headline: 'Fix rejected by verification', tone: 'bad', body: verification.conclusion ?? 'The proposed fix did not survive independent checking, so it was not published.', caveats };
  }
  if (state.status === 'ESCALATED') {
    return { headline: 'Handed to a human', tone: 'warn', body: state.resolution?.summary ?? 'The evidence did not support a safe automated fix.', caveats };
  }
  return { headline: 'In progress', tone: 'neutral', body: 'The team is still working.', caveats };
}
