import { ProviderError } from '@/core/resilience';
import type { SentryStackFrame } from './types';

/**
 * Live repository intake.
 *
 * Production Rescue was built around a Sentry alert, but an arbitrary public repository has no
 * Sentry project. This module answers the question "what is the incident, then?" from things
 * every repository actually has: a test suite that either passes or does not, and an issue
 * tracker.
 *
 * The important design decision is that whatever signal we find is normalised into the *same*
 * stack-frame shape a Sentry event produces. That is why the code investigator, the dependency
 * investigator, the analyst, the Guardian and the verifier all work unchanged on a repository
 * they have never seen: the evidence model, not the provider, is the integration point.
 */

export interface RepoRef {
  owner: string;
  name: string;
  full: string;
  url: string;
}

export interface RepoFacts {
  ref: RepoRef;
  defaultBranch: string;
  description: string | null;
  language: string | null;
  stars: number;
  pushedAt: string;
  isFork: boolean;
  archived: boolean;
  size: number;
  openIssues: number;
}

export interface RepoIssue {
  number: number;
  title: string;
  body: string;
  labels: string[];
  createdAt: string;
  url: string;
  author: string;
}

export type TestRunner =
  | { kind: 'node-test'; command: string; needsInstall: boolean }
  | { kind: 'npm'; command: string; needsInstall: boolean }
  | { kind: 'pytest'; command: string; needsInstall: boolean }
  | { kind: 'go'; command: string; needsInstall: boolean }
  | { kind: 'none'; command: null; needsInstall: false; why: string };

/** Accepts a URL, `owner/name`, or a `git@` remote. */
export function parseRepoRef(input: string): RepoRef {
  const trimmed = input.trim().replace(/\.git$/, '').replace(/\/+$/, '');
  const patterns = [
    /^https?:\/\/(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+)/i,
    /^git@github\.com:([\w.-]+)\/([\w.-]+)$/i,
    /^([\w.-]+)\/([\w.-]+)$/,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(trimmed);
    if (match?.[1] && match[2]) {
      const owner = match[1];
      const name = match[2];
      return { owner, name, full: `${owner}/${name}`, url: `https://github.com/${owner}/${name}` };
    }
  }
  throw new ProviderError('NOT_FOUND', `"${input}" is not a GitHub repository. Use a URL like https://github.com/owner/name.`, 'github');
}

