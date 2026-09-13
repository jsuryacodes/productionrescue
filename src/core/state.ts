import { EventEmitter } from 'node:events';
import { id, now, fingerprint } from './ids';
import type {
  ActionResult,
  ActionStatus,
  AgentId,
  AgentMessage,
  AuditEvent,
  AuditEventType,
  Evidence,
  EvidenceRequirement,
  ExternalRef,
  GuardianDecision,
  Hypothesis,
  IncidentPhase,
  IncidentState,
  IncidentStatus,
  IntegrationStatus,
  PlannerDecision,
  ProposedAction,
  Severity,
  TestRun,
  ToolExecution,
  VerificationCheck,
} from './types';

/**
 * The shared incident record.
 *
 * Agents do not pass findings to each other through conversation context — they read and
 * write this store. Every mutation appends an audit event, so the transcript in the UI is
 * the actual execution history rather than a narration of it.
 */
export class IncidentStore extends EventEmitter {
  readonly state: IncidentState;
  private seq = 0;
  /** Guards against the same logical action executing twice (retries, double-dispatch). */
  private readonly executedIdempotencyKeys = new Set<string>();

  constructor(initial: IncidentState) {
    super();
    this.setMaxListeners(100);
    this.state = initial;
  }

  // ───────────── audit ─────────────

  record(type: AuditEventType, actor: AuditEvent['actor'], summary: string, data?: Record<string, unknown>): AuditEvent {
    const event: AuditEvent = { seq: ++this.seq, id: id('ev'), at: now(), type, actor, summary, data };
    this.state.audit.push(event);
    this.emit('audit', event);
    this.emit('change', this.state);
    return event;
  }

  // ───────────── lifecycle ─────────────

  setPhase(phase: IncidentPhase, actor: AuditEvent['actor'], why: string): void {
    if (this.state.phase === phase) return;
    const from = this.state.phase;
    this.state.phase = phase;
    this.record('PHASE_CHANGED', actor, `${from} → ${phase}: ${why}`, { from, to: phase, why });
  }

  setSeverity(severity: Severity, actor: AuditEvent['actor'], why: string): void {
    const from = this.state.severity;
    this.state.severity = severity;
    this.record('SEVERITY_SET', actor, `Severity ${from} → ${severity}: ${why}`, { from, to: severity, why });
  }

  setStatus(status: IncidentStatus, actor: AuditEvent['actor'], why: string): void {
    this.state.status = status;
    this.record('NOTE', actor, `Status → ${status}: ${why}`, { status, why });
  }

  addAffectedSystem(system: string): void {
    if (!this.state.affectedSystems.includes(system)) this.state.affectedSystems.push(system);
  }

  block(reason: string): void {
    this.state.blockedReason = reason;
    this.state.phase = 'BLOCKED';
    this.record('ESCALATED', 'orchestrator', `Blocked: ${reason}`, { reason });
  }

  // ───────────── evidence ─────────────

  addEvidence(producedBy: AgentId, input: Omit<Evidence, 'id' | 'recordedAt' | 'producedBy'>): Evidence {
    const ev: Evidence = { ...input, id: id('e'), producedBy, recordedAt: now() };
    this.state.evidence.push(ev);
    this.record('EVIDENCE_ADDED', producedBy, `[${ev.kind}] ${ev.claim}`, {
      evidenceId: ev.id,
      kind: ev.kind,
      source: ev.source,
      sourceType: ev.sourceType,
      ref: ev.ref,
      confidence: ev.confidence,
      mode: ev.mode,
    });
    // Wire the evidence into any hypothesis it speaks to.
    for (const hid of ev.supportsHypotheses ?? []) {
      const h = this.hypothesis(hid);
      if (h && !h.supportingEvidence.includes(ev.id)) h.supportingEvidence.push(ev.id);
    }
    for (const hid of ev.refutesHypotheses ?? []) {
      const h = this.hypothesis(hid);
      if (h && !h.refutingEvidence.includes(ev.id)) h.refutingEvidence.push(ev.id);
    }
    this.emit('change', this.state);
    return ev;
  }

  disputeEvidence(evidenceId: string, agent: AgentId, reason: string): void {
    const ev = this.state.evidence.find((e) => e.id === evidenceId);
    if (!ev) return;
    (ev.disputedBy ??= []).push({ agent, reason, at: now() });
    this.record('EVIDENCE_DISPUTED', agent, `Disputed ${evidenceId}: ${reason}`, { evidenceId, reason });
  }

  evidence(id: string): Evidence | undefined {
    return this.state.evidence.find((e) => e.id === id);
  }

