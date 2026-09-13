import { ProviderError } from '@/core/resilience';
import type { ExecutionMode, IntegrationStatus } from '@/core/types';
import { faults } from './fault';
import type { GitCommit, GitHubProvider, PullRequest, RepoFile } from './types';
import { exec } from './workspace';

/**
 * GitHub.
 *
 * `GitHubApiProvider` talks to api.github.com with a real token and can genuinely push a
 * branch and open a pull request.
 *
 * `GitHubLocalProvider` answers the same questions from the real git repository on disk.
 * Its commits, diffs, file contents and pickaxe searches are real git output — what is
 * simulated is the *hosting*, not the code history. Branch pushes and PRs in this mode are
 * reported as SIMULATED and never claim a github.com URL.
 */

// ─────────────────────── local git implementation ───────────────────────

export class GitHubLocalProvider implements GitHubProvider {
  readonly name = 'github' as const;
  readonly implementation = 'mock' as const;
  readonly mode: ExecutionMode = 'SIMULATED';
  private readonly openedPrs = new Map<string, PullRequest>();
  private prCounter = 480;

  constructor(private readonly repoDir: () => string) {}

  status(): IntegrationStatus {
    return {
      provider: 'github',
      mode: 'SIMULATED',
      implementation: 'mock',
      detail:
        'Backed by the real local git repository (real commits, diffs, file contents and pickaxe history). Pull requests are recorded locally and are NOT created on github.com. Set GITHUB_TOKEN and RESCUE_TARGET_REPO for live GitHub.',
      configuredVia: ['GITHUB_TOKEN', 'RESCUE_TARGET_REPO'],
    };
  }

  private dir(): string {
    return this.repoDir();
  }

  private async git(args: string[], errorClass: 'NOT_FOUND' | 'UNAVAILABLE' = 'UNAVAILABLE'): Promise<string> {
    const res = await exec('git', args, this.dir());
    if (res.exitCode !== 0) {
      throw new ProviderError(errorClass, `git ${args.slice(0, 2).join(' ')} failed: ${(res.stderr || res.stdout).slice(0, 300)}`, 'github');
    }
    return res.stdout;
  }

