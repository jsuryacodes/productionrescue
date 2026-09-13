/**
 * Production Rescue — shared domain model.
 *
 * Every agent reads and writes this vocabulary. Nothing here is provider-specific:
 * a provider failure, a Sentry event and a git commit all become the same kinds of
 * typed record so that reasoning happens over one uniform substrate.
 */

// ───────────────────────────── identity ─────────────────────────────

export const AGENT_IDS = [
  'incident-commander',
  'sentry-investigator',
  'github-investigator',
  'dependency-investigator',
  'root-cause-analyst',
  'remediation-engineer',
  'verification-engineer',
  'security-reviewer',
  'guardian',
  'linear-coordinator',
  'comms-agent',
] as const;
export type AgentId = (typeof AGENT_IDS)[number];

export type ProviderName = 'github' | 'sentry' | 'linear' | 'slack' | 'gmail' | 'runtime';

// ───────────────────────────── incident ─────────────────────────────

export type Severity = 'SEV1' | 'SEV2' | 'SEV3' | 'SEV4';

/**
 * Phases describe *where the incident is*, not a script to execute. The planner may
 * move between them in any order (verification failure sends us back to HYPOTHESIS).
 */
export type IncidentPhase =
  | 'TRIAGE'
  | 'INVESTIGATION'
  | 'HYPOTHESIS'
  | 'REMEDIATION_DESIGN'
  | 'GUARDIAN_REVIEW'
  | 'REMEDIATION'
  | 'VERIFICATION'
  | 'COMMUNICATION'
  | 'CLOSED'
  | 'ESCALATED'
  | 'BLOCKED';

export type IncidentStatus = 'OPEN' | 'MITIGATED' | 'RESOLVED' | 'ESCALATED' | 'ABANDONED';

/** How a result was produced. Never conflate these — judges and operators must be able to tell. */
export type ExecutionMode = 'REAL' | 'SIMULATED' | 'UNAVAILABLE' | 'FAILED';

// ───────────────────────────── evidence ─────────────────────────────

/**
 * Epistemic class of a statement. An agent that observed something says FACT; an agent
 * that concluded something says INFERENCE. Nothing may be promoted without new evidence.
 */
export type ClaimKind =
  | 'FACT'
  | 'INFERENCE'
  | 'HYPOTHESIS'
  | 'RECOMMENDATION'
  | 'ACTION'
  | 'VERIFICATION';

export interface Evidence {
  id: string;
  kind: ClaimKind;
  /** Human-readable assertion. Must be checkable against `ref`/`raw`. */
  claim: string;
  source: ProviderName | 'agent';
  /** e.g. 'error_event' | 'release' | 'commit' | 'file' | 'test_run' | 'static_analysis' */
  sourceType: string;
  producedBy: AgentId;
  /** Provider + tool that produced it, for provenance. */
  provider?: ProviderName;
  tool?: string;
  /** Stable external identifier the claim can be re-checked against (issue id, sha, path:line). */
  ref?: string;
  /** Raw payload excerpt. Kept small; full payloads live in the tool execution record. */
  raw?: unknown;
  /** 0..1 — how strongly the producing agent believes this. Never a substitute for authorization. */
  confidence: number;
  mode: ExecutionMode;
  observedAt?: string;
  recordedAt: string;
  supportsHypotheses?: string[];
  refutesHypotheses?: string[];
  /** Set when another agent has disputed this evidence. */
  disputedBy?: { agent: AgentId; reason: string; at: string }[];
}

// ───────────────────────────── hypotheses ─────────────────────────────

export type HypothesisStatus = 'OPEN' | 'SUPPORTED' | 'REFUTED' | 'CONFIRMED' | 'ABANDONED';

export interface Hypothesis {
  id: string;
  statement: string;
  createdBy: AgentId;
  createdAt: string;
  status: HypothesisStatus;
  confidence: number;
  supportingEvidence: string[];
  refutingEvidence: string[];
  /**
   * Named evidence gaps that must be closed before this hypothesis may be treated as a
   * root cause. The planner turns unmet requirements into investigation work — this is
   * the main mechanism by which evidence changes the next action.
   */
  requiredEvidence: EvidenceRequirement[];
  notes?: string[];
}

