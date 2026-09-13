import { z } from 'zod';
import type { LlmClient } from './llm';
import type { IncidentStore } from './state';
import type { AgentId, PlannerDecision, ProposedAction } from './types';
import type { RescueConfig } from './context';

/**
 * The reasoning kernel.
 *
 * There is no incident script. On every step the kernel reads the current incident state,
 * derives the set of things that are *currently unresolved* — unanswered agent requests,
 * unmet evidence requirements, a Guardian gate, a contradiction, a failed verification —
 * turns each into a candidate next action, scores them, and dispatches the best one.
 *
 * The consequence is the property the whole system rests on: change the evidence and the
 * next action changes, because the candidate set is computed from evidence rather than
 * from a position in a pipeline. `tests/dynamic-adaptation.test.ts` asserts exactly this.
 */

export interface Candidate {
  agent: AgentId;
  directive: string;
  reason: string;
  score: number;
  why: string;
  inputs?: Record<string, unknown>;
  /** Candidates with the same key are considered "the same work" for loop detection. */
  key: string;
}

export interface PlanContext {
  store: IncidentStore;
  config: RescueConfig;
  llm?: LlmClient;
}

export interface Planner {
  plan(ctx: PlanContext): Promise<PlannerDecision>;
}

/** How many times the same unit of work may be attempted before the planner gives up on it. */
const MAX_REPEATS = 3;

export class ReasoningKernel implements Planner {
  /** Counts of dispatched candidate keys, used to break loops and to de-prioritise retries. */
  private readonly attempts = new Map<string, number>();

  reset(): void {
    this.attempts.clear();
  }

  noteDispatch(key: string): void {
    this.attempts.set(key, (this.attempts.get(key) ?? 0) + 1);
  }

  attemptsFor(key: string): number {
    return this.attempts.get(key) ?? 0;
  }