  /** Facts only — used wherever an agent must not reason from another agent's inference. */
  facts(): Evidence[] {
    return this.state.evidence.filter((e) => e.kind === 'FACT' && !e.disputedBy?.length);
  }

  // ───────────── hypotheses ─────────────

  addHypothesis(createdBy: AgentId, statement: string, confidence = 0.3, requiredEvidence: Omit<EvidenceRequirement, 'id' | 'satisfied' | 'requestedAt'>[] = []): Hypothesis {
    const h: Hypothesis = {
      id: id('h'),
      statement,
      createdBy,
      createdAt: now(),
      status: 'OPEN',
      confidence,
      supportingEvidence: [],
      refutingEvidence: [],
      requiredEvidence: requiredEvidence.map((r) => ({ ...r, id: id('req'), satisfied: false, requestedAt: now() })),
      notes: [],
    };
    this.state.hypotheses.push(h);
    this.record('HYPOTHESIS_CREATED', createdBy, statement, { hypothesisId: h.id, confidence, gaps: h.requiredEvidence.length });
    return h;
  }

  hypothesis(hid: string): Hypothesis | undefined {
    return this.state.hypotheses.find((h) => h.id === hid);
  }

  updateHypothesis(hid: string, actor: AgentId, patch: Partial<Pick<Hypothesis, 'status' | 'confidence'>>, why: string): void {
    const h = this.hypothesis(hid);
    if (!h) return;
    Object.assign(h, patch);
    (h.notes ??= []).push(`${now()} ${actor}: ${why}`);
    this.record('HYPOTHESIS_UPDATED', actor, `${h.statement} → ${h.status} (${h.confidence.toFixed(2)}): ${why}`, {
      hypothesisId: hid,
      ...patch,
      why,
    });
  }

  addRequirement(hid: string, requestedBy: AgentId, description: string, assignTo: AgentId): EvidenceRequirement | undefined {
    const h = this.hypothesis(hid);
    if (!h) return undefined;
    const existing = h.requiredEvidence.find((r) => r.description === description);
    if (existing) return existing;
    const req: EvidenceRequirement = { id: id('req'), description, assignTo, satisfied: false, requestedBy, requestedAt: now() };
    h.requiredEvidence.push(req);
    this.record('REQUIREMENT_ADDED', requestedBy, `Evidence needed (${assignTo}): ${description}`, { hypothesisId: hid, requirementId: req.id, assignTo });
    return req;
  }

  satisfyRequirement(reqId: string, actor: AgentId, evidenceIds: string[], note: string): void {
    for (const h of this.state.hypotheses) {
      const req = h.requiredEvidence.find((r) => r.id === reqId);
      if (!req) continue;
      req.satisfied = true;
      req.satisfiedBy = evidenceIds;
      this.record('REQUIREMENT_SATISFIED', actor, `Closed evidence gap: ${req.description} — ${note}`, { requirementId: reqId, evidenceIds });
      return;
    }
  }

  /** Find a tracked evidence requirement by id, wherever it lives. */
  requirement(reqId: string): EvidenceRequirement | undefined {
    for (const h of this.state.hypotheses) {
      const req = h.requiredEvidence.find((r) => r.id === reqId);
      if (req) return req;
    }
    return undefined;
  }

  /** Open evidence gaps across all live hypotheses — the planner's primary work queue. */
  openRequirements(): { hypothesis: Hypothesis; req: EvidenceRequirement }[] {
    return this.state.hypotheses
      .filter((h) => h.status === 'OPEN' || h.status === 'SUPPORTED')
      .flatMap((h) => h.requiredEvidence.filter((r) => !r.satisfied).map((req) => ({ hypothesis: h, req })));
  }

  // ───────────── messages ─────────────

  postMessage(from: AgentId, msg: Omit<AgentMessage, 'id' | 'at' | 'from'>): AgentMessage {
    const m: AgentMessage = { ...msg, id: id('m'), from, at: now() };
    this.state.messages.push(m);
    this.record('MESSAGE_POSTED', from, `${m.type} → ${m.to}: ${m.subject}`, {
      messageId: m.id,
      type: m.type,
      to: m.to,
      refs: m.refs,
    });
    this.emit('message', m);
    return m;
  }

  resolveMessage(messageId: string, by: AgentId): void {
    const m = this.state.messages.find((x) => x.id === messageId);
    if (!m) return;
    m.resolved = true;
    m.resolvedBy = by;
    this.emit('change', this.state);
  }