  async getRepo(repo: string) {
    faults.maybeThrow('github', 'getRepo');
    const branch = (await this.git(['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
    return { fullName: repo, defaultBranch: branch === 'HEAD' ? 'main' : branch, private: true, url: `local:${this.dir()}` };
  }

  async listCommits(_repo: string, opts?: { branch?: string; limit?: number; path?: string }): Promise<GitCommit[]> {
    faults.maybeThrow('github', 'listCommits');
    const args = ['log', `-n${opts?.limit ?? 20}`, '--format=%H%x1f%an%x1f%aI%x1f%s%x1e'];
    if (opts?.branch) args.push(opts.branch);
    if (opts?.path) args.push('--', opts.path);
    const out = await this.git(args);
    const commits = out
      .split('\u001e')
      .map((r) => r.trim())
      .filter(Boolean)
      .map((rec) => {
        const [sha, author, date, message] = rec.split('\u001f');
        return { sha: sha ?? '', message: message ?? '', author: author ?? '', date: date ?? '', files: [] as GitCommit['files'] };
      });
    // Attach the per-commit file list so a caller can correlate a release with touched modules.
    for (const c of commits) {
      const stat = await this.git(['show', '--numstat', '--format=', c.sha]);
      c.files = stat
        .split('\n')
        .filter(Boolean)
        .map((l) => {
          const [a, d, p] = l.split('\t');
          return { path: p ?? '', additions: Number(a) || 0, deletions: Number(d) || 0, status: 'modified' };
        })
        .filter((f) => f.path);
    }
    return commits;
  }

  async getCommit(_repo: string, sha: string): Promise<GitCommit & { diff: string }> {
    faults.maybeThrow('github', 'getCommit');
    const meta = await this.git(['show', '-s', '--format=%H%x1f%an%x1f%aI%x1f%B', sha], 'NOT_FOUND');
    const [full, author, date, message] = meta.split('\u001f');
    const diff = await this.git(['show', '--format=', sha]);
    const stat = await this.git(['show', '--numstat', '--format=', sha]);
    return {
      sha: (full ?? sha).trim(),
      author: author ?? '',
      date: date ?? '',
      message: (message ?? '').trim(),
      diff: diff.slice(0, 30_000),
      files: stat
        .split('\n')
        .filter(Boolean)
        .map((l) => {
          const [a, d, p] = l.split('\t');
          return { path: p ?? '', additions: Number(a) || 0, deletions: Number(d) || 0, status: 'modified' };
        })
        .filter((f) => f.path),
    };
  }

  async compare(_repo: string, base: string, head: string) {
    faults.maybeThrow('github', 'compare');
    const commits = await this.listCommits(_repo, { branch: `${base}..${head}`, limit: 50 });
    const files = (await this.git(['diff', '--name-only', base, head])).split('\n').filter(Boolean);
    return { commits, files };
  }

  async getFile(_repo: string, path: string, ref = 'HEAD'): Promise<RepoFile> {
    faults.maybeThrow('github', 'getFile');
    const content = await this.git(['show', `${ref}:${path}`], 'NOT_FOUND');
    return { path, content, ref };
  }

  async searchCode(_repo: string, query: string): Promise<{ path: string; line: number; text: string }[]> {
    faults.maybeThrow('github', 'searchCode');
    const res = await exec('git', ['grep', '-n', '-I', '--', query], this.dir());
    // git grep exits 1 when there are no matches — that is a valid empty result, not an error.
    if (res.exitCode !== 0 && res.exitCode !== 1) {
      throw new ProviderError('UNAVAILABLE', `git grep failed: ${res.stderr.slice(0, 200)}`, 'github');
    }
    return res.stdout
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        const idx = l.indexOf(':');
        const idx2 = l.indexOf(':', idx + 1);
        return { path: l.slice(0, idx), line: Number(l.slice(idx + 1, idx2)), text: l.slice(idx2 + 1).trim() };
      })
      .filter((h) => h.path && Number.isFinite(h.line));
  }

  async fileHistory(repo: string, path: string, limit = 20): Promise<GitCommit[]> {
    faults.maybeThrow('github', 'fileHistory');
    return this.listCommits(repo, { limit, path });
  }

  async findIntroducingCommit(_repo: string, path: string, expression: string): Promise<GitCommit | null> {
    faults.maybeThrow('github', 'findIntroducingCommit');
    const out = await this.git(['log', '--reverse', '--format=%H%x1f%an%x1f%aI%x1f%s', '-S', expression, '--', path || '.']);
    const first = out.split('\n').filter(Boolean)[0];
    if (!first) return null;
    const [sha, author, date, message] = first.split('\u001f');
    return { sha: sha ?? '', author: author ?? '', date: date ?? '', message: message ?? '', files: [] };
  }

  async listPullRequests(): Promise<PullRequest[]> {
    faults.maybeThrow('github', 'listPullRequests');
    return [...this.openedPrs.values()];
  }

  async createPullRequest(input: {
    repo: string;
    title: string;
    body: string;
    head: string;
    base: string;
    draft?: boolean;
    idempotencyKey: string;
  }): Promise<PullRequest> {
    faults.maybeThrow('github', 'createPullRequest');
    const existing = this.openedPrs.get(input.idempotencyKey);
    if (existing) return existing;
    const pr: PullRequest = {
      number: ++this.prCounter,
      title: input.title,
      body: input.body,
      state: 'open',
      head: input.head,
      base: input.base,
      // Deliberately not a github.com URL: this PR does not exist there.
      url: `local://${input.repo}/pull/${this.prCounter}`,
      draft: input.draft ?? false,
      merged: false,
    };
    this.openedPrs.set(input.idempotencyKey, pr);
    return pr;
  }

  async pushBranch(input: { repo: string; branch: string; workspaceDir: string; idempotencyKey: string }) {
    faults.maybeThrow('github', 'pushBranch');
    // No remote in local mode. The branch exists for real in the local repository.
    const branches = await this.git(['branch', '--list', input.branch]);
    if (!branches.trim()) throw new ProviderError('NOT_FOUND', `Branch ${input.branch} does not exist locally`, 'github');
    return { pushed: false, remote: `local:${input.workspaceDir}` };
  }
}

// ─────────────────────── real GitHub API implementation ───────────────────────

export class GitHubApiProvider implements GitHubProvider {
  readonly name = 'github' as const;
  readonly implementation = 'real' as const;
  readonly mode: ExecutionMode = 'REAL';
  private readonly prCache = new Map<string, PullRequest>();

  constructor(
    private readonly token: string,
    private readonly apiBase = process.env.GITHUB_API_URL ?? 'https://api.github.com',
    private readonly workspaceDir?: () => string,
  ) {}

  status(): IntegrationStatus {
    return {
      provider: 'github',
      mode: 'REAL',
      implementation: 'real',
      detail: `Live GitHub API at ${this.apiBase}. Branch pushes and pull requests are real and visible on github.com.`,
      configuredVia: ['GITHUB_TOKEN', 'RESCUE_TARGET_REPO', 'GITHUB_API_URL'],
    };
  }