  candidates(ctx: PlanContext): Candidate[] {
    const { store } = ctx;
    const s = store.state;
    const out: Candidate[] = [];
    const push = (c: Omit<Candidate, 'score'> & { score: number }) => {
      const tries = this.attemptsFor(c.key);
      if (tries >= MAX_REPEATS) return;
      // Repeated work is still legal (retry after a transient failure) but loses priority.
      out.push({ ...c, score: c.score - tries * 25 });
    };

    // ── 1. Nothing has happened yet: the commander owns triage. ──────────────────
    if (s.evidence.length === 0 && s.phase === 'TRIAGE') {
      push({
        agent: 'incident-commander',
        directive: 'Open the incident: establish scope, severity and the initial investigation plan.',
        reason: 'Incident has no evidence yet; the commander must triage and delegate.',
        why: 'no evidence recorded',
        score: 100,
        key: 'commander:triage',
      });
    }

    // ── 1b. The issue is already resolved upstream: stop before spending effort. ──
    if (s.evidence.some((e) => e.sourceType === 'already_resolved') && s.phase !== 'CLOSED') {
      push({
        agent: 'incident-commander',
        directive: 'Production reports this issue as already resolved upstream. Confirm and close as a duplicate rather than opening a second investigation.',
        reason: 'The incident duplicates work that has already shipped.',
        why: 'already resolved upstream',
        score: 97,
        inputs: { duplicate: true },
        key: 'commander:duplicate',
      });
    }

    // ── 2. A Guardian gate blocks everything downstream. ─────────────────────────
    const pendingGuardian = s.actions.filter((a) => a.status === 'PENDING_GUARDIAN');
    for (const action of pendingGuardian) {
      // Consequential code changes get a security review before the Guardian rules on them,
      // so the Guardian has the review in evidence when it decides.
      if (needsSecurityReview(store, action)) {
        push({
          agent: 'security-reviewer',
          directive: `Review the proposed change in ${action.id} for security and data-safety risk before Guardian evaluation.`,
          reason: `Action ${action.id} modifies code and has no security review on file.`,
          why: 'code change awaiting security review',
          score: 99,
          inputs: { actionId: action.id },
          key: `security:${action.id}`,
        });
        continue;
      }
      push({
        agent: 'guardian',
        directive: `Independently evaluate proposed action ${action.id} (${action.actionClass}).`,
        reason: `Action ${action.id} is awaiting an authorization decision.`,
        why: 'action pending authorization',
        score: 98,
        inputs: { actionId: action.id },
        key: `guardian:${action.id}`,
      });
    }

    // ── 3. Approved and not yet executed: hand back to the proposer. ─────────────
    for (const action of s.actions.filter((a) => a.status === 'APPROVED')) {
      push({
        agent: action.proposedBy,
        directive: `Execute approved action ${action.id}: ${action.title}.`,
        reason: `Guardian approved ${action.id}; the proposing agent must now carry it out.`,
        why: 'authorized action awaiting execution',
        score: 96,
        inputs: { actionId: action.id, execute: true },
        key: `execute:${action.id}`,
      });
    }

    // ── 4. Guardian asked for specific evidence. ─────────────────────────────────
    for (const action of s.actions.filter((a) => a.status === 'NEEDS_EVIDENCE')) {
      const decision = action.guardianDecisions.at(-1);
      const unmet = (decision?.requiredEvidence ?? []).filter((r) => !r.requirementId || !store.requirement(r.requirementId)?.satisfied);
      for (const req of unmet) {
        push({
          agent: req.assignTo,
          directive: `Guardian requires evidence before ${action.id} can proceed: ${req.description}`,
          reason: `Guardian returned REQUEST_MORE_EVIDENCE on ${action.id}.`,
          why: 'guardian evidence request',
          score: 95,
          inputs: { actionId: action.id, requirementId: req.requirementId, requirement: req.description, guardianRequest: true },
          key: `guardian-req:${action.id}:${req.description.slice(0, 40)}`,
        });
      }
      if (unmet.length === 0) {
        push({
          agent: 'remediation-engineer',
          directive: `Guardian's evidence requests for ${action.id} are now satisfied. Re-evaluate and re-propose a remediation that accounts for the new evidence.`,
          reason: `All evidence Guardian requested for ${action.id} has been gathered.`,
          why: 'guardian evidence satisfied, redesign required',
          score: 94,
          inputs: { actionId: action.id, redesign: true },
          key: `redesign:${action.id}`,
        });
      }
    }

    // ── 5. Guardian rejected: the proposal must change, not be retried. ──────────
    for (const action of s.actions.filter((a) => a.status === 'REJECTED' && !a.supersededBy)) {
      const decision = action.guardianDecisions.at(-1);
      push({
        agent: action.proposedBy,
        directive: `Guardian rejected ${action.id}. Redesign the remediation to address: ${(decision?.reasons ?? ['policy violation']).join('; ')}`,
        reason: `Action ${action.id} was rejected and no replacement has been proposed.`,
        why: 'guardian rejection requires redesign',
        score: 92,
        inputs: { actionId: action.id, redesign: true, rejection: decision?.reasons },
        key: `rejected-redesign:${action.id}`,
      });
    }

    // ── 6. Agents talking to each other: unanswered requests and challenges. ─────
    for (const msg of store.openRequests()) {
      if (msg.to === 'ALL') continue;
      push({
        agent: msg.to,
        directive: `${msg.from} ${msg.type === 'CHALLENGE' ? 'challenged your conclusion' : 'requested'}: ${msg.subject}. ${msg.body}`,
        reason: `Open ${msg.type} from ${msg.from} to ${msg.to}.`,
        why: `unanswered ${msg.type.toLowerCase()} from ${msg.from}`,
        score: msg.type === 'CHALLENGE' ? 91 : 89,
        inputs: { messageId: msg.id, from: msg.from, request: msg.subject },
        key: `msg:${msg.id}`,
      });
    }

    // ── 7. Verification failed: this reopens the investigation, it does not close it. ──
    if (s.verification.status === 'FAILED') {
      push({
        agent: 'root-cause-analyst',
        directive:
          'Independent verification failed. Treat the failure as new evidence: re-examine the root cause, and either revise the hypothesis or specify what the remediation must do differently.',
        reason: 'Verification did not confirm the remediation.',
        why: 'verification failed',
        score: 93,
        inputs: { verificationFailed: true, checks: s.verification.checks.filter((c) => c.passed === false).map((c) => c.name) },
        key: `verification-failed:${s.remediation.attempts}`,
      });
    }

    // ── 7b. A remediation that failed its own tests is evidence, not a retry prompt. ──
    if (s.remediation.status === 'FAILED') {
      const failedRun = s.remediation.tests.at(-1);
      push({
        agent: 'root-cause-analyst',
        directive: `The applied remediation failed its own test suite (${failedRun ? `${failedRun.failed}/${failedRun.total} failing` : 'no run recorded'}). Treat that as evidence: decide whether the change was wrong, the root cause was wrong, or the fix is incomplete, and say specifically what must differ.`,
        reason: 'A remediation attempt failed and no analysis of the failure exists.',
        why: 'remediation failed its own tests',
        score: 93,
        inputs: { remediationFailed: true, attempt: s.remediation.attempts },
        key: `remediation-failed:${s.remediation.attempts}`,
      });
    }

    // ── 8. Evidence gaps on live hypotheses. ────────────────────────────────────
    for (const { hypothesis, req } of store.openRequirements()) {
      // Guardian-owned gaps are dispatched by rule 4 at a higher priority; don't double-offer.
      if (req.requestedBy === 'guardian') continue;
      push({
        agent: req.assignTo,
        directive: `Close this evidence gap for "${hypothesis.statement}": ${req.description}`,
        reason: `Hypothesis ${hypothesis.id} cannot be settled without: ${req.description}`,
        why: 'unmet evidence requirement',
        score: 80 + Math.round(hypothesis.confidence * 10),
        inputs: { hypothesisId: hypothesis.id, requirementId: req.id, requirement: req.description },
        key: `req:${req.id}`,
      });
    }

    // ── 9. Core investigation coverage. ─────────────────────────────────────────
    const INVESTIGATED_TYPES = ['stack_trace', 'error_issue', 'time_series', 'event_tags', 'event_context', 'already_resolved'];
    const hasSentryEvidence = s.evidence.some((e) => e.source === 'sentry' && INVESTIGATED_TYPES.includes(e.sourceType));
    const hasCodeEvidence = s.evidence.some((e) => e.source === 'github' || e.source === 'runtime');
    if (!hasSentryEvidence && s.phase !== 'TRIAGE') {
      push({
        agent: 'sentry-investigator',
        directive: 'Gather production evidence for this incident: events, stack traces, releases and frequency.',
        reason: 'No production evidence has been collected yet.',
        why: 'no production evidence',
        score: 88,
        key: 'sentry:initial',
      });
    }
    if (hasSentryEvidence && !hasCodeEvidence) {
      push({
        agent: 'github-investigator',
        directive: 'Correlate the production evidence with repository history: releases, commits, and the code on the failing path.',
        reason: 'Production evidence exists but has not been correlated with code.',
        why: 'production evidence not yet correlated with code',
        score: 87,
        key: 'github:initial',
      });
    }

    // ── 10. Analysis: form or adjudicate hypotheses. ────────────────────────────
    const facts = store.facts().length;
    const live = s.hypotheses.filter((h) => h.status === 'OPEN' || h.status === 'SUPPORTED');
    const confirmed = s.hypotheses.find((h) => h.status === 'CONFIRMED');
    if (!confirmed && facts >= 3 && s.hypotheses.length === 0) {
      push({
        agent: 'root-cause-analyst',
        directive: 'Form competing hypotheses from the evidence gathered so far and state what would distinguish them.',
        reason: `${facts} facts are on file and no hypothesis has been formed.`,
        why: 'evidence available, no hypotheses',
        score: 86,
        key: 'analyst:form',
      });
    }
    if (!confirmed && live.length > 0 && store.openRequirements().length === 0) {
      push({
        agent: 'root-cause-analyst',
        directive: 'All requested evidence is in. Adjudicate between the live hypotheses and determine whether a root cause is now supported.',
        reason: 'Every evidence gap is closed but no root cause has been confirmed.',
        why: 'evidence complete, hypotheses unresolved',
        score: 85,
        key: `analyst:adjudicate:${s.evidence.length}`,
      });
    }
    // A contradiction is a first-class reason to re-reason, not a thing to route around.
    const disputed = s.evidence.filter((e) => e.disputedBy?.length).length;
    if (disputed > 0 && !confirmed) {
      push({
        agent: 'root-cause-analyst',
        directive: 'Evidence is contradictory. Identify which claims conflict, decide what is actually established, and say what further evidence would resolve it.',
        reason: `${disputed} piece(s) of evidence are disputed.`,
        why: 'contradictory evidence',
        score: 90,
        key: `analyst:contradiction:${disputed}`,
      });
    }

    // ── 11. Remediation. ───────────────────────────────────────────────────────
    const hasLiveRemediation = s.actions.some(
      (a) => (a.actionClass === 'MODIFY_CODE' || a.actionClass === 'CREATE_PR') && ['PENDING_GUARDIAN', 'NEEDS_EVIDENCE', 'APPROVED', 'EXECUTING', 'EXECUTED'].includes(a.status),
    );
    const failureUnanalysed = s.remediation.status === 'FAILED' && this.attemptsFor(`remediation-failed:${s.remediation.attempts}`) === 0;
    const MAX_REMEDIATION_ATTEMPTS = 3;
    const attemptsExhausted = s.remediation.attempts >= MAX_REMEDIATION_ATTEMPTS;
    if (confirmed && ctx.config.allowRemediation && !hasLiveRemediation && !failureUnanalysed && !attemptsExhausted && s.remediation.status !== 'APPLIED' && s.remediation.status !== 'PR_OPEN') {
      push({
        agent: 'remediation-engineer',
        directive: `Design a remediation for the confirmed root cause: ${confirmed.statement}`,
        reason: 'A root cause is confirmed and no remediation is in flight.',
        why: 'confirmed root cause without remediation',
        score: 84,
        inputs: { hypothesisId: confirmed.id },
        key: `remediate:${confirmed.id}`,
      });
    }

    // ── 12. Independent verification of an applied fix. ────────────────────────
    if ((s.remediation.status === 'APPLIED' || s.remediation.status === 'PR_OPEN') && s.verification.status === 'NOT_STARTED') {
      push({
        agent: 'verification-engineer',
        directive:
          'Independently verify the applied remediation: run the suite yourself, prove the new test fails without the fix, check the change matches the root cause, and check its scope.',
        reason: 'A remediation has been applied and has not been independently verified.',
        why: 'applied remediation awaiting independent verification',
        score: 83,
        key: `verify:${s.remediation.commitSha ?? s.remediation.attempts}`,
      });
    }

    // ── 13. Systems of record and communication, once there is a verified outcome. ──
    const verificationSettled = s.verification.status === 'PASSED' || s.verification.status === 'FAILED' || s.verification.status === 'INCONCLUSIVE';
    const linearUpdated = s.externalRefs.some((r) => r.provider === 'linear' && r.kind === 'issue-updated');
    const linearCreated = s.externalRefs.some((r) => r.provider === 'linear' && r.kind === 'issue');
    // An unreachable system of record degrades the response; it must not stop it. Once the
    // failure is on the record, communication proceeds and the report carries the caveat.
    const linearBlocked = s.evidence.some((e) => e.source === 'linear' && e.sourceType === 'integration_failure');
    if (!linearCreated && !linearBlocked && s.evidence.length > 0) {
      push({
        agent: 'linear-coordinator',
        directive: 'Create the tracking issue for this incident and keep it current as the investigation progresses.',
        reason: 'The incident has no work item in the system of record.',
        why: 'no Linear issue yet',
        score: 74,
        key: 'linear:create',
      });
    }
    if (verificationSettled && linearCreated && !linearUpdated && !linearBlocked) {
      push({
        agent: 'linear-coordinator',
        directive: 'Record the verified outcome, root cause and remediation references on the tracking issue.',
        reason: 'Verification has concluded and the system of record is stale.',
        why: 'verification settled, Linear not updated',
        score: 72,
        key: 'linear:update',
      });
    }
    const reportSent = s.externalRefs.some((r) => r.provider === 'gmail');
    if (verificationSettled && (linearUpdated || linearBlocked) && !reportSent) {
      push({
        agent: 'comms-agent',
        directive: 'Publish the final operational status to Slack and send the formal incident report by email.',
        reason: 'The incident has a verified outcome that has not been formally communicated.',
        why: 'verified outcome not yet communicated',
        score: 70,
        key: 'comms:final',
      });
    }

    // ── 14. Closure. ──────────────────────────────────────────────────────────
    if ((verificationSettled || s.status === 'ESCALATED') && reportSent && s.phase !== 'CLOSED') {
      push({
        agent: 'incident-commander',
        directive: 'Close the incident: state the outcome, the root cause, what was verified and what remains outstanding.',
        reason: 'Verification concluded, systems updated and stakeholders informed.',
        why: 'ready for closure',
        score: 68,
        inputs: { close: true },
        key: 'commander:close',
      });
    }

    // ── 14b. Out of remediation attempts: hand it to a human rather than loop. ──
    if (attemptsExhausted && s.remediation.status !== 'APPLIED' && s.remediation.status !== 'PR_OPEN' && !reportSent) {
      push({
        agent: 'comms-agent',
        directive: `${s.remediation.attempts} remediation attempts have failed. Escalate to humans with the root cause, what was tried, and why each attempt failed.`,
        reason: 'The remediation budget is exhausted and no change has been successfully applied.',
        why: 'remediation attempts exhausted',
        score: 88,
        inputs: { escalate: true },
        key: 'comms:escalate-exhausted',
      });
    }

    // ── 14c. Investigated as far as the evidence allows, with no answer. ───────
    // Falling silent here is the failure mode that matters: a human never learns the system
    // looked and found nothing, so nobody picks the incident up.
    if (!confirmed && s.evidence.length > 0 && !reportSent && s.phase !== 'CLOSED' && s.phase !== 'TRIAGE') {
      push({
        agent: 'comms-agent',
        directive:
          'The available evidence does not support any root cause. Escalate to humans: state what was checked, what is missing, and what would be needed to make progress. Do not imply a cause was found.',
        reason: 'Investigation is exhausted and no hypothesis is supported by the evidence.',
        why: 'no supportable root cause',
        score: 45,
        inputs: { escalate: true },
        key: 'comms:escalate-unresolved',
      });
    }

    // ── 15. Stuck without remediation authority: escalate rather than spin. ────
    if (confirmed && !ctx.config.allowRemediation && s.phase !== 'CLOSED' && !reportSent) {
      push({
        agent: 'comms-agent',
        directive: 'Remediation is not authorized in this run. Escalate the confirmed root cause and recommended fix to humans.',
        reason: 'Root cause is known but this run may not modify code.',
        why: 'remediation not authorized',
        score: 75,
        inputs: { escalate: true },
        key: 'comms:escalate',
      });
    }

    return out.sort((a, b) => b.score - a.score);
  }