  /** REQUEST/CHALLENGE messages nobody has answered yet. Drives dynamic delegation. */
  openRequests(): AgentMessage[] {
    return this.state.messages.filter((m) => (m.type === 'REQUEST' || m.type === 'CHALLENGE') && !m.resolved);
  }

  // ───────────── actions ─────────────

  proposeAction(input: Omit<ProposedAction, 'id' | 'proposedAt' | 'status' | 'guardianDecisions' | 'attempts' | 'idempotencyKey'>): ProposedAction {
    const action: ProposedAction = {
      ...input,
      id: id('a'),
      proposedAt: now(),
      status: 'PENDING_GUARDIAN',
      guardianDecisions: [],
      attempts: 0,
      idempotencyKey: fingerprint(input.actionClass, input.target, input.payload),
    };
    this.state.actions.push(action);
    if (action.supersedes) {
      const old = this.action(action.supersedes);
      if (old) {
        old.status = 'SUPERSEDED';
        old.supersededBy = action.id;
      }
    }
    this.record('ACTION_PROPOSED', action.proposedBy, `[${action.actionClass}] ${action.title}`, {
      actionId: action.id,
      actionClass: action.actionClass,
      risk: action.risk.level,
      evidenceCount: action.evidenceIds.length,
      supersedes: action.supersedes,
    });
    return action;
  }

  action(aid: string): ProposedAction | undefined {
    return this.state.actions.find((a) => a.id === aid);
  }

  setActionStatus(aid: string, status: ActionStatus, actor: AuditEvent['actor'], why: string): void {
    const a = this.action(aid);
    if (!a) return;
    a.status = status;
    this.record('NOTE', actor, `Action ${aid} → ${status}: ${why}`, { actionId: aid, status, why });
  }

  recordGuardianDecision(decision: GuardianDecision): void {
    const a = this.action(decision.actionId);
    if (!a) return;
    a.guardianDecisions.push(decision);
    a.status = decision.verdict === 'APPROVE' ? 'APPROVED' : decision.verdict === 'REJECT' ? 'REJECTED' : 'NEEDS_EVIDENCE';
    this.record('GUARDIAN_DECISION', 'guardian', `${decision.verdict} — ${a.title}`, {
      actionId: a.id,
      verdict: decision.verdict,
      reasons: decision.reasons,
      policyViolations: decision.policyViolations,
      requiredEvidence: decision.requiredEvidence,
      risk: decision.independentRisk.level,
      reasoningSource: decision.reasoningSource,
    });
    this.emit('guardian', decision);
  }

  recordActionResult(aid: string, result: ActionResult): void {
    const a = this.action(aid);
    if (!a) return;
    a.result = result;
    a.attempts += 1;
    a.status = result.ok ? 'EXECUTED' : 'FAILED';
    if (result.ok) this.executedIdempotencyKeys.add(a.idempotencyKey);
    this.record(result.ok ? 'ACTION_EXECUTED' : 'ACTION_FAILED', a.proposedBy, `${a.title} — ${result.summary}`, {
      actionId: aid,
      ok: result.ok,
      mode: result.mode,
      error: result.error,
    });
  }

  /** True if an identical action already executed successfully. Prevents duplicate side effects. */
  alreadyExecuted(action: ProposedAction): boolean {
    return this.executedIdempotencyKeys.has(action.idempotencyKey);
  }

  denyAuthorization(aid: string, reason: string): void {
    const a = this.action(aid);
    this.record('AUTHORIZATION_DENIED', 'system', `Authorization denied for ${a?.title ?? aid}: ${reason}`, { actionId: aid, reason });
    if (a) a.status = 'REJECTED';
  }

  // ───────────── tools ─────────────

  recordToolExecution(exec: ToolExecution): void {
    this.state.toolExecutions.push(exec);
    this.record('TOOL_EXECUTED', exec.agent, `${exec.provider}.${exec.tool} → ${exec.ok ? 'ok' : exec.error?.class ?? 'error'} (${exec.mode}, ${exec.attempts} attempt${exec.attempts === 1 ? '' : 's'})`, {
      toolId: exec.id,
      provider: exec.provider,
      tool: exec.tool,
      ok: exec.ok,
      mode: exec.mode,
      attempts: exec.attempts,
      durationMs: exec.durationMs,
      error: exec.error,
    });
    this.emit('change', this.state);
  }

  addExternalRef(ref: ExternalRef): void {
    const dup = this.state.externalRefs.find((r) => r.provider === ref.provider && r.kind === ref.kind && r.id === ref.id);
    if (dup) return;
    this.state.externalRefs.push(ref);
    this.record('EXTERNAL_REF', 'orchestrator', `${ref.provider} ${ref.kind} ${ref.id}${ref.url ? ` (${ref.url})` : ''}`, { ...ref } as Record<string, unknown>);
  }