async function gh<T>(path: string, token?: string): Promise<T> {
  const res = await fetch(`https://api.github.com${path}`, {
    headers: {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'production-rescue',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 404) throw new ProviderError('NOT_FOUND', `Repository or resource not found: ${path}. Is it public?`, 'github');
  if (res.status === 401) throw new ProviderError('AUTH', 'GitHub rejected the token', 'github');
  if (res.status === 403) {
    const remaining = res.headers.get('x-ratelimit-remaining');
    if (remaining === '0') {
      throw new ProviderError('RATE_LIMIT', 'GitHub API rate limit exhausted. Set GITHUB_TOKEN to raise it from 60/hour to 5000/hour.', 'github');
    }
    throw new ProviderError('PERMISSION', `GitHub forbade ${path}`, 'github');
  }
  if (!res.ok) throw new ProviderError('UNAVAILABLE', `GitHub ${res.status} for ${path}`, 'github');
  return (await res.json()) as T;
}

export async function fetchRepoFacts(ref: RepoRef, token?: string): Promise<RepoFacts> {
  const raw = await gh<{
    default_branch: string; description: string | null; language: string | null;
    stargazers_count: number; pushed_at: string; fork: boolean; archived: boolean;
    size: number; open_issues_count: number; private: boolean;
  }>(`/repos/${ref.full}`, token);

  if (raw.private) throw new ProviderError('PERMISSION', `${ref.full} is private. Production Rescue only investigates repositories it can legitimately read.`, 'github');

  return {
    ref,
    defaultBranch: raw.default_branch,
    description: raw.description,
    language: raw.language,
    stars: raw.stargazers_count,
    pushedAt: raw.pushed_at,
    isFork: raw.fork,
    archived: raw.archived,
    size: raw.size,
    openIssues: raw.open_issues_count,
  };
}

/** Open issues that read like defect reports, newest first. */
export async function fetchBugIssues(ref: RepoRef, token?: string, limit = 10): Promise<RepoIssue[]> {
  const raw = await gh<
    { number: number; title: string; body: string | null; labels: { name: string }[]; created_at: string; html_url: string; user: { login: string } | null; pull_request?: unknown }[]
  >(`/repos/${ref.full}/issues?state=open&sort=created&direction=desc&per_page=50`, token);

  const issues = raw
    .filter((i) => !i.pull_request) // the issues endpoint returns PRs too
    .map((i) => ({
      number: i.number,
      title: i.title,
      body: (i.body ?? '').slice(0, 6000),
      labels: i.labels.map((l) => l.name),
      createdAt: i.created_at,
      url: i.html_url,
      author: i.user?.login ?? 'unknown',
    }));

  const looksLikeDefect = (i: RepoIssue) =>
    i.labels.some((l) => /bug|defect|regression|crash|error|broken/i.test(l)) ||
    /\b(error|exception|crash|fails?|broken|regression|traceback|stack ?trace)\b/i.test(`${i.title} ${i.body}`);

  const ranked = [...issues.filter(looksLikeDefect), ...issues.filter((i) => !looksLikeDefect(i))];
  return ranked.slice(0, limit);
}

/**
 * Work out how to run this project's tests from its manifests.
 *
 * Deliberately conservative: it would rather report `none` with a reason than invent a command
 * that fails for reasons unrelated to the incident.
 */
export function detectTestRunner(files: Record<string, string>, present: string[]): TestRunner {
  const pkgRaw = files['package.json'];
  if (pkgRaw) {
    try {
      const pkg = JSON.parse(pkgRaw) as { scripts?: Record<string, string>; dependencies?: object; devDependencies?: object };
      const script = pkg.scripts?.test;
      const hasDeps = Object.keys(pkg.dependencies ?? {}).length + Object.keys(pkg.devDependencies ?? {}).length > 0;
      if (script && !/no test specified/i.test(script)) {
        // `node --test` with no dependencies runs straight away; anything else needs installing.
        const nodeNative = /^node\s+--test/.test(script) && !hasDeps;
        return nodeNative
          ? { kind: 'node-test', command: 'npm test', needsInstall: false }
          : { kind: 'npm', command: 'npm test', needsInstall: hasDeps };
      }
      if (present.some((p) => /^tests?\//.test(p) && /\.(test|spec)\.[cm]?jsx?$/.test(p))) {
        return { kind: 'node-test', command: 'node --test test/*.test.js', needsInstall: hasDeps };
      }
      return { kind: 'none', command: null, needsInstall: false, why: 'package.json defines no test script' };
    } catch {
      return { kind: 'none', command: null, needsInstall: false, why: 'package.json could not be parsed' };
    }
  }

  if (files['pyproject.toml'] || files['setup.py'] || present.some((p) => /^tests?\/.*\.py$/.test(p))) {
    return { kind: 'pytest', command: 'python3 -m pytest -q', needsInstall: true };
  }
  if (files['go.mod']) {
    return { kind: 'go', command: 'go test ./...', needsInstall: false };
  }
  return {
    kind: 'none',
    command: null,
    needsInstall: false,
    why: 'no recognised test configuration (looked for package.json, pyproject.toml, setup.py, go.mod)',
  };
}

// ─────────────────────── failure parsing ───────────────────────

export interface ParsedFailure {
  /** The test that failed, as the runner named it. */
  name: string;
  /** The error line, e.g. "TypeError: Cannot read properties of undefined (reading 'format')". */
  message: string;
  errorType: string;
  /** Normalised to the same shape a Sentry event produces, innermost last. */
  frames: SentryStackFrame[];
  raw: string;
}

const NOISE = /node_modules|internal\/|node:internal|<anonymous>|\/usr\/lib\/python|site-packages/;

/**
 * Pull structured failures out of a test runner's output.
 *
 * Supports node:test/TAP, Jest/Vitest and pytest. Returns an empty array rather than guessing
 * when it cannot parse — an unparsed failure is reported as raw output, never as a fabricated
 * stack trace.
 */
export function parseTestFailures(stdout: string, stderr: string, repoRoot: string): ParsedFailure[] {
  const combined = `${stdout}\n${stderr}`;
  const failures: ParsedFailure[] = [];
  const seen = new Set<string>();

  const push = (failure: ParsedFailure) => {
    const key = `${failure.name}|${failure.message}`;
    if (seen.has(key)) return;
    seen.add(key);
    failures.push(failure);
  };

  // node:test / TAP — "not ok 3 - name" followed by a YAML block with error + stack.
  const tapBlocks = combined.split(/^not ok \d+ - /m).slice(1);
  for (const block of tapBlocks) {
    const name = block.split('\n')[0]?.trim() ?? 'unnamed test';
    const errorLine = /^\s*(?:error|message):\s*(?:'([^']*)'|"([^"]*)"|(.*))$/m.exec(block);
    const message = (errorLine?.[1] ?? errorLine?.[2] ?? errorLine?.[3] ?? '').trim();
    const frames = parseFrames(block, repoRoot);
    if (message || frames.length) {
      push({ name, message: message || 'assertion failed', errorType: errorType(message), frames, raw: block.slice(0, 4000) });
    }
  }

  // Jest / Vitest — "● name" or "FAIL path > name", then an error and a stack.
  for (const match of combined.matchAll(/(?:●|✕|×)\s+(.+?)\n([\s\S]{0,2500}?)(?=\n(?:●|✕|×)\s|\n\s*$|$)/g)) {
    const name = match[1]!.trim();
    const body = match[2] ?? '';
    const errLine = /^\s*((?:\w*Error|AssertionError|Expected|expected)\b.*)$/m.exec(body);
    const message = errLine?.[1]?.trim() ?? '';
    const frames = parseFrames(body, repoRoot);
    if (message || frames.length) {
      push({ name, message: message || 'assertion failed', errorType: errorType(message), frames, raw: body.slice(0, 4000) });
    }
  }

  // pytest — "FAILED path::name - Message"
  for (const match of combined.matchAll(/^FAILED\s+(\S+?)\s*-\s*(.+)$/gm)) {
    push({ name: match[1]!, message: match[2]!.trim(), errorType: errorType(match[2]!), frames: parseFrames(combined, repoRoot), raw: match[0]! });
  }

  // Go — "--- FAIL: TestName"
  for (const match of combined.matchAll(/^--- FAIL: (\S+)([\s\S]{0,1200}?)(?=\n--- |\nFAIL|\nok |$)/gm)) {
    push({ name: match[1]!, message: (match[2] ?? '').trim().split('\n')[0] ?? 'test failed', errorType: 'TestFailure', frames: [], raw: (match[2] ?? '').slice(0, 2000) });
  }

  return failures;
}

/** Stack frames in the project's own code, innermost last to match Sentry's ordering. */
function parseFrames(text: string, repoRoot: string): SentryStackFrame[] {
  const frames: SentryStackFrame[] = [];

  // JavaScript: "at fn (/abs/path/file.js:10:5)" or "at /abs/path/file.js:10:5"
  for (const match of text.matchAll(/^\s*at\s+(?:(.+?)\s+\()?([^\s()]+?):(\d+):(\d+)\)?/gm)) {
    const fn = match[1]?.trim() ?? '<anonymous>';
    const file = match[2]!;
    if (NOISE.test(file)) continue;
    frames.push({
      filename: relativise(file, repoRoot),
      function: fn.replace(/^(async|new)\s+/, ''),
      lineno: Number(match[3]),
      colno: Number(match[4]),
      inApp: !file.includes('node_modules'),
    });
  }

  // Python: 'File "/abs/path.py", line 12, in fn'
  for (const match of text.matchAll(/File "([^"]+)", line (\d+), in (\S+)/g)) {
    const file = match[1]!;
    if (NOISE.test(file)) continue;
    frames.push({ filename: relativise(file, repoRoot), function: match[3]!, lineno: Number(match[2]), inApp: true });
  }

  // Node prints innermost first; Sentry's convention is innermost last.
  return frames.reverse().slice(-8);
}

function relativise(file: string, repoRoot: string): string {
  const normalised = file.replace(/^file:\/\//, '');
  if (repoRoot && normalised.startsWith(repoRoot)) {
    return normalised.slice(repoRoot.length).replace(/^\/+/, '');
  }
  return normalised.replace(/^\.\//, '');
}

function errorType(message: string): string {
  return /^([A-Za-z]*(?:Error|Exception))\b/.exec(message)?.[1] ?? 'TestFailure';
}

/**
 * Stack frames described inside an issue body, so a written bug report becomes the same kind of
 * evidence as a captured one. Returns nothing when the issue contains no trace — which is a
 * finding in itself, not a reason to invent frames.
 */
export function parseFramesFromIssue(body: string, repoPaths: string[]): { frames: SentryStackFrame[]; errorLine: string | null } {
  const errorLine = /^.*\b(\w*(?:Error|Exception))\b\s*:?.*$/m.exec(body)?.[0]?.trim() ?? null;
  const frames = parseFrames(body, '');
  // Keep only frames that name a file the repository actually has.
  const known = frames.filter((f) => repoPaths.some((p) => p === f.filename || p.endsWith(`/${f.filename}`) || f.filename.endsWith(p)));
  return { frames: known.length ? known : frames.filter((f) => f.inApp), errorLine };
}
