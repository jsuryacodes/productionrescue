import { DEFAULT_POLICY } from '@/core/authz';
import type { RescueConfig } from '@/core/context';
import { fingerprint, now } from '@/core/ids';
import { createIncidentState, IncidentStore } from '@/core/state';
import type { IncidentSignal, Severity } from '@/core/types';
import { buildProviders, faults } from '@/providers';
import {
  detectTestRunner,
  fetchBugIssues,
  fetchRepoFacts,
  parseFramesFromIssue,
  parseRepoRef,
  parseTestFailures,
  type ParsedFailure,
  type RepoFacts,
  type TestRunner,
} from '@/providers/live-repo';
import { LiveSignalProvider, type LiveSignalSource } from '@/providers/live-signal';
import type { Providers } from '@/providers/types';
import { exec, LocalCodeWorkspace } from '@/providers/workspace';
import type { CodeWorkspaceProvider } from '@/providers/types';
import type { SentryStackFrame } from '@/providers/types';
import { log } from '@/core/logger';

const logger = log.scope('live');

/**
 * Intake for a real repository.
 *
 * Everything here runs before the agents start, because the agents need an incident and an
 * arbitrary repository does not come with one. Intake finds a real problem — a genuinely
 * failing test, or a genuinely filed bug report — or it reports honestly that it could not
 * find one. It never manufactures an incident to have something to demonstrate.
 */

export type IntakeStage =
  | 'resolving'
  | 'cloning'
  | 'detecting'
  | 'installing'
  | 'testing'
  | 'reading-issues'
  | 'ready'
  | 'no-incident'
  | 'failed';

export interface IntakeProgress {
  stage: IntakeStage;
  message: string;
  detail?: string;
}

export interface LiveIntakeOptions {
  repo: string;
  /** How the incident should be found. `auto` runs the tests, then falls back to issues. */
  signal?: 'auto' | 'tests' | 'issues';
  /** Specific issue to investigate, when the operator has picked one. */
  issueNumber?: number;
  githubToken?: string;
  reportTo?: string[];
  allowRemediation?: boolean;
  maxSteps?: number;
  onProgress?: (progress: IntakeProgress) => void;
}

export interface LiveIntakeResult {
  ok: true;
  store: IncidentStore;
  providers: Providers;
  config: RescueConfig;
  repo: RepoFacts;
  source: LiveSignalSource;
  runner: TestRunner;
}

export interface LiveIntakeRefusal {
  ok: false;
  stage: IntakeStage;
  /** Written for the operator, not the log. */
  reason: string;
  detail?: string;
  repo?: RepoFacts;
}

const INSTALL_TIMEOUT_MS = Number(process.env.RESCUE_INSTALL_TIMEOUT_MS ?? 180_000);
const TEST_TIMEOUT_MS = Number(process.env.RESCUE_TEST_TIMEOUT_MS ?? 120_000);

