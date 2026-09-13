import type { ExecutionMode, IntegrationStatus, ProviderName } from '@/core/types';

/**
 * Provider contracts.
 *
 * Agents depend only on these interfaces. A real implementation talks to the vendor API;
 * a mock implementation serves deterministic fixtures. Both go through the same resilience
 * wrapper, the same authorization checks and the same audit pipeline — there is no separate
 * "demo path" through the system.
 */

export interface ProviderMeta {
  readonly name: ProviderName;
  readonly implementation: 'real' | 'mock';
  readonly mode: ExecutionMode;
  status(): IntegrationStatus;
}

// ───────────────────────────── Sentry ─────────────────────────────

export interface SentryIssue {
  id: string;
  shortId: string;
  title: string;
  culprit: string;
  level: 'error' | 'warning' | 'fatal' | 'info';
  status: 'unresolved' | 'resolved' | 'ignored';
  count: number;
  userCount: number;
  firstSeen: string;
  lastSeen: string;
  project: string;
  permalink: string;
  firstRelease?: string;
  lastRelease?: string;
  tags?: Record<string, string>;
}

export interface SentryStackFrame {
  filename: string;
  function: string;
  lineno: number;
  colno?: number;
  inApp: boolean;
  contextLine?: string;
}

export interface SentryEvent {
  id: string;
  issueId: string;
  timestamp: string;
  message: string;
  release: string;
  environment: string;
  user?: { id?: string; email?: string };
  /** Innermost frame last, matching Sentry's ordering. */
  stacktrace: SentryStackFrame[];
  contexts?: Record<string, unknown>;
  tags?: Record<string, string>;
}

export interface SentryRelease {
  version: string;
  dateCreated: string;
  dateReleased?: string;
  /** Commit shas included in the release, newest first. */
  commits: string[];
  newGroups: number;
  projects: string[];
}

export interface SentryEventCountPoint {
  bucketStart: string;
  count: number;
  release?: string;
}

export interface SentryProvider extends ProviderMeta {
  getIssue(issueId: string): Promise<SentryIssue>;
  listEvents(issueId: string, limit?: number): Promise<SentryEvent[]>;
  getLatestEvent(issueId: string): Promise<SentryEvent>;
  listReleases(project: string, limit?: number): Promise<SentryRelease[]>;
  getRelease(project: string, version: string): Promise<SentryRelease>;
  /** Event counts bucketed over time, used to correlate a spike with a release. */
  getIssueTimeSeries(issueId: string): Promise<SentryEventCountPoint[]>;
  /** Post-fix production signal. Returns null when the window has no data yet. */
  getRecentErrorRate(issueId: string, sinceIso: string): Promise<{ count: number; since: string } | null>;
  searchIssues(project: string, query: string): Promise<SentryIssue[]>;
  updateIssueStatus(issueId: string, status: 'resolved' | 'ignored' | 'unresolved'): Promise<SentryIssue>;
}

// ───────────────────────────── GitHub ─────────────────────────────

export interface GitCommit {
  sha: string;
  message: string;
  author: string;
  date: string;
  files: { path: string; additions: number; deletions: number; status: string }[];
  url?: string;
}

export interface RepoFile {
  path: string;
  content: string;
  sha?: string;
  ref: string;
}

export interface PullRequest {
  number: number;
  title: string;
  body: string;
  state: string;
  head: string;
  base: string;
  url: string;
  draft: boolean;
  merged: boolean;
}

export interface GitHubProvider extends ProviderMeta {
  getRepo(repo: string): Promise<{ fullName: string; defaultBranch: string; private: boolean; url: string }>;
  listCommits(repo: string, opts?: { branch?: string; limit?: number; path?: string }): Promise<GitCommit[]>;
  getCommit(repo: string, sha: string): Promise<GitCommit & { diff: string }>;
  compare(repo: string, base: string, head: string): Promise<{ commits: GitCommit[]; files: string[] }>;
  getFile(repo: string, path: string, ref?: string): Promise<RepoFile>;
  /** Text search across the repository — used to find callers of a symbol. */
  searchCode(repo: string, query: string): Promise<{ path: string; line: number; text: string }[]>;
  /** Commits that touched a path, newest first. */
  fileHistory(repo: string, path: string, limit?: number): Promise<GitCommit[]>;
  /**
   * The commit that introduced `expression` into `path` — the equivalent of `git log -S`.
   * Returns null when the expression is absent or predates the window searched.
   */
  findIntroducingCommit(repo: string, path: string, expression: string): Promise<GitCommit | null>;
  listPullRequests(repo: string, state?: 'open' | 'closed' | 'all'): Promise<PullRequest[]>;
  createPullRequest(input: {
    repo: string;
    title: string;
    body: string;
    head: string;
    base: string;
    draft?: boolean;
    idempotencyKey: string;
  }): Promise<PullRequest>;
  pushBranch(input: { repo: string; branch: string; workspaceDir: string; idempotencyKey: string }): Promise<{ pushed: boolean; remote: string }>;
}

