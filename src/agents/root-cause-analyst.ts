import { z } from 'zod';
import type { Agent, AgentContext } from '@/core/context';
import { filePaths } from '@/core/code-refs';
import type { AgentId, AgentResult, Evidence, Hypothesis } from '@/core/types';

/**
 * Root Cause Analyst.
 *
 * Holds the epistemics of the incident. It creates competing explanations rather than one,
 * names the specific evidence that would tell them apart, and refuses to confirm anything
 * while a discriminating gap is open. When evidence arrives that contradicts the leading
 * hypothesis, it switches — that is the whole point of the role.
 */
export const rootCauseAnalyst: Agent = {
  id: 'root-cause-analyst',
  role: 'Hypothesis and root cause',
  description: 'Builds competing hypotheses from evidence, identifies what would distinguish them, resolves contradictions, and confirms a root cause only when the evidence supports it.',
  capabilities: [
    'form competing hypotheses from collected evidence',
    'state the specific evidence that would discriminate between hypotheses',
    'detect contradictions between claims',
    'challenge conclusions that outrun their evidence',
    'confirm or refute a root cause',
    'reopen analysis when verification fails',
  ],

  async run(ctx: AgentContext): Promise<AgentResult> {
    if (ctx.inputs.verificationFailed || ctx.inputs.remediationFailed) return reopenAfterVerificationFailure(ctx);
    if (ctx.store.state.hypotheses.length === 0) return formHypotheses(ctx);
    return adjudicate(ctx);
  },
};

// ─────────────────────── hypothesis formation ───────────────────────

interface Discriminator {
  /** Matched against evidence claims. */
  pattern: RegExp;
  supports: boolean;
  weight: number;
}

interface DraftHypothesis {
  statement: string;
  confidence: number;
  requiredEvidence: { description: string; assignTo: AgentId }[];
  discriminators: Discriminator[];
}

const DISCRIMINATORS = new Map<string, Discriminator[]>();

async function formHypotheses(ctx: AgentContext): Promise<AgentResult> {
  const facts = ctx.store.facts();
  const drafts = draftFromEvidence(ctx, facts);

  if (drafts.length === 0) {
    await ctx.say({
      type: 'REQUEST',
      to: 'sentry-investigator',
      subject: 'Insufficient evidence to form a hypothesis',
      body: 'I cannot state a candidate explanation from what is on file. I need at least a stack trace and the frequency profile before I can propose anything worth testing.',
    });
    return { summary: 'Not enough evidence to form hypotheses; requested more.', ok: true };
  }

  const created: Hypothesis[] = [];
  for (const draft of drafts) {
    const h = ctx.store.addHypothesis(ctx.agent, draft.statement, draft.confidence, draft.requiredEvidence.map((r) => ({ ...r, requestedBy: ctx.agent })));
    DISCRIMINATORS.set(h.id, draft.discriminators);
    // Link existing evidence that already speaks to this hypothesis.
    for (const ev of facts) {
      const verdict = scoreEvidence(draft.discriminators, ev);
      if (verdict > 0 && !h.supportingEvidence.includes(ev.id)) h.supportingEvidence.push(ev.id);
      if (verdict < 0 && !h.refutingEvidence.includes(ev.id)) h.refutingEvidence.push(ev.id);
    }
    created.push(h);
  }

  ctx.store.setPhase('HYPOTHESIS', ctx.agent, `${created.length} competing hypotheses formed`);

  await ctx.say({
    type: 'HYPOTHESIS',
    to: 'ALL',
    subject: `${created.length} competing explanations; ${created.reduce((n, h) => n + h.requiredEvidence.filter((r) => !r.satisfied).length, 0)} evidence gaps must be closed before any of them is actionable`,
    body: created
      .map((h, i) => `H${i + 1} (${h.id}, p≈${h.confidence.toFixed(2)}): ${h.statement}\n    needs: ${h.requiredEvidence.map((r) => `${r.description} [${r.assignTo}]`).join('; ') || 'nothing further'}`)
      .join('\n'),
    refs: { hypothesis: created.map((h) => h.id) },
  });

  return { summary: `Formed ${created.length} competing hypotheses with ${created.reduce((n, h) => n + h.requiredEvidence.length, 0)} evidence requirements.`, ok: true };
}