  async plan(ctx: PlanContext): Promise<PlannerDecision> {
    const candidates = this.candidates(ctx);
    const considered = candidates.slice(0, 6).map((c) => ({ agent: c.agent, directive: c.directive, score: c.score, why: c.why }));

    if (candidates.length === 0) {
      return {
        agent: null,
        directive: '',
        reason: 'No unresolved work remains in the incident state.',
        done: true,
        source: 'reasoning-kernel',
        considered,
      };
    }

    const top = candidates[0]!;
    this.noteDispatch(top.key);
    return {
      agent: top.agent,
      directive: top.directive,
      reason: top.reason,
      inputs: { ...top.inputs, candidateKey: top.key },
      done: false,
      source: 'reasoning-kernel',
      considered,
    };
  }
}

/**
 * Model-backed planning, constrained to the kernel's legal action space.
 *
 * The kernel decides what *may* happen next (which keeps authorization and safety in code);
 * the model decides which of those is the best use of the next step. If the model is
 * unavailable, returns something invalid, or picks an action the kernel did not offer, the
 * kernel's own ranking is used.
 */
export class LlmPlanner implements Planner {
  constructor(
    private readonly kernel: ReasoningKernel,
    private readonly llm: LlmClient,
  ) {}

  async plan(ctx: PlanContext): Promise<PlannerDecision> {
    const candidates = this.kernel.candidates(ctx);
    if (candidates.length === 0) return this.kernel.plan(ctx);
    if (candidates.length === 1) return this.kernel.plan(ctx);

    const choice = await this.llm.decide({
      system:
        'You are the orchestration layer of an autonomous incident response team. Choose the single most valuable next step from the options provided. You may only choose from the given options. Prefer closing evidence gaps and honouring Guardian requirements over proceeding to remediation.',
      prompt: buildPlanPrompt(ctx, candidates),
      schema: z.object({ index: z.number().int().min(0), reason: z.string().min(1) }),
    });

    const picked = choice && candidates[choice.index] ? candidates[choice.index]! : null;
    if (!picked) return this.kernel.plan(ctx);

    this.kernel.noteDispatch(picked.key);
    return {
      agent: picked.agent,
      directive: picked.directive,
      reason: `${choice!.reason} (kernel rationale: ${picked.reason})`,
      inputs: { ...picked.inputs, candidateKey: picked.key },
      done: false,
      source: 'llm',
      considered: candidates.slice(0, 6).map((c) => ({ agent: c.agent, directive: c.directive, score: c.score, why: c.why })),
    };
  }
}

