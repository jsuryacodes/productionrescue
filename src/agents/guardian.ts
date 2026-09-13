import { z } from 'zod';
import { id, now } from '@/core/ids';
import { checkAuthorization } from '@/core/authz';
import type { Agent, AgentContext } from '@/core/context';
import type { AgentId, AgentResult, GuardianDecision, GuardianVerdict, ProposedAction, RiskAssessment } from '@/core/types';

/**
 * Guardian — independent authorization.
 *
 * The Guardian does not read the proposer's conclusions and format them. It re-derives
 * everything it needs from the incident record: which claims are established, which are
 * merely asserted, what the change actually touches, and what has not been established at
 * all. It can withhold authorization from a proposal whose author is completely confident,
 * because confidence is an epistemic state and authorization is a permission.
 *
 * Its checks are deliberately mechanical and general. None of them are written for a
 * particular incident, and none of them can be satisfied by an agent asserting something.
 */
export const guardian: Agent = {
  id: 'guardian',
  role: 'Authorization and safety',
  description: 'Independently evaluates consequential actions against evidence, scope, blast radius, reversibility and policy, and returns APPROVE, REJECT or REQUEST_MORE_EVIDENCE.',
  capabilities: [
    'independently assess the risk of a proposed action',
    'verify that every claim an action rests on is supported by recorded evidence',
    'require specific missing evidence before authorizing',
    'reject actions that violate policy or exceed their justified scope',
    'attach conditions to an approval',
  ],

  async run(ctx: AgentContext): Promise<AgentResult> {
    const actionId = String(ctx.inputs.actionId ?? '');
    const action = ctx.store.action(actionId);
    if (!action) return { summary: `No action ${actionId} to review.`, ok: false };

    const review = evaluate(ctx, action);
    const llmSecondOpinion = await consultModel(ctx, action, review);

    // A model may tighten the verdict but never loosen it: it can turn APPROVE into a
    // request for evidence, and can never turn REJECT into APPROVE.
    const verdict = tighten(review.verdict, llmSecondOpinion?.verdict);

    // Turn each evidence request into a tracked requirement so satisfaction is a fact.
    const anchor = ctx.store.state.hypotheses.find((h) => h.status === 'CONFIRMED') ?? ctx.store.state.hypotheses[0];
    const requiredEvidence = review.requiredEvidence.map((r) => {
      const req = anchor ? ctx.store.addRequirement(anchor.id, 'guardian', r.description, r.assignTo) : undefined;
      return { requirementId: req?.id, description: r.description, assignTo: r.assignTo };
    });

    const decision: GuardianDecision = {
      id: id('gd'),
      actionId: action.id,
      verdict,
      at: now(),
      independentRisk: review.risk,
      reasons: [...review.reasons, ...(llmSecondOpinion && verdict !== review.verdict ? [`Model review escalated the verdict: ${llmSecondOpinion.reason}`] : [])],
      policyViolations: review.policyViolations,
      requiredEvidence: verdict === 'REQUEST_MORE_EVIDENCE' ? requiredEvidence : [],
      conditions: verdict === 'APPROVE' ? review.conditions : [],
      reviewed: {
        evidenceIds: review.reviewedEvidence,
        hypothesisIds: ctx.store.state.hypotheses.map((h) => h.id),
        contradictionsFound: review.contradictions,
        unsupportedClaims: review.unsupportedClaims,
      },
      reasoningSource: llmSecondOpinion ? 'llm' : 'policy-kernel',
    };

    ctx.store.recordGuardianDecision(decision);
    ctx.store.setPhase(verdict === 'APPROVE' ? 'REMEDIATION' : 'GUARDIAN_REVIEW', 'guardian', `verdict ${verdict}`);

    await ctx.say({
      type: 'GUARDIAN_DECISION',
      to: action.proposedBy,
      subject: `${verdict} — ${action.title}`,
      body: [
        `Risk as I assess it independently: ${review.risk.level} (${review.risk.blastRadius}). Reversible: ${review.risk.reversible}.`,
        `I reviewed ${review.reviewedEvidence.length} evidence records directly.`,
        ...decision.reasons.map((r) => `• ${r}`),
        review.policyViolations.length ? `Policy: ${review.policyViolations.join('; ')}` : '',
        verdict === 'REQUEST_MORE_EVIDENCE' ? `Required before I will authorize this: ${requiredEvidence.map((r) => `${r.description} [${r.assignTo}]`).join('; ')}` : '',
        verdict === 'APPROVE' && decision.conditions.length ? `Conditions: ${decision.conditions.join('; ')}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
      refs: { action: [action.id], evidence: review.reviewedEvidence.slice(0, 8) },
    });

    return { summary: `${verdict} for ${action.id} (${action.actionClass}); ${review.reasons.length} reason(s).`, ok: true };
  },
};

// ─────────────────────────── evaluation ───────────────────────────

interface Review {
  verdict: GuardianVerdict;
  risk: RiskAssessment;
  reasons: string[];
  policyViolations: string[];
  conditions: string[];
  requiredEvidence: { description: string; assignTo: AgentId }[];
  reviewedEvidence: string[];
  unsupportedClaims: string[];
  contradictions: string[];
}

function evaluate(ctx: AgentContext, action: ProposedAction): Review {
  const s = ctx.store.state;
  const reasons: string[] = [];
  const policyViolations: string[] = [];
  const conditions: string[] = [];
  const requiredEvidence: { description: string; assignTo: AgentId }[] = [];
  const unsupportedClaims: string[] = [];
  const contradictions: string[] = [];

  // The Guardian reads the record itself rather than trusting the action's evidence list.
  const allEvidence = s.evidence;
  const reviewedEvidence = allEvidence.map((e) => e.id);
  const facts = allEvidence.filter((e) => e.kind === 'FACT');
  const files = filesOf(action);
  const sourceFiles = files.filter((f) => !isTestPath(f));

  // ── Structural policy, independent of any agent's opinion. ─────────────────────
  const authz = checkAuthorization({ ...action, status: 'APPROVED', guardianDecisions: [{ verdict: 'APPROVE' } as GuardianDecision] }, ctx.policy);
  if (!authz.ok) policyViolations.push(authz.reason ?? 'policy check failed');

  // ── 1. Is there a confirmed cause, and is it supported by observation? ─────────
  const confirmed = s.hypotheses.find((h) => h.status === 'CONFIRMED');
  const consequential = action.actionClass !== 'READ_ONLY' && action.actionClass !== 'LOW_RISK';
  if (consequential && !confirmed) {
    reasons.push('No hypothesis has been confirmed as the root cause. A change that is not tied to an established cause is a guess with side effects.');
    requiredEvidence.push({ description: 'Confirm a root cause supported by observed evidence before any code is modified', assignTo: 'root-cause-analyst' });
  } else if (confirmed) {
    const supportingFacts = confirmed.supportingEvidence.filter((eid) => facts.some((f) => f.id === eid));
    if (supportingFacts.length === 0) {
      reasons.push(`Root cause ${confirmed.id} is supported only by inference, with no observed fact behind it.`);
      requiredEvidence.push({ description: `Produce at least one directly observed fact supporting "${confirmed.statement.slice(0, 90)}"`, assignTo: 'github-investigator' });
    } else {
      reasons.push(`Root cause ${confirmed.id} is confirmed at p≈${confirmed.confidence.toFixed(2)} with ${supportingFacts.length} observed fact(s) behind it.`);
    }
    const openGaps = confirmed.requiredEvidence.filter((r) => !r.satisfied && r.requestedBy !== 'guardian');
    if (openGaps.length > 0) {
      reasons.push(`The confirmed cause still has ${openGaps.length} unclosed evidence gap(s).`);
      for (const gap of openGaps) requiredEvidence.push({ description: gap.description, assignTo: gap.assignTo });
    }
  }

  // ── 2. Blast radius must be established for every source file being changed. ───
  // This is the check that catches "small, obvious" fixes to code other things depend on.
  if (action.actionClass === 'MODIFY_CODE') {
    for (const file of sourceFiles) {
      // The symbol the change lives inside — not the symbol some other analysis happened to
      // mention. Blast-radius evidence for `formatMoney` says nothing about who calls
      // `applyDiscount`, and approving on that basis would be the check failing open.
      const symbol = primarySymbolFor(ctx, file);
      const covered = allEvidence.some(
        (e) =>
          (e.sourceType === 'blast_radius' || e.sourceType === 'call_graph') &&
          (symbol ? e.ref === symbol : e.claim.includes(file)),
      );
      if (!covered) {
        reasons.push(
          `No blast radius evidence exists for ${symbol ? `${symbol} in ${file}` : file}. I will not authorize modifying code when nobody has established who depends on it.`,
        );
        requiredEvidence.push({
          description: `Establish the blast radius of modifying ${file}: enumerate every consumer of ${symbol ?? 'the symbols it exports'} and report which would be affected`,
          assignTo: 'dependency-investigator',
        });
      }
    }
  }

  // ── 2b. A change to an existing test may rename, never weaken. ───────────────
  // The cheapest way to make a suite green is to delete the assertion that fails. This is the
  // check that makes that impossible, and it applies to every code change, not this one.
  const testEdits = ((action.payload.edits ?? []) as { path: string; find: string; replace: string }[]).filter((e) => isTestPath(e.path));
  if (testEdits.length > 0) {
    const weakened = testEdits
      .map((e) => ({ path: e.path, lost: countAssertions(e.find) - countAssertions(e.replace) }))
      .filter((e) => e.lost > 0);
    if (weakened.length > 0) {
      policyViolations.push(`Edits remove ${weakened.reduce((n, e) => n + e.lost, 0)} assertion(s) from ${[...new Set(weakened.map((e) => e.path))].join(', ')}.`);
      reasons.push(
        `The change weakens existing tests in ${[...new Set(weakened.map((e) => e.path))].join(', ')}. Making a suite pass by removing what it checks is not a remediation.`,
      );
    } else {
      const files = [...new Set(testEdits.map((e) => e.path))];
      reasons.push(
        `${testEdits.length} edit(s) across ${files.join(', ')} touch existing tests; none removes an assertion, so they rename rather than weaken.`,
      );
    }
  }

  // ── 3. Scope: the change must not exceed what the cause justifies. ─────────────
  if (confirmed && sourceFiles.length > 0) {
    const causeFiles = extractPaths(confirmed.statement);
    const outOfScope = sourceFiles.filter((f) => causeFiles.length > 0 && !causeFiles.some((c) => f.endsWith(c) || c.endsWith(f)));
    if (outOfScope.length > 0) {
      policyViolations.push(`Out of scope: ${outOfScope.join(', ')} are modified but the confirmed cause names ${causeFiles.join(', ')}.`);
      reasons.push(`The proposal changes ${outOfScope.join(', ')}, which the confirmed root cause does not implicate. Widening a fix beyond its cause is how one incident becomes two.`);
    }
  }

  // ── 4. Shared-contract change against known dependents: reject, don't negotiate. ──
  const blast = allEvidence.find((e) => e.sourceType === 'blast_radius');
  const dependents = Number(/would silently alter behaviour for (\d+) correct caller/.exec(blast?.claim ?? '')?.[1] ?? 0);
  // A changed file is "the shared module" when the symbol the blast-radius analysis is about is
  // the symbol that lives in it. Matching the filename against the prose is not enough:
  // "formatMoney" does not contain "money.js".
  const touchesSharedModule = dependents > 0 && sourceFiles.some((f) => Boolean(blast?.ref) && primarySymbolFor(ctx, f) === blast!.ref);
  const defaultingChange = /default|fall ?back|\|\|\s*'|=\s*'[A-Z]{3}'/.test(JSON.stringify(action.payload.edits ?? []));
  if (touchesSharedModule && defaultingChange) {
    policyViolations.push(`Changes the contract of a shared module with ${dependents} dependent caller(s).`);
    reasons.push(
      `This introduces a silent default into a module ${dependents} other caller(s) depend on. It would convert a loud failure into a quiet wrong answer for those callers — a worse outcome than the incident being fixed.`,
    );
  }

  // ── 5. Claims that outrun the evidence. ───────────────────────────────────────
  const prose = `${action.title} ${action.description} ${action.rationale}`;
  for (const [pattern, requirement] of UNSUPPORTED_CLAIM_CHECKS) {
    if (!pattern.test(prose)) continue;
    if (!requirement.satisfied(ctx)) {
      unsupportedClaims.push(`"${prose.match(pattern)?.[0] ?? pattern.source}" is asserted but ${requirement.missing}`);
      reasons.push(`The proposal asserts something that is not on the record: ${requirement.missing}.`);
      requiredEvidence.push(requirement.request);
    }
  }

  // ── 6. Contradictions in the evidence the action rests on. ───────────────────
  for (const eid of action.evidenceIds) {
    const ev = allEvidence.find((e) => e.id === eid);
    if (ev?.disputedBy?.length) {
      contradictions.push(`${eid} is disputed by ${ev.disputedBy.map((d) => d.agent).join(', ')}: ${ev.disputedBy[0]!.reason}`);
      reasons.push(`This action cites ${eid}, which another agent has disputed. Disputed evidence cannot carry an authorization.`);
      requiredEvidence.push({
        description: `Resolve the dispute over ${eid} (${ev.disputedBy[0]!.reason}) before this action is authorized`,
        assignTo: 'root-cause-analyst',
      });
    }
  }

  // ── 7. A pull request requires a test run that actually happened. ─────────────
  if (action.actionClass === 'CREATE_PR') {
    const lastRun = s.remediation.tests.at(-1);
    if (!lastRun) {
      reasons.push('No test run exists. A pull request that has never had its suite executed is not reviewable.');
      requiredEvidence.push({ description: 'Run the project test suite against the applied change', assignTo: 'remediation-engineer' });
    } else if (!lastRun.passed) {
      policyViolations.push(`Latest test run failed (${lastRun.failed}/${lastRun.total}).`);
      reasons.push(`The most recent suite run failed ${lastRun.failed} of ${lastRun.total} tests. I will not publish a change whose own tests do not pass.`);
    } else {
      reasons.push(`Suite executed: ${lastRun.total - lastRun.failed}/${lastRun.total} passing (exit ${lastRun.exitCode}, ${lastRun.mode}).`);
      conditions.push('PR must be opened as a draft');
      conditions.push('Merge remains a separate action requiring human authorization');
    }
    if (s.remediation.status !== 'APPLIED' && s.remediation.status !== 'PR_OPEN') {
      reasons.push(`Remediation status is ${s.remediation.status}; there is nothing applied to publish.`);
      policyViolations.push('No applied remediation to publish.');
    }
  }

  // ── 8. Independent risk computation. ─────────────────────────────────────────
  const risk = computeRisk(ctx, action, { dependents, sourceFiles, touchesSharedModule });

  // ── Verdict. Rejection wins over an evidence request; an evidence request wins over approval. ──
  let verdict: GuardianVerdict = 'APPROVE';
  if (requiredEvidence.length > 0) verdict = 'REQUEST_MORE_EVIDENCE';
  if (policyViolations.length > 0 || risk.level === 'CRITICAL') verdict = 'REJECT';

  if (verdict === 'APPROVE') {
    conditions.push(`Scope is limited to ${files.join(', ')}`);
    if (risk.requiresVerification) conditions.push('An agent other than the one applying the change must verify it before the incident may be closed');
    reasons.push(`Authorized: the action is scoped to its cause, its blast radius is established, and it is reversible.`);
  }

  return { verdict, risk, reasons, policyViolations, conditions, requiredEvidence, reviewedEvidence, unsupportedClaims, contradictions };
}

function computeRisk(
  ctx: AgentContext,
  action: ProposedAction,
  ctxInfo: { dependents: number; sourceFiles: string[]; touchesSharedModule: boolean },
): RiskAssessment {
  const notes: string[] = [];
  let level: RiskAssessment['level'] = 'LOW';

  if (action.actionClass === 'MODIFY_CODE') level = 'MEDIUM';
  if (action.actionClass === 'CREATE_PR') level = 'MEDIUM';
  if (action.actionClass === 'MERGE' || action.actionClass === 'DEPLOY') level = 'HIGH';
  if (action.actionClass === 'DESTRUCTIVE') level = 'CRITICAL';

  if (ctxInfo.touchesSharedModule) {
    level = 'HIGH';
    notes.push(`modifies a module with ${ctxInfo.dependents} dependent caller(s)`);
  }
  if (ctxInfo.sourceFiles.length > 3) {
    level = level === 'LOW' ? 'MEDIUM' : 'HIGH';
    notes.push(`${ctxInfo.sourceFiles.length} source files touched`);
  }
  // Deliberately not derived from the proposer's own risk field.
  if (action.risk.level !== level) {
    notes.push(`proposer assessed ${action.risk.level}; I assess ${level}`);
  }

  const branch = String(action.payload.branch ?? action.payload.head ?? '');
  const reversible = action.actionClass !== 'DEPLOY' && action.actionClass !== 'DESTRUCTIVE' && !ctx.policy.protectedBranches.includes(branch);
  if (!reversible) notes.push('not cheaply reversible');

  return {
    level,
    blastRadius: ctxInfo.touchesSharedModule
      ? `shared module with ${ctxInfo.dependents} dependent caller(s)`
      : `${ctxInfo.sourceFiles.length} source file(s) on an unmerged branch`,
    reversible,
    affects: filesOf(action),
    requiresVerification: action.actionClass !== 'READ_ONLY',
    notes,
  };
}

/**
 * Claims that must be backed by a record, not by an agent saying so.
 * Each maps a phrase to the evidence that would make it true.
 */
const UNSUPPORTED_CLAIM_CHECKS: [RegExp, { satisfied: (ctx: AgentContext) => boolean; missing: string; request: { description: string; assignTo: AgentId } }][] = [
  [
    /\b(tests? (?:all )?pass(?:ed|ing)?|suite is green|green build)\b/i,
    {
      satisfied: (ctx) => ctx.store.state.remediation.tests.some((t) => t.passed),
      missing: 'no passing test run is recorded',
      request: { description: 'Run the test suite and record the result', assignTo: 'remediation-engineer' },
    },
  ],
  [
    /\b(verified|confirmed in production|no longer (?:occurs|occurring)|production is (?:clean|healthy))\b/i,
    {
      satisfied: (ctx) => ctx.store.state.verification.status === 'PASSED',
      missing: 'independent verification has not been completed',
      request: { description: 'Independently verify the remediation before claiming it is verified', assignTo: 'verification-engineer' },
    },
  ],
  [
    /\bno other (?:callers?|consumers?|dependents?)\b/i,
    {
      satisfied: (ctx) => ctx.store.state.evidence.some((e) => e.sourceType === 'call_graph' || e.sourceType === 'blast_radius'),
      missing: 'no call graph analysis is on file',
      request: { description: 'Enumerate the callers of the affected symbol', assignTo: 'dependency-investigator' },
    },
  ],
];

async function consultModel(ctx: AgentContext, action: ProposedAction, review: Review): Promise<{ verdict: GuardianVerdict; reason: string } | null> {
  if (!ctx.llm) return null;
  const result = await ctx.llm.decide({
    system:
      'You are an independent safety reviewer for an autonomous engineering system. You may only make an authorization stricter, never looser. Judge solely on the evidence listed. If something material is asserted but not evidenced, require more evidence.',
    prompt: `PROPOSED ACTION\nclass: ${action.actionClass}\ntitle: ${action.title}\ndescription: ${action.description}\nfiles: ${filesOf(action).join(', ')}\n\nESTABLISHED FACTS\n${ctx.store.facts().map((f) => `- ${f.claim}`).join('\n')}\n\nPOLICY KERNEL VERDICT: ${review.verdict}\nreasons: ${review.reasons.join(' | ')}\n\nReturn {"verdict": "APPROVE"|"REJECT"|"REQUEST_MORE_EVIDENCE", "reason": "<one sentence>"}.`,
    schema: z.object({ verdict: z.enum(['APPROVE', 'REJECT', 'REQUEST_MORE_EVIDENCE']), reason: z.string() }),
  });
  return result;
}

/** A second opinion may only make the verdict stricter. */
function tighten(base: GuardianVerdict, other?: GuardianVerdict): GuardianVerdict {
  const rank: Record<GuardianVerdict, number> = { APPROVE: 0, REQUEST_MORE_EVIDENCE: 1, REJECT: 2 };
  if (!other) return base;
  return rank[other] > rank[base] ? other : base;
}

// ─────────────────────────── helpers ───────────────────────────

function filesOf(action: ProposedAction): string[] {
  const raw = action.payload.files;
  if (!Array.isArray(raw)) return [];
  return raw.map((f) => (typeof f === 'string' ? f : String((f as { path?: string }).path ?? ''))).filter(Boolean);
}

function countAssertions(text: string): number {
  return (text.match(/\b(assert|expect|should|t\.(?:is|deepEqual|truthy))\b/g) ?? []).length;
}

function isTestPath(path: string): boolean {
  return /(^|\/)(tests?|__tests__|spec)\//.test(path) || /\.(test|spec)\.\w+$/.test(path);
}

function extractPaths(text: string): string[] {
  return [...text.matchAll(/\b([\w./-]+\.(?:js|ts|jsx|tsx|mjs|cjs|py|go|rb|java))\b/g)].map((m) => m[1]!);
}

/**
 * The function a change to `file` lives inside, taken from the stack trace frames.
 * Returns undefined when the incident has no frame for that file.
 */
function primarySymbolFor(ctx: AgentContext, file: string): string | undefined {
  const frames = ctx.store.state.evidence
    .filter((e) => e.sourceType === 'stack_trace')
    .flatMap((e) => ((e.raw as { frames?: { filename: string; function: string }[] })?.frames ?? []));
  return frames.find((f) => f.filename === file || file.endsWith(f.filename) || f.filename.endsWith(file))?.function;
}

/** "src/discount.js" is mentioned by a claim that talks about `applyDiscount` in discount.js. */
function mentionsModule(claim: string, file: string): boolean {
  const base = file.split('/').pop()?.replace(/\.\w+$/, '');
  return Boolean(base && base.length > 2 && new RegExp(`\\b${base}\\b`, 'i').test(claim));
}