  private async api<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${this.apiBase}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'production-rescue',
        ...(init?.headers ?? {}),
      },
    });
    if (res.status === 401) throw new ProviderError('AUTH', 'GitHub rejected the token', 'github');
    if (res.status === 403) {
      const remaining = res.headers.get('x-ratelimit-remaining');
      if (remaining === '0') throw new ProviderError('RATE_LIMIT', 'GitHub rate limit exhausted', 'github');
      throw new ProviderError('PERMISSION', `GitHub forbade ${path} (token scope)`, 'github');
    }
    if (res.status === 404) throw new ProviderError('NOT_FOUND', `GitHub resource not found: ${path}`, 'github');
    if (res.status === 422) throw new ProviderError('CONFLICT', `GitHub rejected ${path}: ${(await res.text()).slice(0, 300)}`, 'github');
    if (!res.ok) throw new ProviderError('UNAVAILABLE', `GitHub ${res.status} for ${path}`, 'github');
    if (res.status === 204) return undefined as T;
    try {
      return (await res.json()) as T;
    } catch (err) {
      throw new ProviderError('MALFORMED_RESPONSE', `GitHub returned unparseable JSON for ${path}`, 'github', String(err));
    }
  }

  async getRepo(repo: string) {
    faults.maybeThrow('github', 'getRepo');
    const r = await this.api<{ full_name: string; default_branch: string; private: boolean; html_url: string }>(`/repos/${repo}`);
    return { fullName: r.full_name, defaultBranch: r.default_branch, private: r.private, url: r.html_url };
  }

  async listCommits(repo: string, opts?: { branch?: string; limit?: number; path?: string }): Promise<GitCommit[]> {
    faults.maybeThrow('github', 'listCommits');
    const qs = new URLSearchParams({ per_page: String(opts?.limit ?? 20) });
    if (opts?.branch) qs.set('sha', opts.branch);
    if (opts?.path) qs.set('path', opts.path);
    const raw = await this.api<{ sha: string; commit: { message: string; author: { name: string; date: string } }; html_url: string }[]>(
      `/repos/${repo}/commits?${qs}`,
    );
    return raw.map((c) => ({
      sha: c.sha,
      message: c.commit.message,
      author: c.commit.author.name,
      date: c.commit.author.date,
      files: [],
      url: c.html_url,
    }));
  }

  async getCommit(repo: string, sha: string): Promise<GitCommit & { diff: string }> {
    faults.maybeThrow('github', 'getCommit');
    const c = await this.api<{
      sha: string;
      commit: { message: string; author: { name: string; date: string } };
      html_url: string;
      files?: { filename: string; additions: number; deletions: number; status: string; patch?: string }[];
    }>(`/repos/${repo}/commits/${sha}`);
    return {
      sha: c.sha,
      message: c.commit.message,
      author: c.commit.author.name,
      date: c.commit.author.date,
      url: c.html_url,
      files: (c.files ?? []).map((f) => ({ path: f.filename, additions: f.additions, deletions: f.deletions, status: f.status })),
      diff: (c.files ?? []).map((f) => `--- a/${f.filename}\n+++ b/${f.filename}\n${f.patch ?? ''}`).join('\n').slice(0, 30_000),
    };
  }

  async compare(repo: string, base: string, head: string) {
    faults.maybeThrow('github', 'compare');
    const r = await this.api<{
      commits: { sha: string; commit: { message: string; author: { name: string; date: string } } }[];
      files?: { filename: string }[];
    }>(`/repos/${repo}/compare/${base}...${head}`);
    return {
      commits: r.commits.map((c) => ({ sha: c.sha, message: c.commit.message, author: c.commit.author.name, date: c.commit.author.date, files: [] })),
      files: (r.files ?? []).map((f) => f.filename),
    };
  }

  async getFile(repo: string, path: string, ref = 'HEAD'): Promise<RepoFile> {
    faults.maybeThrow('github', 'getFile');
    const r = await this.api<{ content: string; sha: string; encoding: string }>(`/repos/${repo}/contents/${path}?ref=${ref}`);
    return { path, sha: r.sha, ref, content: Buffer.from(r.content, (r.encoding as BufferEncoding) ?? 'base64').toString('utf8') };
  }

  async searchCode(repo: string, query: string) {
    faults.maybeThrow('github', 'searchCode');
    const r = await this.api<{ items: { path: string }[] }>(`/search/code?q=${encodeURIComponent(`${query} repo:${repo}`)}`);
    // GitHub code search does not return line numbers; 0 marks "file-level match only".
    return r.items.map((i) => ({ path: i.path, line: 0, text: query }));
  }

  async fileHistory(repo: string, path: string, limit = 20): Promise<GitCommit[]> {
    faults.maybeThrow('github', 'fileHistory');
    return this.listCommits(repo, { path, limit });
  }

  /**
   * `git log -S`, over the API.
   *
   * Walks the commits that touched the file from newest to oldest, reading the file at each,
   * until the expression is no longer present. The commit after that boundary is the one that
   * introduced it. Bounded to the commits actually returned, so it reports null rather than
   * guessing when the change predates the window.
   */
  async findIntroducingCommit(repo: string, path: string, expression: string): Promise<GitCommit | null> {
    faults.maybeThrow('github', 'findIntroducingCommit');
    const history = await this.fileHistory(repo, path, 30);
    if (history.length === 0) return null;

    let newestWithout: number | null = null;
    for (let i = 0; i < history.length; i++) {
      const commit = history[i]!;
      const file = await this.getFile(repo, path, commit.sha).catch(() => null);
      const present = file?.content.includes(expression) ?? false;
      if (!present) {
        newestWithout = i;
        break;
      }
    }
    if (newestWithout === null) return null; // present throughout the window
    return history[newestWithout - 1] ?? null;
  }

  async listPullRequests(repo: string, state: 'open' | 'closed' | 'all' = 'open'): Promise<PullRequest[]> {
    faults.maybeThrow('github', 'listPullRequests');
    const r = await this.api<
      { number: number; title: string; body: string; state: string; head: { ref: string }; base: { ref: string }; html_url: string; draft: boolean; merged_at: string | null }[]
    >(`/repos/${repo}/pulls?state=${state}&per_page=50`);
    return r.map((p) => ({
      number: p.number,
      title: p.title,
      body: p.body ?? '',
      state: p.state,
      head: p.head.ref,
      base: p.base.ref,
      url: p.html_url,
      draft: p.draft,
      merged: Boolean(p.merged_at),
    }));
  }

  async createPullRequest(input: {
    repo: string;
    title: string;
    body: string;
    head: string;
    base: string;
    draft?: boolean;
    idempotencyKey: string;
  }): Promise<PullRequest> {
    faults.maybeThrow('github', 'createPullRequest');
    const cached = this.prCache.get(input.idempotencyKey);
    if (cached) return cached;
    // Idempotency against GitHub itself: an existing PR for the same head branch is reused
    // rather than triggering a 422 or opening a duplicate.
    const open = await this.listPullRequests(input.repo, 'open');
    const dup = open.find((p) => p.head === input.head && p.base === input.base);
    if (dup) {
      this.prCache.set(input.idempotencyKey, dup);
      return dup;
    }
    const r = await this.api<{ number: number; html_url: string; state: string; draft: boolean }>(`/repos/${input.repo}/pulls`, {
      method: 'POST',
      body: JSON.stringify({ title: input.title, body: input.body, head: input.head, base: input.base, draft: input.draft ?? false }),
    });
    const pr: PullRequest = {
      number: r.number,
      title: input.title,
      body: input.body,
      state: r.state,
      head: input.head,
      base: input.base,
      url: r.html_url,
      draft: r.draft,
      merged: false,
    };
    this.prCache.set(input.idempotencyKey, pr);
    return pr;
  }

  async pushBranch(input: { repo: string; branch: string; workspaceDir: string; idempotencyKey: string }) {
    faults.maybeThrow('github', 'pushBranch');

    // The branch may already be on the remote — the API-backed workspace publishes its commit
    // through the Git Data API, so there is nothing left to push. Checking first also makes a
    // retried step idempotent instead of a force-push race.
    const existing = await this.api<{ object: { sha: string } }>(`/repos/${input.repo}/git/ref/heads/${encodeURIComponent(input.branch)}`).catch(() => null);
    if (existing?.object?.sha) {
      return { pushed: true, remote: `https://github.com/${input.repo}.git` };
    }

    const dir = input.workspaceDir || this.workspaceDir?.() || '';
    if (!dir) throw new ProviderError('UNAVAILABLE', 'No workspace directory to push from', 'github');

    // The token lives only in this argv, never in the repo's stored remote config.
    const remote = `https://x-access-token:${this.token}@github.com/${input.repo}.git`;
    const res = await exec('git', ['push', '--force-with-lease', remote, `${input.branch}:${input.branch}`], dir, 120_000);
    if (res.exitCode !== 0) {
      const err = `${res.stderr}${res.stdout}`;
      if (/ENOENT|command not found|spawn git/i.test(err)) {
        throw new ProviderError('UNAVAILABLE', 'This runtime has no git binary and the branch was not published through the API', 'github');
      }
      const cls = /denied|403|permission/i.test(err) ? 'PERMISSION' : /could not resolve|unable to access/i.test(err) ? 'UNAVAILABLE' : 'CONFLICT';
      throw new ProviderError(cls, `git push failed: ${redactRemote(err).slice(0, 300)}`, 'github');
    }
    return { pushed: true, remote: `https://github.com/${input.repo}.git` };
  }
}

function redactRemote(text: string): string {
  return text.replace(/https:\/\/[^@\s]+@/g, 'https://[REDACTED]@');
}