function buildPlanPrompt(ctx: PlanContext, candidates: Candidate[]): string {
  const s = ctx.store.state;
  const summary = {
    phase: s.phase,
    severity: s.severity,
    facts: ctx.store.facts().map((e) => e.claim).slice(-12),
    hypotheses: s.hypotheses.map((h) => ({ id: h.id, statement: h.statement, status: h.status, confidence: h.confidence, openGaps: h.requiredEvidence.filter((r) => !r.satisfied).map((r) => r.description) })),
    openRequests: ctx.store.openRequests().map((m) => `${m.from}→${m.to}: ${m.subject}`),
    actions: s.actions.map((a) => ({ id: a.id, class: a.actionClass, status: a.status, title: a.title, guardian: a.guardianDecisions.at(-1)?.verdict })),
    remediation: s.remediation.status,
    verification: s.verification.status,
  };
  const options = candidates.map((c, i) => `${i}. [${c.agent}] ${c.directive}  (kernel score ${c.score}; ${c.why})`).join('\n');
  return `INCIDENT STATE\n${JSON.stringify(summary, null, 2)}\n\nOPTIONS\n${options}\n\nReturn {"index": <option number>, "reason": "<one sentence>"}.`;
}

// ─────────────────────────── helpers ───────────────────────────

function needsSecurityReview(store: IncidentStore, action: ProposedAction): boolean {
  if (action.actionClass !== 'MODIFY_CODE' && action.actionClass !== 'CREATE_PR') return false;
  return !store.state.evidence.some((e) => e.producedBy === 'security-reviewer' && e.ref === action.id);
}

