import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ProviderError } from '@/core/resilience';
import type { ExecutionMode, IntegrationStatus } from '@/core/types';
import { diffStat, unifiedDiff } from './diff';
import { LiveGitHub } from './live-github';
import { extractTarGz } from './tar';
import type { CodeWorkspaceProvider, CommandResult } from './types';
import { exec, globToRegExp, walkFiles } from './workspace';

/**
 * A real checkout, without a `git` binary.
 *
 * Serverless runtimes ship Node but not git, which would otherwise make the whole engine
 * undeployable. This provides the same `CodeWorkspaceProvider` contract using GitHub's APIs:
 * the snapshot arrives as a tarball, history questions go to the commits API, and commits are
 * published through the Git Data API.
 *
 * What stays genuinely real: the files on disk, the edits, and the test run — `node` and `npm`
 * are present, so the project's own suite executes for real. What changes is only *how* the
 * code arrives and how a commit is written.
 */
export class ApiCodeWorkspace implements CodeWorkspaceProvider {
  readonly name = 'runtime' as const;
  readonly implementation = 'real' as const;
  readonly mode: ExecutionMode = 'REAL';

  private workDir = '';
  private repo = '';
  private baseBranch = '';
  private baseline: { sha: string; tree: string } | null = null;
  private branch: string | null = null;
  /** Contents at prepare time, so a diff can be computed without git. */
  private readonly original = new Map<string, string>();
  private readonly client: LiveGitHub | null;

  constructor(
    private readonly token: string | undefined,
    private readonly root: string,
  ) {
    this.client = token ? new LiveGitHub(token, '') : null;
  }

  status(): IntegrationStatus {
    return {
      provider: 'runtime',
      mode: 'REAL',
      implementation: 'real',
      detail: `Real checkout at ${this.workDir || '(not prepared)'} fetched through the GitHub API. File edits and test runs execute for real; commits are published via the Git Data API because this runtime has no git binary.`,
      configuredVia: ['GITHUB_TOKEN', 'RESCUE_WORKSPACE_DIR', 'RESCUE_TEST_COMMAND'],
    };
  }

  dir(): string {
    if (!this.workDir) throw new ProviderError('UNAVAILABLE', 'Workspace has not been prepared yet');
    return this.workDir;
  }

  private api(): LiveGitHub {
    if (!this.client) throw new ProviderError('AUTH', 'A GitHub token is required to publish changes from this runtime', 'github');
    return new LiveGitHub(this.token!, this.repo);
  }