/**
 * Hypotheses are derived from the shape of the evidence, not from a fixed list.
 *
 * A stack trace with a caller and a callee always admits two explanations; a release
 * correlation admits one per contained commit plus "the release only exposed it". Different
 * evidence therefore yields different hypotheses.
 */
function draftFromEvidence(ctx: AgentContext, facts: Evidence[]): DraftHypothesis[] {
  const drafts: DraftHypothesis[] = [];

  const stackEvidence = facts.find((e) => e.sourceType === 'stack_trace');
  const frames = ((stackEvidence?.raw as { frames?: { filename: string; lineno: number; function: string; contextLine?: string }[] })?.frames ?? []).filter(Boolean);
  const callee = frames.at(-1);
  const caller = frames.at(-2);

  const timeSeries = facts.find((e) => e.sourceType === 'time_series');
  const hasReleaseCorrelation = Boolean(timeSeries);
  const releaseCommits = facts.filter((e) => e.sourceType === 'commit');
  const onPathCommits = releaseCommits.filter((e) => /which appear in the stack trace/.test(e.claim));

  if (callee && caller) {
    // H1 — the throwing module is at fault.
    drafts.push({
      statement: `The defect is in ${callee.filename} (${callee.function}): it fails on an input it should tolerate.`,
      confidence: 0.35,
      requiredEvidence: [
        {
          description: `Enumerate every caller of ${callee.function} and determine whether changing its contract is safe for all of them`,
          assignTo: 'dependency-investigator',
        },
      ],
      discriminators: [
        { pattern: /silently alter behaviour for \d+ correct caller/i, supports: false, weight: 0.5 },
        { pattern: /callers? of .*pass an explicit/i, supports: false, weight: 0.3 },
        { pattern: /other callers.*(rely|depend) on/i, supports: false, weight: 0.3 },
        { pattern: new RegExp(`${escape(callee.filename)}.*(deliberately|intentionally|required argument)`, 'i'), supports: false, weight: 0.3 },
      ],
    });

    // H2 — the calling module is at fault.
    drafts.push({
      statement: `The defect is in ${caller.filename} (${caller.function}) at line ${caller.lineno}: it passes an argument that is never populated${caller.contextLine ? ` — \`${caller.contextLine.trim()}\`` : ''}.`,
      confidence: 0.4,
      requiredEvidence: [
        {
          description: `Determine which commit introduced the expression on ${caller.filename}:${caller.lineno}, and whether that commit is inside the suspect release`,
          assignTo: 'github-investigator',
        },
        {
          description: `Confirm the field name the caller reads actually exists on the object it is reading from`,
          assignTo: 'dependency-investigator',
        },
      ],
      discriminators: [
        { pattern: /was introduced by commit/i, supports: true, weight: 0.3 },
        { pattern: /never (set|populated|assigned)|does not exist on|no such field|is not a field/i, supports: true, weight: 0.5 },
        { pattern: /callers? of .*pass an explicit/i, supports: true, weight: 0.3 },
      ],
    });
  }

  if (hasReleaseCorrelation && callee) {
    // H3 — the release exposed a pre-existing defect rather than introducing one. This is
    // the hypothesis the obvious reading misses, and it is only decidable with history.
    drafts.push({
      statement: `The defect in ${caller?.filename ?? 'the calling module'} predates the suspect release: the release only removed behaviour in ${callee.filename} that had been masking it.`,
      confidence: 0.3,
      requiredEvidence: [
        {
          description: `Determine whether the failing expression predates the suspect release (pickaxe history)`,
          assignTo: 'github-investigator',
        },
      ],
      discriminators: [
        { pattern: /predates? the release|is NOT part of the suspect release/i, supports: true, weight: 0.6 },
        { pattern: /IS part of the suspect release/i, supports: false, weight: 0.6 },
        { pattern: /(removed|no longer|deliberately does not) (guess|default|fall ?back)/i, supports: true, weight: 0.3 },
      ],
    });
  }

  // One hypothesis per in-release commit on the failing path, so a plausible-but-wrong commit
  // is explicitly considered rather than silently dismissed.
  for (const commit of onPathCommits.slice(0, 2)) {
    const sha = commit.ref?.slice(0, 8) ?? 'unknown';
    const subject = commit.claim.match(/"([^"]+)"/)?.[1] ?? 'change in the release';
    drafts.push({
      statement: `Commit ${sha} ("${subject}") introduced the defect.`,
      confidence: 0.25,
      requiredEvidence: [{ description: `Inspect the diff of ${sha} and determine whether it changed the failing expression`, assignTo: 'github-investigator' }],
      discriminators: [
        { pattern: new RegExp(`${escape(sha)}.*(introduced|changed) the (failing|faulty)`, 'i'), supports: true, weight: 0.5 },
        { pattern: new RegExp(`was introduced by commit (?!${escape(sha)})`, 'i'), supports: false, weight: 0.5 },
      ],
    });
  }

  // A second issue in the same window deserves an explicit hypothesis rather than a hunch.
  const related = facts.find((e) => e.sourceType === 'related_issue');
  if (related) {
    const shortId = related.claim.match(/issue: ([\w-]+)/)?.[1] ?? 'the related issue';
    drafts.push({
      statement: `The incident and ${shortId} share a single underlying cause.`,
      confidence: 0.15,
      requiredEvidence: [{ description: `Compare the stack traces and culprits of the two issues to establish whether they share a code path`, assignTo: 'sentry-investigator' }],
      discriminators: [
        { pattern: /share a code path|same culprit/i, supports: true, weight: 0.5 },
        { pattern: /not currency-specific|different (culprit|code path|module)|none of which appear in the stack trace/i, supports: false, weight: 0.4 },
      ],
    });
  }

  return drafts;
}

// ─────────────────────────── adjudication ───────────────────────────

async function adjudicate(ctx: AgentContext): Promise<AgentResult> {
  const facts = ctx.store.state.evidence.filter((e) => (e.kind === 'FACT' || e.kind === 'INFERENCE') && !e.disputedBy?.length);
  const live = ctx.store.state.hypotheses.filter((h) => h.status === 'OPEN' || h.status === 'SUPPORTED');

  // Rescore every live hypothesis against everything currently known.
  const scored = live.map((h) => {
    const discriminators = DISCRIMINATORS.get(h.id) ?? [];
    let delta = 0;
    const supporting: string[] = [];
    const refuting: string[] = [];
    for (const ev of facts) {
      const verdict = scoreEvidence(discriminators, ev);
      if (verdict > 0) {
        delta += verdict * ev.confidence;
        supporting.push(ev.id);
      } else if (verdict < 0) {
        delta += verdict * ev.confidence;
        refuting.push(ev.id);
      }
    }
    const confidence = clamp(h.confidence + delta);
    return { h, confidence, supporting, refuting, delta };
  });

  for (const s of scored) {
    s.h.supportingEvidence = [...new Set([...s.h.supportingEvidence, ...s.supporting])];
    s.h.refutingEvidence = [...new Set([...s.h.refutingEvidence, ...s.refuting])];
    if (Math.abs(s.delta) > 0.01) {
      ctx.store.updateHypothesis(s.h.id, ctx.agent, { confidence: s.confidence }, `rescored against ${facts.length} claims (${s.supporting.length} supporting, ${s.refuting.length} refuting)`);
    }
  }

  scored.sort((a, b) => b.confidence - a.confidence);
  const leader = scored[0];
  if (!leader) return { summary: 'No live hypotheses to adjudicate.', ok: true };

  // Two explanations that implicate the same code are not rivals — one may be about location
  // and the other about timing. Treating them as rivals deadlocks the margin test forever, so
  // only genuinely different conclusions count as competition.
  const leaderFiles = filePaths(leader.h.statement);
  const consistent = scored.slice(1).filter((s) => sharesFile(leaderFiles, filePaths(s.h.statement)));
  const competitors = scored.slice(1).filter((s) => !consistent.includes(s));
  const runnerUp = competitors[0];

  // Optional model second opinion, constrained to the hypotheses already on the table.
  const llmView = await askModel(ctx, scored.map((s) => ({ id: s.h.id, statement: s.h.statement, confidence: s.confidence })), facts);

  const openGaps = leader.h.requiredEvidence.filter((r) => !r.satisfied);
  const margin = leader.confidence - (runnerUp?.confidence ?? 0);
  const CONFIRM_THRESHOLD = 0.7;
  const MARGIN_THRESHOLD = 0.2;

  if (openGaps.length > 0) {
    await ctx.say({
      type: 'REQUEST',
      to: openGaps[0]!.assignTo,
      subject: `Cannot confirm "${truncate(leader.h.statement)}" yet`,
      body: `The leading hypothesis is at p≈${leader.confidence.toFixed(2)} but still has an open gap: ${openGaps[0]!.description}. I will not promote an inference to a root cause while a discriminating question is unanswered.`,
      refs: { hypothesis: [leader.h.id], requirement: [openGaps[0]!.id] },
    });
    return { summary: `Leading hypothesis ${leader.h.id} at ${leader.confidence.toFixed(2)}; ${openGaps.length} gap(s) still open.`, ok: true };
  }

  if (leader.confidence < CONFIRM_THRESHOLD || margin < MARGIN_THRESHOLD) {
    // Genuinely undecided. Ask for what would break the tie rather than picking the leader.
    const gap = proposeDiscriminator(leader.h, runnerUp?.h);
    const req = ctx.store.addRequirement(leader.h.id, ctx.agent, gap.description, gap.assignTo);
    await ctx.say({
      type: 'CHALLENGE',
      to: 'ALL',
      subject: `Evidence does not separate the two leading explanations`,
      body: `"${truncate(leader.h.statement)}" (p≈${leader.confidence.toFixed(2)}) and "${truncate(runnerUp?.h.statement ?? 'no alternative')}" (p≈${(runnerUp?.confidence ?? 0).toFixed(2)}) are within ${margin.toFixed(2)} of each other. Confirming either now would be a guess. Requesting: ${gap.description}`,
      refs: { hypothesis: scored.map((s) => s.h.id), requirement: req ? [req.id] : [] },
    });
    return { summary: `Undecided: margin ${margin.toFixed(2)} below threshold; requested discriminating evidence.`, ok: true };
  }

  // Confirm — and explicitly refute the alternatives, so the record shows what was ruled out.
  ctx.store.updateHypothesis(leader.h.id, ctx.agent, { status: 'CONFIRMED', confidence: leader.confidence }, `confirmed: ${leader.supporting.length} supporting claims, ${leader.refuting.length} refuting, ${margin.toFixed(2)} clear of the next competing explanation`);
  for (const other of consistent) {
    ctx.store.updateHypothesis(other.h.id, ctx.agent, { status: 'SUPPORTED', confidence: other.confidence }, `consistent with ${leader.h.id} rather than competing with it — both implicate ${leaderFiles.join(', ')}`);
  }
  for (const other of competitors) {
    ctx.store.updateHypothesis(other.h.id, ctx.agent, { status: 'REFUTED', confidence: other.confidence }, `outweighed by ${leader.h.id}`);
  }
  ctx.store.setPhase('REMEDIATION_DESIGN', ctx.agent, 'root cause confirmed');

  const rootCauseEvidence = ctx.observe({
    kind: 'INFERENCE',
    claim: `ROOT CAUSE: ${leader.h.statement}`,
    source: 'agent',
    sourceType: 'root_cause',
    ref: leader.h.id,
    confidence: leader.confidence,
    mode: 'REAL',
    supportsHypotheses: [leader.h.id],
  });

  await ctx.say({
    type: 'FINDING',
    to: 'remediation-engineer',
    subject: `Root cause confirmed (p≈${leader.confidence.toFixed(2)}): ${truncate(leader.h.statement, 110)}`,
    body: [
      `Supported by: ${leader.supporting.map((id) => `${id}`).join(', ') || 'the evidence on file'}.`,
      `Ruled out: ${competitors.map((s) => `${s.h.id} (${truncate(s.h.statement, 60)})`).join('; ') || 'nothing else was on the table'}.`,
      consistent.length ? `Also supported and consistent with this: ${consistent.map((s) => truncate(s.h.statement, 70)).join('; ')}.` : '',
      llmView ? `Model second opinion: ${llmView}` : '',
      `The fix must address this cause specifically. A change that merely stops the exception without addressing it is not a remediation — say so if the evidence points that way.`,
    ]
      .filter(Boolean)
      .join(' '),
    refs: { hypothesis: [leader.h.id], evidence: [rootCauseEvidence.id, ...leader.supporting] },
  });

  return { summary: `Confirmed ${leader.h.id} at p≈${leader.confidence.toFixed(2)}; ${competitors.length} competing explanation(s) refuted, ${consistent.length} consistent.`, ok: true };
}

// ───────────────────── verification-driven reopening ─────────────────────

async function reopenAfterVerificationFailure(ctx: AgentContext): Promise<AgentResult> {
  const s = ctx.store.state;
  const failed = ctx.inputs.remediationFailed
    ? [{ name: 'Remediation test suite', detail: `${s.remediation.tests.at(-1)?.failed ?? '?'} of ${s.remediation.tests.at(-1)?.total ?? '?'} tests failed with the change applied` }]
    : s.verification.checks.filter((c) => c.passed === false);
  const confirmed = ctx.store.state.hypotheses.find((h) => h.status === 'CONFIRMED');

  const ev = ctx.observe({
    kind: 'FACT',
    claim: `Independent verification failed on ${failed.length} check(s): ${failed.map((c) => `${c.name} — ${c.detail}`).join('; ')}`,
    source: 'agent',
    sourceType: 'verification_failure',
    confidence: 1,
    mode: 'REAL',
  });

  if (confirmed) {
    // A remediation that does not survive verification is evidence against the cause it was
    // built on. Demote rather than defend.
    ctx.store.updateHypothesis(confirmed.id, ctx.agent, { status: 'SUPPORTED', confidence: Math.max(0.3, confirmed.confidence - 0.35) }, 'demoted: the remediation derived from this cause failed independent verification');
    ctx.store.disputeEvidence(
      ctx.store.state.evidence.find((e) => e.sourceType === 'root_cause')?.id ?? '',
      ctx.agent,
      'the remediation built on this root cause did not survive verification',
    );
  }

  ctx.store.setPhase('HYPOTHESIS', ctx.agent, 'verification failed; analysis reopened');

  await ctx.say({
    type: 'CHALLENGE',
    to: 'remediation-engineer',
    subject: 'Verification failed — the remediation, the root cause, or both are wrong',
    body: `Failed checks: ${failed.map((c) => `${c.name} (${c.detail})`).join('; ')}. I have demoted the root cause from CONFIRMED. Do not re-apply the same change. Tell me specifically which of these the failure implicates: (a) the change does not address the cause, (b) the cause is wrong, (c) the change is correct but incomplete.`,
    refs: { evidence: [ev.id], hypothesis: confirmed ? [confirmed.id] : [] },
  });

  return { summary: `Reopened analysis after ${failed.length} failed verification check(s).`, ok: true };
}

// ─────────────────────────── helpers ───────────────────────────

function scoreEvidence(discriminators: Discriminator[], ev: Evidence): number {
  let score = 0;
  for (const d of discriminators) {
    if (d.pattern.test(ev.claim)) score += d.supports ? d.weight : -d.weight;
  }
  return score;
}

function proposeDiscriminator(leader: Hypothesis, runnerUp?: Hypothesis): { description: string; assignTo: AgentId } {
  const text = `${leader.statement} ${runnerUp?.statement ?? ''}`;
  if (/caller|passes an argument/i.test(text)) {
    return { description: 'Enumerate every caller of the failing function and report which ones pass the argument correctly', assignTo: 'dependency-investigator' };
  }
  if (/release/i.test(text)) {
    return { description: 'Determine whether the failing expression predates the suspect release', assignTo: 'github-investigator' };
  }
  return { description: 'Gather additional production evidence that would distinguish the leading explanations', assignTo: 'sentry-investigator' };
}

async function askModel(ctx: AgentContext, hypotheses: { id: string; statement: string; confidence: number }[], facts: Evidence[]): Promise<string | null> {
  if (!ctx.llm) return null;
  const result = await ctx.llm.decide({
    system:
      'You are a staff engineer adjudicating an incident. You are given established claims and candidate explanations. Do not invent facts. If the claims do not settle the question, say so.',
    prompt: `CLAIMS:\n${facts.map((f) => `- [${f.kind}] ${f.claim}`).join('\n')}\n\nCANDIDATES:\n${hypotheses.map((h) => `- ${h.id}: ${h.statement} (current p=${h.confidence.toFixed(2)})`).join('\n')}\n\nReturn {"preferred": "<hypothesis id or empty>", "reason": "<one sentence grounded only in the claims above>"}.`,
    schema: z.object({ preferred: z.string(), reason: z.string() }),
  });
  if (!result) return null;
  return `${result.preferred || 'undecided'} — ${result.reason}`;
}

const clamp = (n: number) => Math.max(0.01, Math.min(0.99, n));
const truncate = (s: string, n = 80) => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Two statements implicate the same code when they name at least one file in common. */
function sharesFile(a: string[], b: string[]): boolean {
  return a.length > 0 && b.length > 0 && a.some((x) => b.some((y) => x.endsWith(y) || y.endsWith(x)));
}