export interface EvidenceRequirement {
  id: string;
  description: string;
  /** Which agent is capable of closing this gap. */
  assignTo: AgentId;
  satisfiedBy?: string[];
  satisfied: boolean;
  requestedBy: AgentId;
  requestedAt: string;
}

// ───────────────────────── agent communication ─────────────────────────

export type MessageType =
  | 'FINDING'
  | 'REQUEST'
  | 'HYPOTHESIS'
  | 'CHALLENGE'
  | 'HANDOFF'
  | 'ACTION_PROPOSED'
  | 'ACTION_RESULT'
  | 'GUARDIAN_DECISION'
  | 'VERIFICATION'
  | 'STATUS'
  | 'ESCALATION';

export interface AgentMessage {
  id: string;
  type: MessageType;
  from: AgentId;
  to: AgentId | 'ALL';
  subject: string;
  body: string;
  at: string;
  refs?: {
    evidence?: string[];
    hypothesis?: string[];
    action?: string[];
    requirement?: string[];
  };
  /** Set once mirrored to Slack. Records whether the mirror was real or simulated. */
  slack?: { channel: string; ts: string; mode: ExecutionMode; permalink?: string };
  /** REQUEST messages stay open until an agent answers them; the planner scans for these. */
  resolved?: boolean;
  resolvedBy?: AgentId;
}

// ─────────────────────── actions & authorization ───────────────────────

/** Ordered by consequence. Policy is keyed on these, not on free-text intent. */
export const ACTION_CLASSES = [
  'READ_ONLY',
  'LOW_RISK',
  'MODIFY_CODE',
  'CREATE_PR',
  'MERGE',
  'DEPLOY',
  'DESTRUCTIVE',
] as const;
export type ActionClass = (typeof ACTION_CLASSES)[number];

export type ActionStatus =
  | 'DRAFT'
  | 'PENDING_GUARDIAN'
  | 'NEEDS_EVIDENCE'
  | 'APPROVED'
  | 'REJECTED'
  | 'EXECUTING'
  | 'EXECUTED'
  | 'FAILED'
  | 'SUPERSEDED';

export interface RiskAssessment {
  level: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
  blastRadius: string;
  reversible: boolean;
  /** Files/services/consumers the action can affect, as discovered by investigation. */
  affects: string[];
  requiresVerification: boolean;
  notes: string[];
}

export interface ProposedAction {
  id: string;
  actionClass: ActionClass;
  title: string;
  description: string;
  proposedBy: AgentId;
  proposedAt: string;
  target: { provider: ProviderName; resource: string; identifiers?: Record<string, string> };
  /** Structured, executable payload. The executor never re-derives intent from prose. */
  payload: Record<string, unknown>;
  rationale: string;
  evidenceIds: string[];
  hypothesisId?: string;
  /** Proposer's own risk view. The Guardian computes its own independently. */
  risk: RiskAssessment;
  status: ActionStatus;
  guardianDecisions: GuardianDecision[];
  /** Used to refuse duplicate execution of the same logical action. */
  idempotencyKey: string;
  attempts: number;
  result?: ActionResult;
  supersededBy?: string;
  /** Set when this proposal is a redesign prompted by Guardian feedback. */
  supersedes?: string;
}

export type GuardianVerdict = 'APPROVE' | 'REJECT' | 'REQUEST_MORE_EVIDENCE';

export interface GuardianDecision {
  id: string;
  actionId: string;
  verdict: GuardianVerdict;
  at: string;
  /** Guardian's own risk computation, derived from state — not copied from the proposer. */
  independentRisk: RiskAssessment;
  reasons: string[];
  policyViolations: string[];
  /**
   * For REQUEST_MORE_EVIDENCE: exactly what must be produced, and by whom. `requirementId`
   * points at a real tracked EvidenceRequirement so satisfaction is a fact, not a text match.
   */
  requiredEvidence: { requirementId?: string; description: string; assignTo: AgentId }[];
  /** For APPROVE: conditions the executor must honour. */
  conditions: string[];
  /** What the Guardian actually looked at, so its independence is auditable. */
  reviewed: {
    evidenceIds: string[];
    hypothesisIds: string[];
    contradictionsFound: string[];
    unsupportedClaims: string[];
  };
  reasoningSource: 'policy-kernel' | 'llm';
}

