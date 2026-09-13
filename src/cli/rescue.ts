import { writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { runIncident } from '@/core/orchestrator';
import type { AuditEvent, IncidentState } from '@/core/types';
import { buildScenario, listScenarios } from '@/scenarios';
import { intakeLiveRepo } from '@/scenarios/live';

/**
 * Run an incident from the command line and print the live transcript.
 * Used for the demo, for the gauntlet, and for debugging agent behaviour.
 */

const C = {
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  magenta: (s: string) => `\x1b[35m${s}\x1b[0m`,
  blue: (s: string) => `\x1b[34m${s}\x1b[0m`,
};

function arg(name: string, fallback?: string): string | undefined {
  const idx = process.argv.indexOf(`--${name}`);
  if (idx !== -1 && process.argv[idx + 1]) return process.argv[idx + 1];
  return fallback;
}

function render(event: AuditEvent): string | null {
  const t = event.at.slice(11, 19);
  switch (event.type) {
    case 'PLANNER_DECISION': {
      const d = event.data ?? {};
      return `\n${C.dim(t)} ${C.magenta('◆ PLAN')} step ${d.step} → ${C.bold(String(d.agent ?? 'STOP'))} ${C.dim(`[${d.source}]`)}\n        ${C.dim(String(d.reason ?? ''))}`;
    }
    case 'AGENT_DISPATCHED':
      return `${C.dim(t)} ${C.cyan('▸')} ${C.bold(String(event.data?.agent ?? event.actor))} ${C.dim(truncate(String(event.data?.directive ?? ''), 110))}`;
    case 'AGENT_COMPLETED':
      return `${C.dim(t)} ${C.green('✓')} ${event.actor}: ${event.summary}`;
    case 'AGENT_FAILED':
      return `${C.dim(t)} ${C.red('✗')} ${event.actor}: ${event.summary}`;
    case 'EVIDENCE_ADDED':
      return `${C.dim(t)}   ${C.dim('evidence')} ${C.blue(`[${event.data?.kind ?? ''}]`)} ${truncate(event.summary.replace(/^\[\w+\] /, ''), 130)} ${C.dim(`(${event.data?.mode})`)}`;
    case 'HYPOTHESIS_CREATED':
      return `${C.dim(t)}   ${C.yellow('hypothesis')} ${truncate(event.summary, 130)}`;
    case 'HYPOTHESIS_UPDATED':
      return `${C.dim(t)}   ${C.yellow('hypothesis')} ${truncate(event.summary, 130)}`;
    case 'MESSAGE_POSTED':
      return `${C.dim(t)}   ${C.cyan('slack')} ${event.summary}`;
    case 'ACTION_PROPOSED':
      return `${C.dim(t)} ${C.yellow('⚑ PROPOSED')} ${event.summary}`;
    case 'GUARDIAN_DECISION': {
      const verdict = String(event.data?.verdict ?? '');
      const colour = verdict === 'APPROVE' ? C.green : verdict === 'REJECT' ? C.red : C.yellow;
      return `${C.dim(t)} ${colour(`🛡 GUARDIAN ${verdict}`)} ${event.summary.replace(`${verdict} — `, '')}\n        ${C.dim((event.data?.reasons as string[] | undefined)?.join(' | ') ?? '')}`;
    }
    case 'AUTHORIZATION_DENIED':
      return `${C.dim(t)} ${C.red('⛔ AUTHZ DENIED')} ${event.summary}`;
    case 'TEST_RUN':
      return `${C.dim(t)}   ${event.summary.includes('PASS') ? C.green('tests') : C.red('tests')} ${event.summary}`;
    case 'ACTION_EXECUTED':
      return `${C.dim(t)} ${C.green('⚙ EXECUTED')} ${event.summary}`;
    case 'ACTION_FAILED':
      return `${C.dim(t)} ${C.red('⚙ FAILED')} ${event.summary}`;
    case 'VERIFICATION_UPDATED':
      return `${C.dim(t)}   ${event.summary.includes('PASS') ? C.green('verify') : event.summary.includes('FAIL') ? C.red('verify') : C.yellow('verify')} ${event.summary}`;
    case 'PHASE_CHANGED':
      return `${C.dim(t)} ${C.blue('◈ PHASE')} ${event.summary}`;
    case 'INCIDENT_CLOSED':
      return `\n${C.dim(t)} ${C.bold(C.green('■ CLOSED'))} ${event.summary}`;
    case 'ESCALATED':
      return `${C.dim(t)} ${C.red('▲ ESCALATED')} ${event.summary}`;
    case 'TOOL_EXECUTED':
      return process.env.RESCUE_VERBOSE === '1' ? `${C.dim(t)}     ${C.dim(`tool ${event.summary}`)}` : null;
    default:
      return process.env.RESCUE_VERBOSE === '1' ? `${C.dim(t)}     ${C.dim(event.summary)}` : null;
  }
}

/** The gh CLI's token, only when explicitly opted into. */
function ghToken(): string | undefined {
  if (process.env.RESCUE_USE_GH_CLI !== '1') return undefined;
  try {
    return require('node:child_process').execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || undefined;
  } catch {
    return undefined;
  }
}

function truncate(s: string, n: number): string {
  const flat = s.replace(/\s+/g, ' ');
  return flat.length <= n ? flat : `${flat.slice(0, n - 1)}…`;
}

function summary(state: IncidentState): string {
  const confirmed = state.hypotheses.find((h) => h.status === 'CONFIRMED');
  const guardianDecisions = state.actions.flatMap((a) => a.guardianDecisions);
  const failedTools = state.toolExecutions.filter((t) => !t.ok);
  return [
    '',
    C.bold('─'.repeat(78)),
    C.bold(`  ${state.id} — ${state.status} / ${state.phase}`),
    C.bold('─'.repeat(78)),
    `  Severity          ${state.severity}`,
    `  Root cause        ${confirmed ? truncate(confirmed.statement, 120) : C.yellow('not established')}`,
    `  Ruled out         ${state.hypotheses.filter((h) => h.status === 'REFUTED').length} of ${state.hypotheses.length} hypotheses`,
    `  Remediation       ${state.remediation.status}${state.remediation.branch ? ` on ${state.remediation.branch}` : ''}${state.remediation.commitSha ? ` @ ${state.remediation.commitSha.slice(0, 8)}` : ''}`,
    `  Files changed     ${state.remediation.files.map((f) => `${f.path} (+${f.additions}/-${f.deletions})`).join(', ') || 'none'}`,
    `  Tests             ${state.remediation.tests.map((t) => `${t.passed ? C.green(`${t.total - t.failed}/${t.total}`) : C.red(`${t.total - t.failed}/${t.total}`)}`).join('  ') || 'none run'}`,
    `  Pull request      ${state.remediation.pr ? `#${state.remediation.pr.number} ${state.remediation.pr.url} (${state.remediation.pr.mode})` : 'none'}`,
    `  Verification      ${state.verification.status}${state.verification.independent ? ' (independent)' : ''} — ${state.verification.checks.map((c) => `${c.passed === null ? '∅' : c.passed ? '✓' : '✗'}`).join('')}`,
    `  Guardian          ${guardianDecisions.map((d) => d.verdict).join(' → ') || 'no decisions'}`,
    `  Steps             ${state.steps} planner decisions, ${state.toolExecutions.length} tool calls (${failedTools.length} failed), ${state.messages.length} agent messages`,
    `  Evidence          ${state.evidence.length} records (${state.evidence.filter((e) => e.kind === 'FACT').length} facts)`,
    `  Integrations      ${state.integrations.map((i) => `${i.provider}=${i.mode}`).join('  ')}`,
    `  Outcome           ${state.resolution ? C.bold(state.resolution.outcome) : C.yellow('none')}`,
    state.resolution ? `  ${C.dim(truncate(state.resolution.summary, 300))}` : '',
    C.bold('─'.repeat(78)),
    '',
  ]
    .filter((l) => l !== '')
    .join('\n');
}

async function main(): Promise<void> {
  if (process.argv.includes('--list')) {
    for (const s of listScenarios()) {
      console.log(`${C.bold(s.id)}\n  ${s.description}\n  ${C.dim(`exercises: ${s.exercises.join('; ')}`)}\n`);
    }
    return;
  }

  const repoArg = arg('repo');
  let built: { store: import('@/core/state').IncidentStore; providers: import('@/providers/types').Providers; config: import('@/core/context').RescueConfig; headline: string; blurb: string };

  if (repoArg) {
    // Live mode: investigate a real repository rather than a bundled scenario.
    console.log(`\n${C.bold('Production Rescue')} — live investigation of ${C.cyan(repoArg)}\n`);
    const signal = (arg('signal', 'auto') as 'auto' | 'tests' | 'issues');
    const issueNumber = arg('issue') ? Number(arg('issue')) : undefined;
    const intake = await intakeLiveRepo({
      repo: repoArg,
      signal,
      issueNumber,
      githubToken: process.env.GITHUB_TOKEN ?? ghToken(),
      allowRemediation: !process.argv.includes('--investigate-only'),
      onProgress: (p) => console.log(`${C.dim(new Date().toISOString().slice(11, 19))} ${C.magenta('◆ INTAKE')} ${p.message}${p.detail ? C.dim(` — ${p.detail}`) : ''}`),
    });

    if (!intake.ok) {
      console.log(`\n${C.yellow('No incident opened.')} ${intake.reason}`);
      if (intake.detail) console.log(C.dim(intake.detail));
      process.exit(intake.stage === 'no-incident' ? 0 : 1);
    }

    built = {
      store: intake.store,
      providers: intake.providers,
      config: intake.config,
      headline: intake.store.state.title,
      blurb:
        intake.source.kind === 'test-failure'
          ? `Real failing test in ${intake.repo.ref.full}: "${intake.source.failure.name}"`
          : `Real open issue #${intake.source.issue.number} on ${intake.repo.ref.full}`,
    };
  } else {
    const scenarioId = arg('scenario', 'checkout-discount-regression')!;
    const scenario = await buildScenario(scenarioId, { forceMock: process.argv.includes('--mock') });
    built = { store: scenario.store, providers: scenario.providers, config: scenario.config, headline: scenario.scenario.name, blurb: scenario.scenario.description };
    console.log(`\n${C.bold('Production Rescue')} — ${built.headline}`);
  }

  console.log(C.dim(`${built.blurb}\n`));
  console.log(C.dim(`repo=${built.config.repo} signal=${built.config.sentryIssueId} channel=#${built.config.slackChannel} remediation=${built.config.allowRemediation ? 'allowed' : 'blocked by policy'}`));

  let lastSeq = 0;
  const flush = () => {
    for (const event of built.store.state.audit.slice(lastSeq)) {
      const line = render(event);
      if (line) console.log(line);
    }
    lastSeq = built.store.state.audit.length;
  };
  built.store.on('audit', flush);

  const started = Date.now();
  const state = await runIncident({ store: built.store, providers: built.providers, config: built.config });
  flush();

  console.log(summary(state));
  console.log(C.dim(`completed in ${((Date.now() - started) / 1000).toFixed(1)}s`));

  const out = arg('out');
  if (out) {
    await mkdir(path.dirname(path.resolve(out)), { recursive: true });
    await writeFile(path.resolve(out), JSON.stringify(state, null, 2), 'utf8');
    console.log(C.dim(`incident record written to ${out}`));
  }

  // Non-zero exit when the incident did not reach a defensible conclusion, so CI can gate on it.
  const ok = state.phase === 'CLOSED' || state.status === 'ESCALATED';
  process.exit(ok ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