  async prepare(input: { repo: string; baseBranch: string }): Promise<{ dir: string; head: string; source: 'clone' | 'local-fixture' }> {
    this.repo = input.repo;
    this.baseBranch = input.baseBranch;
    const dir = path.join(this.root, input.repo.replace(/[^\w.-]+/g, '_'));

    if (this.workDir === dir && this.baseline) {
      return { dir, head: this.baseline.sha, source: 'clone' };
    }

    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });

    const res = await fetch(`https://api.github.com/repos/${input.repo}/tarball/${encodeURIComponent(input.baseBranch)}`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'production-rescue',
        ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
      },
      signal: AbortSignal.timeout(90_000),
    });
    if (res.status === 404) throw new ProviderError('NOT_FOUND', `${input.repo} not found, or not public`, 'github');
    if (res.status === 403) throw new ProviderError('RATE_LIMIT', 'GitHub rate limit exhausted fetching the repository snapshot', 'github');
    if (!res.ok) throw new ProviderError('UNAVAILABLE', `GitHub returned ${res.status} for the repository snapshot`, 'github');

    const entries = extractTarGz(Buffer.from(await res.arrayBuffer()), { stripComponents: 1, maxFiles: 8_000, maxBytes: 120 * 1024 * 1024 });
    if (entries.length === 0) throw new ProviderError('UNAVAILABLE', `The snapshot of ${input.repo} contained no files`, 'github');

    for (const entry of entries) {
      const full = path.join(dir, entry.path);
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, entry.content);
      if (isText(entry.path)) this.original.set(entry.path, entry.content.toString('utf8'));
    }

    this.workDir = dir;
    this.baseline = await this.api().head(input.baseBranch);
    return { dir, head: this.baseline.sha, source: 'clone' };
  }

  private resolve(relPath: string): string {
    const root = path.resolve(this.dir());
    const full = path.resolve(root, relPath);
    if (full !== root && !full.startsWith(root + path.sep)) {
      throw new ProviderError('PERMISSION', `Path "${relPath}" escapes the workspace`);
    }
    return full;
  }

  async readFile(relPath: string): Promise<string> {
    try {
      return await readFile(this.resolve(relPath), 'utf8');
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      throw new ProviderError('NOT_FOUND', `Cannot read ${relPath}: ${(err as Error).message}`);
    }
  }

  async listFiles(glob?: string): Promise<string[]> {
    const all = await walkFiles(this.dir());
    return (glob ? all.filter((f) => globToRegExp(glob).test(f)) : all).sort();
  }

  async grep(pattern: string, opts?: { glob?: string }): Promise<{ path: string; line: number; text: string }[]> {
    const files = await this.listFiles(opts?.glob);
    const re = new RegExp(pattern);
    const hits: { path: string; line: number; text: string }[] = [];
    for (const file of files) {
      if (!isText(file)) continue;
      const content = await this.readFile(file).catch(() => null);
      if (content === null) continue;
      content.split('\n').forEach((text, i) => {
        if (re.test(text)) hits.push({ path: file, line: i + 1, text: text.trim() });
      });
    }
    return hits;
  }

  async writeFile(relPath: string, content: string): Promise<void> {
    const full = this.resolve(relPath);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content, 'utf8');
  }

  async createBranch(name: string): Promise<{ branch: string; created: boolean }> {
    // Nothing to do locally: the branch is created on the remote when the commit is published.
    const created = this.branch !== name;
    this.branch = name;
    return { branch: name, created };
  }

  async currentBranch(): Promise<string> {
    return this.branch ?? this.baseBranch;
  }

  private async changes(): Promise<{ path: string; before: string | null; after: string | null }[]> {
    const now = await this.listFiles();
    const out: { path: string; before: string | null; after: string | null }[] = [];

    for (const file of now) {
      if (!isText(file)) continue;
      const after = await this.readFile(file).catch(() => null);
      const before = this.original.get(file) ?? null;
      if (after !== null && after !== before) out.push({ path: file, before, after });
    }
    for (const [file, before] of this.original) {
      if (!now.includes(file)) out.push({ path: file, before, after: null });
    }
    return out;
  }

  async diff(): Promise<string> {
    const changes = await this.changes();
    return changes.map((c) => unifiedDiff(c.path, c.before, c.after)).filter(Boolean).join('\n');
  }

  async changedFiles(): Promise<{ path: string; additions: number; deletions: number; status: string }[]> {
    const changes = await this.changes();
    return changes.map((c) => ({
      path: c.path,
      ...diffStat(c.before, c.after),
      status: c.before === null ? 'added' : c.after === null ? 'deleted' : 'modified',
    }));
  }

  /** Publishes a real commit on a new branch via the Git Data API. */
  async commit(message: string): Promise<{ sha: string }> {
    if (!this.baseline) throw new ProviderError('UNAVAILABLE', 'Workspace has not been prepared');
    if (!this.branch) throw new ProviderError('POLICY', 'Refusing to commit without a dedicated branch');

    const changes = await this.changes();
    const files = changes.filter((c) => c.after !== null).map((c) => ({ path: c.path, content: c.after! }));
    if (files.length === 0) return { sha: this.baseline.sha };

    const result = await this.api().publishCommit({
      baseline: this.baseline.sha,
      tree: this.baseline.tree,
      branch: this.branch,
      message,
      files,
    });
    return { sha: result.sha };
  }

  async reset(): Promise<void> {
    const changes = await this.changes();
    for (const change of changes) {
      if (change.before === null) await rm(this.resolve(change.path), { force: true });
      else await this.writeFile(change.path, change.before);
    }
  }

  async runTests(command?: string): Promise<CommandResult> {
    const cmd = command ?? process.env.RESCUE_TEST_COMMAND ?? 'npm test';
    const parts = cmd.split(' ').filter(Boolean);
    const bin = parts[0];
    if (!bin) throw new ProviderError('POLICY', 'Empty test command');
    return this.run(bin, parts.slice(1));
  }

  async runAtBaseline(input: { write: { path: string; content: string }[]; command: string; args: string[]; timeoutMs?: number }): Promise<CommandResult> {
    // The snapshot taken at prepare() *is* the baseline, so this needs no version control:
    // stash the current edits, restore the originals, apply `write`, run, then put it all back.
    const current = await this.changes();
    try {
      await this.reset();
      for (const file of input.write) await this.writeFile(file.path, file.content);
      return await this.run(input.command, input.args, { timeoutMs: input.timeoutMs });
    } finally {
      for (const change of current) {
        if (change.after === null) await rm(this.resolve(change.path), { force: true });
        else await this.writeFile(change.path, change.after);
      }
    }
  }

  async run(command: string, args: string[], opts?: { timeoutMs?: number }): Promise<CommandResult> {
    if (!ALLOWED.has(command)) {
      throw new ProviderError('PERMISSION', `Command "${command}" is not on the workspace allow-list`);
    }
    return exec(command, args, this.dir(), opts?.timeoutMs ?? Number(process.env.RESCUE_TEST_TIMEOUT_MS ?? 90_000));
  }
}

const ALLOWED = new Set(['npm', 'node', 'npx', 'pnpm', 'yarn', 'python3', 'python', 'go', 'make']);

const BINARY = /\.(png|jpe?g|gif|ico|webp|svg|pdf|zip|gz|tgz|woff2?|ttf|eot|mp4|mp3|wasm|so|dylib|dll|class|jar)$/i;
function isText(file: string): boolean {
  return !BINARY.test(file);
}