export interface ActionResult {
  ok: boolean;
  mode: ExecutionMode;
  summary: string;
  at: string;
  durationMs: number;
  data?: Record<string, unknown>;
  error?: StructuredError;
}

// ───────────────────────── tools & failures ─────────────────────────

export type ErrorClass =
  | 'AUTH'
  | 'PERMISSION'
  | 'TIMEOUT'
  | 'RATE_LIMIT'
  | 'MALFORMED_RESPONSE'
  | 'UNAVAILABLE'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'POLICY'
  | 'UNKNOWN';

export interface StructuredError {
  class: ErrorClass;
  message: string;
  provider?: ProviderName;
  retryable: boolean;
  detail?: string;
}

export interface ToolExecution {
  id: string;
  agent: AgentId;
  provider: ProviderName;
  tool: string;
  input: unknown;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  mode: ExecutionMode;
  ok: boolean;
  attempts: number;
  /** Each retry with its own error, so retry behaviour is inspectable. */
  attemptLog: { attempt: number; ok: boolean; ms: number; error?: StructuredError }[];
  outputSummary?: string;
  output?: unknown;
  error?: StructuredError;
}

// ───────────────────────── remediation & verification ─────────────────────────

export interface FileChange {
  path: string;
  changeType: 'modified' | 'added' | 'deleted';
  additions: number;
  deletions: number;
  diff: string;
}

export interface TestRun {
  id: string;
  command: string;
  cwd: string;
  at: string;
  durationMs: number;
  passed: boolean;
  total: number;
  failed: number;
  mode: ExecutionMode;
  runBy: AgentId;
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

export interface RemediationState {
  status:
    | 'NOT_STARTED'
    | 'DESIGNING'
    | 'AWAITING_AUTHORIZATION'
    | 'APPLYING'
    | 'APPLIED'
    | 'PR_OPEN'
    | 'FAILED'
    | 'REVERTED';
  repo?: string;
  baseBranch?: string;
  branch?: string;
  commitSha?: string;
  files: FileChange[];
  tests: TestRun[];
  pr?: { number: number; url: string; state: string; mode: ExecutionMode; draft?: boolean };
  /** Human summary written by the Remediation Engineer, restricted to what actually happened. */
  summary?: string;
  attempts: number;
  mode: ExecutionMode;
}

export interface VerificationState {
  status: 'NOT_STARTED' | 'IN_PROGRESS' | 'PASSED' | 'FAILED' | 'INCONCLUSIVE';
  /** Verification is performed by a different agent than the one that applied the fix. */
  verifiedBy?: AgentId;
  remediatedBy?: AgentId;
  independent: boolean;
  checks: VerificationCheck[];
  conclusion?: string;
  at?: string;
}

export interface VerificationCheck {
  id: string;
  name: string;
  description: string;
  /** What the check proves. Distinguishes "tests pass" from "root cause addressed". */
  category: 'TESTS' | 'REPRODUCTION' | 'ROOT_CAUSE_MATCH' | 'REGRESSION' | 'PRODUCTION_SIGNAL' | 'SCOPE';
  passed: boolean | null;
  mode: ExecutionMode;
  detail: string;
  evidenceIds: string[];
  at: string;
}

// ───────────────────────── external references ─────────────────────────

export interface ExternalRef {
  provider: ProviderName;
  kind: string;
  id: string;
  url?: string;
  title?: string;
  mode: ExecutionMode;
  at: string;
}

// ───────────────────────── audit ─────────────────────────

export type AuditEventType =
  | 'INCIDENT_OPENED'
  | 'PHASE_CHANGED'
  | 'SEVERITY_SET'
  | 'AGENT_DISPATCHED'
  | 'AGENT_COMPLETED'
  | 'AGENT_FAILED'
  | 'EVIDENCE_ADDED'
  | 'EVIDENCE_DISPUTED'
  | 'HYPOTHESIS_CREATED'
  | 'HYPOTHESIS_UPDATED'
  | 'MESSAGE_POSTED'
  | 'REQUIREMENT_ADDED'
  | 'REQUIREMENT_SATISFIED'
  | 'ACTION_PROPOSED'
  | 'GUARDIAN_DECISION'
  | 'AUTHORIZATION_DENIED'
  | 'ACTION_EXECUTED'
  | 'ACTION_FAILED'
  | 'TOOL_EXECUTED'
  | 'TEST_RUN'
  | 'VERIFICATION_UPDATED'
  | 'EXTERNAL_REF'
  | 'PLANNER_DECISION'
  | 'INCIDENT_CLOSED'
  | 'ESCALATED'
  | 'NOTE';

export interface AuditEvent {
  seq: number;
  id: string;
  at: string;
  type: AuditEventType;
  actor: AgentId | 'orchestrator' | 'system' | 'human';
  summary: string;
  data?: Record<string, unknown>;
}

// ───────────────────────── planner ─────────────────────────

export interface PlannerDecision {
  /** Null agent + done=true means the planner concluded no further work is useful. */
  agent: AgentId | null;
  directive: string;
  reason: string;
  /** Structured inputs handed to the agent (e.g. which requirement to close). */
  inputs?: Record<string, unknown>;
  done: boolean;
  /** Which reasoning layer chose this. Recorded so "is it really dynamic?" is answerable. */
  source: 'reasoning-kernel' | 'llm' | 'human';
  /** Candidate actions the planner considered and their scores — makes reasoning auditable. */
  considered?: { agent: AgentId; directive: string; score: number; why: string }[];
}

// ───────────────────────── incident state ─────────────────────────

export interface IntegrationStatus {
  provider: ProviderName;
  mode: ExecutionMode;
  implementation: 'real' | 'mock';
  detail: string;
  /** Env var names only — never values. */
  configuredVia: string[];
}

export interface IncidentSignal {
  /** The raw inbound signal that opened the incident (alert payload, Sentry issue id, etc). */
  source: ProviderName;
  externalId: string;
  title: string;
  detail: string;
  receivedAt: string;
  fingerprint: string;
}

export interface IncidentState {
  id: string;
  scenarioId: string;
  title: string;
  severity: Severity;
  status: IncidentStatus;
  phase: IncidentPhase;
  openedAt: string;
  closedAt?: string;
  signal: IncidentSignal;
  affectedSystems: string[];