// ───────────────────────────── Linear ─────────────────────────────

export interface LinearIssue {
  id: string;
  identifier: string;
  title: string;
  description: string;
  state: string;
  url: string;
  priority: number;
  labels: string[];
}

export interface LinearProvider extends ProviderMeta {
  createIssue(input: { title: string; description: string; priority?: number; labels?: string[]; idempotencyKey: string }): Promise<LinearIssue>;
  updateIssue(input: { id: string; state?: string; description?: string; priority?: number }): Promise<LinearIssue>;
  addComment(input: { issueId: string; body: string }): Promise<{ id: string; url: string }>;
  getIssue(id: string): Promise<LinearIssue>;
  searchIssues(query: string): Promise<LinearIssue[]>;
}

// ───────────────────────────── Slack ─────────────────────────────

export interface SlackMessage {
  channel: string;
  ts: string;
  text: string;
  threadTs?: string;
  permalink?: string;
  author: string;
}

export interface SlackProvider extends ProviderMeta {
  /** Returns the incident channel used for this run (created or resolved by name). */
  ensureChannel(name: string): Promise<{ id: string; name: string; created: boolean }>;
  postMessage(input: { channel: string; text: string; blocks?: unknown[]; threadTs?: string; username?: string; idempotencyKey?: string }): Promise<SlackMessage>;
  readChannel(channel: string, limit?: number): Promise<SlackMessage[]>;
}

// ───────────────────────────── Gmail ─────────────────────────────

export interface GmailProvider extends ProviderMeta {
  sendEmail(input: { to: string[]; subject: string; html: string; text: string; idempotencyKey: string }): Promise<{ id: string; accepted: string[]; preview?: string }>;
}

// ─────────────────────── Code workspace (local git) ───────────────────────

export interface CommandResult {
  command: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
}

/**
 * The workspace is a real checkout on disk. Remediation genuinely edits files, genuinely
 * runs the project's test command and genuinely produces a git diff — this stays REAL
 * even when the GitHub provider is mocked, because local git and the local test runner
 * are always available.
 */
export interface CodeWorkspaceProvider extends ProviderMeta {
  /** Prepare a clean checkout and return its absolute path. */
  prepare(input: { repo: string; baseBranch: string }): Promise<{ dir: string; head: string; source: 'clone' | 'local-fixture' }>;
  readFile(relPath: string): Promise<string>;
  listFiles(glob?: string): Promise<string[]>;
  grep(pattern: string, opts?: { glob?: string }): Promise<{ path: string; line: number; text: string }[]>;
  writeFile(relPath: string, content: string): Promise<void>;
  createBranch(name: string): Promise<{ branch: string; created: boolean }>;
  currentBranch(): Promise<string>;
  diff(): Promise<string>;
  changedFiles(): Promise<{ path: string; additions: number; deletions: number; status: string }[]>;
  commit(message: string): Promise<{ sha: string }>;
  reset(): Promise<void>;
  runTests(command?: string): Promise<CommandResult>;
  /** Run an arbitrary allow-listed command. `timeoutMs` overrides the default for slow steps like dependency installation. */
  run(command: string, args: string[], opts?: { timeoutMs?: number }): Promise<CommandResult>;
  /**
   * Run a command against the code as it was *before* any remediation, with `write` applied on
   * top. This is how a new regression test is proved to genuinely fail on the unfixed code —
   * the single check that separates "the suite is green" from "the bug is caught". The
   * workspace is restored to its current state afterwards.
   */
  runAtBaseline(input: { write: { path: string; content: string }[]; command: string; args: string[]; timeoutMs?: number }): Promise<CommandResult>;
  dir(): string;
}

// ───────────────────────────── bundle ─────────────────────────────

export interface Providers {
  sentry: SentryProvider;
  github: GitHubProvider;
  linear: LinearProvider;
  slack: SlackProvider;
  gmail: GmailProvider;
  workspace: CodeWorkspaceProvider;
}