export async function intakeLiveRepo(opts: LiveIntakeOptions): Promise<LiveIntakeResult | LiveIntakeRefusal> {
  const report = (stage: IntakeStage, message: string, detail?: string) => {
    logger.info(`${stage}: ${message}`, detail ? { detail } : undefined);
    opts.onProgress?.({ stage, message, detail });
  };

  // ── resolve ──────────────────────────────────────────────────────────────
  report('resolving', 'Resolving the repository');
  let repo: RepoFacts;
  try {
    const ref = parseRepoRef(opts.repo);
    repo = await fetchRepoFacts(ref, opts.githubToken);
  } catch (err) {
    return { ok: false, stage: 'resolving', reason: err instanceof Error ? err.message : String(err) };
  }

  if (repo.archived) {
    return { ok: false, stage: 'resolving', reason: `${repo.ref.full} is archived. There is nothing to fix in a read-only repository.`, repo };
  }
  if (repo.size > 400_000) {
    return { ok: false, stage: 'resolving', reason: `${repo.ref.full} is ${Math.round(repo.size / 1024)} MB. Repositories above ~400 MB are refused so an investigation cannot exhaust the machine.`, repo };
  }

  // ── clone ────────────────────────────────────────────────────────────────
  report('cloning', `Fetching ${repo.ref.full}`, `default branch ${repo.defaultBranch}`);
  // buildProviders picks a git-backed or API-backed workspace based on what this runtime has.
  const workspace = buildProviders({ cloneUrl: `${repo.ref.url}.git` }).workspace;
  let dir: string;
  try {
    const prepared = await workspace.prepare({ repo: repo.ref.full, baseBranch: repo.defaultBranch });
    dir = prepared.dir;
  } catch (err) {
    return { ok: false, stage: 'cloning', reason: `Could not clone ${repo.ref.full}: ${err instanceof Error ? err.message : String(err)}`, repo };
  }

  const commits = await recentCommits(workspace, dir, repo.ref.full, opts.githubToken);

  // ── decide how to find the incident ──────────────────────────────────────
  const mode = opts.signal ?? 'auto';
  let source: LiveSignalSource | null = null;
  let runner: TestRunner = { kind: 'none', command: null, needsInstall: false, why: 'not attempted' };
  let testNote: string | undefined;

  if (mode === 'tests' || mode === 'auto') {
    report('detecting', 'Working out how to run this project’s tests');
    const manifests = await readManifests(workspace);
    const present = await workspace.listFiles().catch(() => []);
    runner = detectTestRunner(manifests, present);

    if (runner.command === null) {
      testNote = runner.kind === 'none' ? runner.why : undefined;
      report('detecting', 'No runnable test suite found', testNote);
    } else {
      if (runner.needsInstall) {
        report('installing', 'Installing dependencies so the tests can run', 'this is the slow part');
        const install = await installDependencies(workspace, runner);
        if (!install.ok) {
          testNote = `dependency installation failed: ${install.detail}`;
          report('installing', 'Dependency installation failed', install.detail);
        }
      }

      if (!testNote) {
        report('testing', `Running ${runner.command}`);
        const result = await workspace.run(...splitCommand(runner.command)).catch((err) => ({
          command: runner.command!, exitCode: null, stdout: '', stderr: String(err), durationMs: 0, timedOut: false,
        }));

        if (result.exitCode === 0) {
          testNote = `the test suite passes (\`${runner.command}\` exited 0)`;
          report('testing', 'The test suite passes — nothing is broken here', testNote);
        } else {
          const failures = parseTestFailures(result.stdout, result.stderr, dir);
          if (failures.length === 0) {
            testNote = `\`${runner.command}\` exited ${result.exitCode} but no individual test failure could be parsed from its output`;
            report('testing', 'Tests failed but the output could not be parsed', testNote);
          } else {
            // Prefer a failure that names a file in this repository — those are diagnosable.
            const normalised = await Promise.all(
              failures.map(async (f) => ({ ...f, frames: await normaliseFrames(f.frames, workspace) })),
            );
            const withFrames = normalised.find((f) => f.frames.some((fr) => fr.inApp)) ?? normalised[0]!;
            report('testing', `${failures.length} failing test(s) found`, withFrames.message.slice(0, 160));
            source = { kind: 'test-failure', failure: withFrames, allFailures: normalised, command: runner.command, exitCode: result.exitCode, output: `${result.stdout}\n${result.stderr}`.slice(-20_000) };
          }
        }
      }
    }
  }

  if (!source && (mode === 'issues' || mode === 'auto')) {
    report('reading-issues', 'Reading open issues for a reported defect');
    try {
      const issues = await fetchBugIssues(repo.ref, opts.githubToken);
      const chosen = opts.issueNumber ? issues.find((i) => i.number === opts.issueNumber) : issues[0];
      if (chosen) {
        const paths = await workspace.listFiles().catch(() => []);
        const { frames, errorLine } = parseFramesFromIssue(chosen.body, paths);
        const resolved = await normaliseFrames(frames, workspace);
        const grounded = resolved.filter((f) => f.inApp).length;
        report('reading-issues', `Investigating issue #${chosen.number}`, `${chosen.title.slice(0, 90)} — ${grounded}/${resolved.length} reported frames resolve to files in this repository`);
        source = { kind: 'github-issue', issue: chosen, others: issues.filter((i) => i.number !== chosen.number).slice(0, 3), frames: resolved, errorLine };
      } else if (opts.issueNumber) {
        return { ok: false, stage: 'reading-issues', reason: `Issue #${opts.issueNumber} is not an open issue on ${repo.ref.full}.`, repo };
      }
    } catch (err) {
      report('reading-issues', 'Could not read issues', err instanceof Error ? err.message : String(err));
    }
  }

  if (!source) {
    return {
      ok: false,
      stage: 'no-incident',
      reason: `No incident found in ${repo.ref.full}.`,
      detail: [
        testNote ? `Tests: ${testNote}.` : 'Tests: not run.',
        'Issues: no open report that looks like a defect.',
        'Refusing to invent an incident so there is something to demonstrate.',
      ].join(' '),
      repo,
    };
  }

  // ── build the incident ───────────────────────────────────────────────────
  report('ready', 'Opening the incident');
  faults.reset();

  const signalProvider = new LiveSignalProvider(source, repo, commits);
  // Reuse the prepared workspace rather than fetching the repository a second time.
  const providers = buildProviders({ cloneUrl: `${repo.ref.url}.git`, workspace });
  const live: Providers = { ...providers, sentry: signalProvider };

  const signal = buildSignal(source, repo);
  const severity = deriveSeverity(source, repo);

  const state = createIncidentState({
    scenarioId: 'live-repo',
    title: incidentTitle(source, repo),
    severity,
    signal,
    affectedSystems: [repo.ref.full],
    maxSteps: opts.maxSteps ?? Number(process.env.RESCUE_MAX_STEPS ?? 60),
  });

  const config: RescueConfig = {
    scenarioId: 'live-repo',
    repo: repo.ref.full,
    baseBranch: repo.defaultBranch,
    sentryProject: repo.ref.full,
    sentryIssueId: signalProvider.signalId,
    slackChannel: process.env.SLACK_INCIDENT_CHANNEL ?? process.env.SLACK_INCIDENT_CHANNEL_NAME ?? `inc-${state.id.toLowerCase()}`,
    reportTo: opts.reportTo?.length ? opts.reportTo : (process.env.RESCUE_REPORT_TO ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    testCommand: runner.command ?? 'npm test',
    maxSteps: state.maxSteps,
    // Deliberately the deployment-wide allow-list: investigation is open to any public
    // repository, but opening a pull request is not.
    policy: DEFAULT_POLICY,
    allowRemediation: opts.allowRemediation ?? true,
  };

  return { ok: true, store: new IncidentStore(state), providers: live, config, repo, source, runner };
}

// ─────────────────────────── helpers ───────────────────────────

/**
 * Map reported stack frames onto this repository.
 *
 * A stack trace pasted into an issue carries the reporter's absolute paths
 * (`/srv/checkout-api/src/discount.js`), which mean nothing here. Worse, such a frame has no
 * source context, so every downstream agent that works from "the expression on the failing
 * line" has nothing to work with.
 *
 * This resolves each frame to a real path in the checkout by longest-suffix match and reads
 * the actual line out of the file. A frame that matches nothing in the repository is kept but
 * marked out-of-app, because "the reporter named a file we do not have" is itself a finding.
 */
async function normaliseFrames(frames: SentryStackFrame[], workspace: CodeWorkspaceProvider): Promise<SentryStackFrame[]> {
  const paths = await workspace.listFiles().catch(() => [] as string[]);
  const out: SentryStackFrame[] = [];

  for (const [index, frame] of frames.entries()) {
    const reported = frame.filename.replace(/\\/g, '/');
    const match = bestPathMatch(reported, paths);
    if (!match) {
      out.push({ ...frame, filename: reported, inApp: false });
      continue;
    }
    const source = await workspace.readFile(match).catch(() => null);
    if (!source) {
      out.push({ ...frame, filename: match, inApp: true });
      continue;
    }
    // Frames are ordered innermost-last, so the next frame is this one's callee.
    const callee = frames[index + 1]?.function;
    const anchored = anchorToCallSite(source, frame.lineno, callee);
    out.push({ ...frame, filename: match, lineno: anchored.lineno, contextLine: anchored.line || frame.contextLine, inApp: true });
  }
  return out;
}

/**
 * Find the line that actually contains the call, near the line that was reported.
 *
 * Line numbers in a pasted stack trace are routinely off by a line or two — the reporter is on
 * a different commit, or has local edits, or trimmed the paste. A human reading
 * "discount.js:26 calls formatMoney" looks at line 26, sees `};`, and glances up two lines.
 * Without this, every downstream agent reasons about the wrong expression and the
 * investigation dies for a reason that has nothing to do with the defect.
 */
function anchorToCallSite(source: string, reportedLine: number, calleeFunction?: string): { lineno: number; line: string } {
  const lines = source.split('\n');
  const at = (n: number) => (lines[n - 1] ?? '').trim();
  const reported = at(reportedLine);

  if (!calleeFunction) return { lineno: reportedLine, line: reported };

  const callPattern = new RegExp(`\\b${calleeFunction.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\(`);
  if (callPattern.test(reported)) return { lineno: reportedLine, line: reported };

  // Widening search around the reported line: nearest match wins.
  for (let distance = 1; distance <= 6; distance++) {
    for (const candidate of [reportedLine - distance, reportedLine + distance]) {
      if (candidate < 1 || candidate > lines.length) continue;
      if (callPattern.test(at(candidate))) return { lineno: candidate, line: at(candidate) };
    }
  }

  // Otherwise: the whole file, but only if the call site is unambiguous.
  const everywhere = lines
    .map((line, i) => ({ lineno: i + 1, line: line.trim() }))
    .filter((c) => callPattern.test(c.line) && !/^(function|const|let|var|import|export|\*|\/\/)/.test(c.line));
  if (everywhere.length === 1) return everywhere[0]!;

  return { lineno: reportedLine, line: reported };
}

/** Longest suffix of the reported path that is a real file here. */
function bestPathMatch(reported: string, paths: string[]): string | undefined {
  if (paths.includes(reported)) return reported;
  const segments = reported.split('/').filter(Boolean);
  for (let i = 0; i < segments.length; i++) {
    const candidate = segments.slice(i).join('/');
    const exact = paths.find((p) => p === candidate);
    if (exact) return exact;
    const suffix = paths.filter((p) => p.endsWith(`/${candidate}`));
    if (suffix.length === 1) return suffix[0];
  }
  return undefined;
}

async function readManifests(workspace: CodeWorkspaceProvider): Promise<Record<string, string>> {
  const wanted = ['package.json', 'pyproject.toml', 'setup.py', 'go.mod', 'Makefile'];
  const out: Record<string, string> = {};
  for (const file of wanted) {
    const content = await workspace.readFile(file).catch(() => null);
    if (content !== null) out[file] = content;
  }
  return out;
}

async function installDependencies(workspace: CodeWorkspaceProvider, runner: TestRunner): Promise<{ ok: boolean; detail: string }> {
  const attempts: string[][] =
    runner.kind === 'pytest'
      ? [['python3', '-m', 'pip', 'install', '-q', '-e', '.']]
      : [
          ['npm', 'ci', '--no-audit', '--no-fund', '--ignore-scripts'],
          ['npm', 'install', '--no-audit', '--no-fund', '--ignore-scripts'],
        ];

  for (const [bin, ...args] of attempts) {
    // `--ignore-scripts` matters: installing a stranger's dependencies must not run their
    // postinstall hooks on this machine.
    const result = await workspace.run(bin!, args, { timeoutMs: INSTALL_TIMEOUT_MS }).catch((err) => ({
      command: bin!, exitCode: null, stdout: '', stderr: String(err), durationMs: 0, timedOut: false,
    }));
    if (result.exitCode === 0) return { ok: true, detail: `${bin} ${args[0]} succeeded` };
    if (result.timedOut) return { ok: false, detail: `installation timed out after ${INSTALL_TIMEOUT_MS / 1000}s` };
  }
  return { ok: false, detail: 'npm ci and npm install both failed' };
}

function splitCommand(command: string): [string, string[], { timeoutMs: number }] {
  const parts = command.split(' ').filter(Boolean);
  return [parts[0]!, parts.slice(1), { timeoutMs: TEST_TIMEOUT_MS }];
}

async function recentCommits(
  workspace: CodeWorkspaceProvider,
  dir: string,
  repo: string,
  token?: string,
): Promise<{ sha: string; message: string; date: string }[]> {
  // Prefer local git when the runtime has it; otherwise ask GitHub.
  if (workspace instanceof LocalCodeWorkspace) {
    const out = await exec('git', ['log', '-n20', '--format=%H%x1f%s%x1f%aI'], dir);
    if (out.exitCode === 0) {
      return out.stdout
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const [sha, message, date] = line.split('\u001f');
          return { sha: sha ?? '', message: message ?? '', date: date ?? '' };
        })
        .filter((c) => c.sha);
    }
  }

  const res = await fetch(`https://api.github.com/repos/${repo}/commits?per_page=20`, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'production-rescue', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    signal: AbortSignal.timeout(20_000),
  }).catch(() => null);
  if (!res?.ok) return [];
  const raw = (await res.json()) as { sha: string; commit: { message: string; author?: { date?: string } } }[];
  return raw.map((c) => ({ sha: c.sha, message: c.commit.message.split('\n')[0] ?? '', date: c.commit.author?.date ?? '' }));
}

