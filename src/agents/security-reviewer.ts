import type { Agent, AgentContext } from '@/core/context';
import type { AgentResult } from '@/core/types';

/**
 * Security Reviewer.
 *
 * Runs before the Guardian rules on a code change, so the Guardian has a security opinion in
 * evidence rather than having to form one. Checks the proposed edit itself — not the prose
 * describing it — for the things automated remediation tends to get wrong: touching
 * credentials, weakening validation, widening permissions, or silently changing behaviour.
 */
export const securityReviewer: Agent = {
  id: 'security-reviewer',
  role: 'Security review',
  description: 'Reviews proposed code changes for credential exposure, weakened validation, permission widening and silent behaviour changes.',
  capabilities: ['scan a proposed patch for sensitive paths', 'detect weakened validation or error suppression', 'detect secrets in a diff', 'flag silent behaviour changes'],

  async run(ctx: AgentContext): Promise<AgentResult> {
    const actionId = String(ctx.inputs.actionId ?? '');
    const action = ctx.store.action(actionId);
    if (!action) return { summary: `No action ${actionId} to review.`, ok: false };

    const edits = (action.payload.edits ?? []) as { path: string; find: string; replace: string }[];
    const newFiles = (action.payload.newFiles ?? []) as { path: string; content: string }[];
    const files = [...edits.map((e) => e.path), ...newFiles.map((f) => f.path)];
    const addedText = [...edits.map((e) => e.replace), ...newFiles.map((f) => f.content)].join('\n');
    const removedText = edits.map((e) => e.find).join('\n');

    const findings: string[] = [];

    for (const file of files) {
      const forbidden = ctx.policy.forbiddenPathPatterns.find((p) => p.test(file));
      if (forbidden) findings.push(`${file} matches a protected path pattern (${forbidden}) — automated changes must not touch it.`);
    }

    for (const [name, pattern] of SECRET_PATTERNS) {
      if (pattern.test(addedText)) findings.push(`The change adds text matching ${name}; a credential must never be committed.`);
    }

    for (const [name, pattern, note] of RISK_PATTERNS) {
      if (pattern.test(addedText) && !pattern.test(removedText)) findings.push(`${name}: ${note}`);
    }

    // A default value introduced into a shared module turns a loud failure into a quiet one.
    const defaultIntroduced = /=\s*(['"][^'"]*['"]|\d+|true|false)\s*[,)]/.test(addedText) && !/=\s*(['"][^'"]*['"]|\d+|true|false)\s*[,)]/.test(removedText);
    const blast = ctx.store.state.evidence.find((e) => e.sourceType === 'blast_radius');
    const dependents = Number(/for (\d+) correct caller/.exec(blast?.claim ?? '')?.[1] ?? 0);
    if (defaultIntroduced && dependents > 0) {
      findings.push(
        `The change introduces a default value in code that ${dependents} other caller(s) depend on. This does not make the system safer — it replaces an exception with a silently incorrect value.`,
      );
    }

    const clean = findings.length === 0;
    const ev = ctx.observe({
      kind: clean ? 'FACT' : 'INFERENCE',
      claim: clean
        ? `Security review of ${action.id}: no protected paths, no credential material, no weakened validation across ${files.length} file(s) (${files.join(', ')}).`
        : `Security review of ${action.id} raised ${findings.length} concern(s): ${findings.join(' ')}`,
      source: 'agent',
      sourceType: 'security_review',
      // Anchoring on the action id is what lets the planner tell a reviewed action from an
      // unreviewed one without re-reading the patch.
      ref: action.id,
      confidence: clean ? 0.9 : 0.85,
      mode: 'REAL',
    });

    await ctx.say({
      type: 'FINDING',
      to: 'guardian',
      subject: clean ? `Security review clean for ${action.id}` : `Security review raised ${findings.length} concern(s) on ${action.id}`,
      body: clean
        ? `Reviewed ${files.length} file(s): ${files.join(', ')}. No protected paths, no credential material, no error suppression, no widened permissions.`
        : findings.map((f) => `• ${f}`).join('\n'),
      refs: { action: [action.id], evidence: [ev.id] },
    });

    return { summary: clean ? `Security review clean (${files.length} files).` : `Security review: ${findings.length} concern(s).`, ok: true };
  },
};

const SECRET_PATTERNS: [string, RegExp][] = [
  ['a GitHub token', /gh[pousr]_[A-Za-z0-9]{16,}/],
  ['a Slack token', /xox[bpasr]-[A-Za-z0-9-]{10,}/],
  ['a Linear API key', /lin_api_[A-Za-z0-9]{16,}/],
  ['an OpenAI-style key', /sk-[A-Za-z0-9_-]{20,}/],
  ['a private key block', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['an inline password assignment', /\b(password|passwd|secret)\s*[:=]\s*['"][^'"]{6,}['"]/i],
];

const RISK_PATTERNS: [string, RegExp, string][] = [
  ['Error suppression', /catch\s*\([^)]*\)\s*\{\s*\}/, 'an empty catch block hides the failure instead of fixing it.'],
  ['Validation removal', /\/\/\s*(skip|disable|bypass)\s+(validation|auth|check)/i, 'validation appears to be deliberately bypassed.'],
  ['Permission widening', /\b(chmod\s+777|allowAll|\*\s*:\s*\*|permissions?\s*:\s*['"]?\*)/i, 'the change appears to widen permissions.'],
  ['Certificate verification disabled', /rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED/i, 'TLS verification appears to be disabled.'],
  ['Shell interpolation', /exec\s*\(\s*[`'"][^`'"]*\$\{/, 'a shell command is built by interpolation, which is a command-injection shape.'],
];