  // ───────────── remediation / verification ─────────────

  addTestRun(run: TestRun): void {
    this.state.remediation.tests.push(run);
    this.record('TEST_RUN', run.runBy, `${run.command} → ${run.passed ? 'PASS' : 'FAIL'} (${run.total - run.failed}/${run.total}) [${run.mode}]`, {
      testId: run.id,
      passed: run.passed,
      failed: run.failed,
      total: run.total,
      exitCode: run.exitCode,
      mode: run.mode,
    });
  }

  addVerificationCheck(check: VerificationCheck, by: AgentId): void {
    this.state.verification.checks.push(check);
    this.state.verification.verifiedBy = by;
    this.state.verification.independent = this.state.verification.remediatedBy !== by;
    this.record('VERIFICATION_UPDATED', by, `${check.name}: ${check.passed === null ? 'INCONCLUSIVE' : check.passed ? 'PASS' : 'FAIL'} — ${check.detail}`, {
      checkId: check.id,
      category: check.category,
      passed: check.passed,
      mode: check.mode,
    });
  }

  // ───────────── agents & planner ─────────────

  agentStatus(agent: AgentId, state: IncidentState['agents'][string]['state'], task?: string): void {
    const cur = this.state.agents[agent] ?? { agent, state: 'IDLE', invocations: 0, findings: 0 };
    cur.state = state;
    cur.currentTask = task;
    cur.lastActiveAt = now();
    if (state === 'WORKING') cur.invocations += 1;
    this.state.agents[agent] = cur;
    this.emit('change', this.state);
  }

  countFinding(agent: AgentId): void {
    const cur = this.state.agents[agent];
    if (cur) cur.findings += 1;
  }

  recordPlannerDecision(decision: PlannerDecision): void {
    this.state.steps += 1;
    this.state.plannerLog.push({ ...decision, at: now(), step: this.state.steps });
    this.record('PLANNER_DECISION', 'orchestrator', `step ${this.state.steps}: ${decision.agent ?? 'STOP'} — ${decision.reason}`, {
      step: this.state.steps,
      agent: decision.agent,
      directive: decision.directive,
      reason: decision.reason,
      source: decision.source,
      considered: decision.considered,
    });
  }

  setIntegrations(statuses: IntegrationStatus[]): void {
    this.state.integrations = statuses;
    this.record('NOTE', 'system', `Integrations: ${statuses.map((s) => `${s.provider}=${s.mode}`).join(' ')}`, {
      integrations: statuses.map((s) => ({ provider: s.provider, mode: s.mode, implementation: s.implementation })),
    });
  }

  close(resolution: NonNullable<IncidentState['resolution']>): void {
    this.state.resolution = resolution;
    this.state.closedAt = now();
    this.state.phase = 'CLOSED';
    this.state.status = resolution.outcome === 'RESOLVED' ? 'RESOLVED' : resolution.outcome === 'MITIGATED' ? 'MITIGATED' : resolution.outcome === 'ESCALATED' ? 'ESCALATED' : 'OPEN';
    this.record('INCIDENT_CLOSED', 'incident-commander', `${resolution.outcome}: ${resolution.summary}`, { ...resolution } as Record<string, unknown>);
  }

  snapshot(): IncidentState {
    return structuredClone(this.state);
  }
}

export function createIncidentState(input: {
  incidentId?: string;
  scenarioId: string;
  title: string;
  severity: Severity;
  signal: IncidentState['signal'];
  affectedSystems?: string[];
  maxSteps?: number;
}): IncidentState {
  return {
    id: input.incidentId ?? id('INC'),
    scenarioId: input.scenarioId,
    title: input.title,
    severity: input.severity,
    status: 'OPEN',
    phase: 'TRIAGE',
    openedAt: now(),
    signal: input.signal,
    affectedSystems: input.affectedSystems ?? [],
    evidence: [],
    hypotheses: [],
    messages: [],
    actions: [],
    toolExecutions: [],
    externalRefs: [],
    audit: [],
    remediation: { status: 'NOT_STARTED', files: [], tests: [], attempts: 0, mode: 'UNAVAILABLE' },
    verification: { status: 'NOT_STARTED', independent: false, checks: [] },
    agents: {},
    plannerLog: [],
    integrations: [],
    steps: 0,
    maxSteps: input.maxSteps ?? 60,
  };
}