  evidence: Evidence[];
  hypotheses: Hypothesis[];
  messages: AgentMessage[];
  actions: ProposedAction[];
  toolExecutions: ToolExecution[];
  externalRefs: ExternalRef[];
  audit: AuditEvent[];

  remediation: RemediationState;
  verification: VerificationState;

  /** Per-agent working status, for the command center. */
  agents: Record<string, AgentRuntimeStatus>;
  plannerLog: (PlannerDecision & { at: string; step: number })[];
  integrations: IntegrationStatus[];

  resolution?: {
    outcome: 'RESOLVED' | 'MITIGATED' | 'ESCALATED' | 'UNRESOLVED';
    rootCause?: string;
    rootCauseHypothesisId?: string;
    summary: string;
    at: string;
    verifiedIndependently: boolean;
  };

  /** Orchestration bookkeeping. */
  steps: number;
  maxSteps: number;
  /** Set when the loop must stop for human input. */
  blockedReason?: string;
}

export interface AgentRuntimeStatus {
  agent: AgentId;
  state: 'IDLE' | 'WORKING' | 'DONE' | 'FAILED' | 'BLOCKED';
  currentTask?: string;
  lastActiveAt?: string;
  invocations: number;
  findings: number;
}

// ───────────────────────── agent contract ─────────────────────────

export interface AgentResult {
  /** Short operator-facing summary of what the agent did. */
  summary: string;
  ok: boolean;
  /** Agents never mutate state directly for these — the runtime records them with provenance. */
  evidence?: Omit<Evidence, 'id' | 'recordedAt' | 'producedBy'>[];
  messages?: Omit<AgentMessage, 'id' | 'at' | 'from'>[];
  error?: StructuredError;
}