function incidentTitle(source: LiveSignalSource, repo: RepoFacts): string {
  return source.kind === 'test-failure'
    ? `${repo.ref.full}: ${source.failure.errorType} in ${source.failure.frames.at(-1)?.filename ?? source.failure.name}`
    : `${repo.ref.full}: ${source.issue.title}`.slice(0, 160);
}

function buildSignal(source: LiveSignalSource, repo: RepoFacts): IncidentSignal {
  if (source.kind === 'test-failure') {
    return {
      source: 'runtime',
      externalId: `TEST-${source.failure.name.replace(/[^A-Za-z0-9]+/g, '-').slice(0, 40)}`,
      title: `${source.failure.errorType}: ${source.failure.message}`.slice(0, 200),
      detail: `The repository's own test suite fails. \`${source.command}\` exited ${source.exitCode} with ${source.allFailures.length} failing test(s). Failing test: "${source.failure.name}". This is a real failure reproduced on this machine.`,
      receivedAt: now(),
      fingerprint: fingerprint(repo.ref.full, source.failure.name, source.failure.message),
    };
  }
  return {
    source: 'github',
    externalId: `ISSUE-${source.issue.number}`,
    title: source.issue.title,
    detail: `Open issue #${source.issue.number} on ${repo.ref.full}, filed by ${source.issue.author} on ${source.issue.createdAt.slice(0, 10)}${source.issue.labels.length ? ` and labelled ${source.issue.labels.join(', ')}` : ''}. ${source.frames.length ? `The report includes a stack trace naming ${source.frames.length} frame(s).` : 'The report contains no stack trace, so the failing code path has not been identified yet.'}`,
    receivedAt: now(),
    fingerprint: fingerprint(repo.ref.full, source.issue.number),
  };
}

/**
 * Severity from what the evidence supports. A failing test on a widely used project is more
 * serious than one on a personal project, and an unreproduced issue report is not a SEV1.
 */
function deriveSeverity(source: LiveSignalSource, repo: RepoFacts): Severity {
  if (source.kind === 'test-failure') {
    if (source.allFailures.length > 5) return 'SEV2';
    return repo.stars > 500 ? 'SEV2' : 'SEV3';
  }
  const urgent = source.issue.labels.some((l) => /critical|urgent|p0|security/i.test(l));
  if (urgent) return 'SEV2';
  return source.frames.length > 0 ? 'SEV3' : 'SEV4';
}
