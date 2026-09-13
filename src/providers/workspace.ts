import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import os from 'node:os';
import { cp, mkdir, readFile, readdir, rm, writeFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { ProviderError } from '@/core/resilience';
import type { ExecutionMode, IntegrationStatus } from '@/core/types';
import type { CodeWorkspaceProvider, CommandResult } from './types';
import { REPO_HISTORY } from './fixtures/repo-history';

const ROOT = process.env.RESCUE_ROOT ?? process.cwd();

/**
 * Where checkouts live.
 *
 * On a serverless host the deployment bundle is read-only and only `/tmp` is writable, so the
 * workspace has to move. Getting this wrong fails deep inside a clone with a confusing EROFS
 * rather than at startup.
 */
const WORKSPACE_ROOT =
  process.env.RESCUE_WORKSPACE_DIR ?? (process.env.VERCEL ? '/tmp/rescue-workspace' : path.join(ROOT, '.rescue-workspace'));
const DEMO_TARGET = path.join(ROOT, 'demo-target');

/**
 * Directories that are never part of a repository's source, and must never appear in a diff:
 * version control internals, installed dependencies, and tooling caches. `~` is in the list
 * because a tool with no HOME will create it literally inside the working directory.
 */
const IGNORED_DIRS = new Set(['.git', 'node_modules', '~', '.npm', '.cache', '.pytest_cache', '__pycache__', '.venv']);

/** Commands the workspace is allowed to execute. Anything else is refused, not escaped. */
const ALLOWED_COMMANDS = new Set(['npm', 'node', 'git', 'npx', 'pnpm', 'yarn', 'python3', 'python', 'go', 'make']);

export interface WorkspaceOptions {
  /** When set, clone this repo instead of materialising the local fixture. */
  cloneUrl?: string;
  testCommand?: string;
  keepExisting?: boolean;
}

/**
 * A real checkout on disk.
 *
 * Two sources: a `git clone` of a real remote when one is configured, or a locally
 * materialised repository built from the bundled fixture history. Either way the git
 * operations, the file edits, the diff and the test runs are genuine — only the *origin*
 * of the code differs, and that is reported as REAL vs SIMULATED.
 */
export class LocalCodeWorkspace implements CodeWorkspaceProvider {
  readonly name = 'runtime' as const;
  implementation: 'real' | 'mock' = 'real';
  mode: ExecutionMode = 'REAL';

  private workDir = '';
  private source: 'clone' | 'local-fixture' = 'local-fixture';
  private readonly testCommand: string;

  constructor(private readonly opts: WorkspaceOptions = {}) {
    this.testCommand = opts.testCommand ?? process.env.RESCUE_TEST_COMMAND ?? 'npm test';
  }

  status(): IntegrationStatus {
    return {
      provider: 'runtime',
      mode: this.mode,
      implementation: 'real',
      detail:
        this.source === 'clone'
          ? `Real git clone at ${this.workDir}. File edits, commits, diffs and test runs execute locally.`
          : `Real local git repository materialised at ${this.workDir || '(not prepared)'} from the bundled checkout-api fixture. Git operations and test runs are genuine; the repository origin is local rather than github.com.`,
      configuredVia: ['RESCUE_TARGET_REPO', 'RESCUE_WORKSPACE_DIR', 'RESCUE_TEST_COMMAND'],
    };
  }

  dir(): string {
    if (!this.workDir) throw new ProviderError('UNAVAILABLE', 'Workspace has not been prepared yet');
    return this.workDir;
  }

  async prepare(input: { repo: string; baseBranch: string }): Promise<{ dir: string; head: string; source: 'clone' | 'local-fixture' }> {
    const dir = path.join(WORKSPACE_ROOT, input.repo.replace(/[^\w.-]+/g, '_'));

    // Idempotent: a second prepare in the same run returns the existing checkout rather than
    // wiping work already done in it. Re-preparing mid-incident would destroy a remediation.
    if (this.workDir === dir && (await pathExists(path.join(dir, '.git')))) {
      const existingHead = (await exec('git', ['rev-parse', 'HEAD'], dir)).stdout.trim();
      return { dir, head: existingHead, source: this.source };
    }

    if (!this.opts.keepExisting) await rm(dir, { recursive: true, force: true });
    await mkdir(path.dirname(dir), { recursive: true });

    if (this.opts.cloneUrl) {
      const res = await exec('git', ['clone', '--quiet', this.opts.cloneUrl, dir], WORKSPACE_ROOT, 120_000);
      if (res.exitCode !== 0) throw new ProviderError('UNAVAILABLE', `git clone failed: ${res.stderr.slice(0, 400)}`);
      this.source = 'clone';
    } else {
      await materializeFixtureRepo(dir, input.baseBranch);
      this.source = 'local-fixture';
    }

    this.workDir = dir;
    const head = (await exec('git', ['rev-parse', 'HEAD'], dir)).stdout.trim();
    return { dir, head, source: this.source };
  }

  private resolve(relPath: string): string {
    const root = path.resolve(this.dir());
    const full = path.resolve(root, relPath);
    // Path containment: an agent cannot address anything outside its own checkout.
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
    const out: string[] = [];
    const walk = async (rel: string): Promise<void> => {
      const entries = await readdir(path.join(this.dir(), rel), { withFileTypes: true });
      for (const e of entries) {
        if (IGNORED_DIRS.has(e.name)) continue;
        const child = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) await walk(child);
        else out.push(child);
      }
    };
    await walk('');
    if (!glob) return out.sort();
    return out.filter((f) => globToRegExp(glob).test(f)).sort();
  }

  async grep(pattern: string, opts?: { glob?: string }): Promise<{ path: string; line: number; text: string }[]> {
    const files = await this.listFiles(opts?.glob);
    const re = new RegExp(pattern);
    const hits: { path: string; line: number; text: string }[] = [];
    for (const f of files) {
      if (/\.(png|jpg|gif|ico|lock)$/.test(f)) continue;
      let content: string;
      try {
        content = await this.readFile(f);
      } catch {
        continue;
      }
      content.split('\n').forEach((text, i) => {
        if (re.test(text)) hits.push({ path: f, line: i + 1, text: text.trim() });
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
    const existing = await exec('git', ['rev-parse', '--verify', name], this.dir());
    if (existing.exitCode === 0) {
      await exec('git', ['checkout', name], this.dir());
      return { branch: name, created: false };
    }
    const res = await exec('git', ['checkout', '-b', name], this.dir());
    if (res.exitCode !== 0) throw new ProviderError('CONFLICT', `Cannot create branch ${name}: ${res.stderr}`);
    return { branch: name, created: true };
  }

  async currentBranch(): Promise<string> {
    return (await exec('git', ['rev-parse', '--abbrev-ref', 'HEAD'], this.dir())).stdout.trim();
  }

  async diff(): Promise<string> {
    const tracked = await exec('git', ['diff', 'HEAD'], this.dir());
    const untracked = await exec('git', ['ls-files', '--others', '--exclude-standard'], this.dir());
    let extra = '';
    for (const f of untracked.stdout.split('\n').filter(Boolean)) {
      const content = await this.readFile(f).catch(() => '');
      const lines = content.split('\n');
      extra += `\ndiff --git a/${f} b/${f}\nnew file mode 100644\n--- /dev/null\n+++ b/${f}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}\n`;
    }
    return `${tracked.stdout}${extra}`.trim();
  }

  async changedFiles(): Promise<{ path: string; additions: number; deletions: number; status: string }[]> {
    const numstat = await exec('git', ['diff', '--numstat', 'HEAD'], this.dir());
    const tracked = numstat.stdout
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        const [a, d, p] = l.split('\t');
        return { path: p ?? '', additions: Number(a) || 0, deletions: Number(d) || 0, status: 'modified' };
      })
      .filter((f) => f.path);
    const untracked = (await exec('git', ['ls-files', '--others', '--exclude-standard'], this.dir())).stdout.split('\n').filter(Boolean);
    for (const p of untracked) {
      const content = await this.readFile(p).catch(() => '');
      tracked.push({ path: p, additions: content.split('\n').length, deletions: 0, status: 'added' });
    }
    return tracked;
  }

  async commit(message: string): Promise<{ sha: string }> {
    // Stage explicitly rather than `add -A`: a tooling artefact that appeared during a test run
    // must never ride along in a remediation commit.
    const changed = await this.changedFiles();
    for (const file of changed) await exec('git', ['add', '--', file.path], this.dir());
    const res = await exec(
      'git',
      ['-c', 'user.name=Production Rescue', '-c', 'user.email=rescue@localhost', 'commit', '--quiet', '-m', message],
      this.dir(),
    );
    if (res.exitCode !== 0 && !/nothing to commit/i.test(res.stdout + res.stderr)) {
      throw new ProviderError('CONFLICT', `git commit failed: ${res.stderr || res.stdout}`);
    }
    return { sha: (await exec('git', ['rev-parse', 'HEAD'], this.dir())).stdout.trim() };
  }

  async reset(): Promise<void> {
    await exec('git', ['checkout', '--', '.'], this.dir());
    await exec('git', ['clean', '-fd'], this.dir());
  }

  async runTests(command?: string): Promise<CommandResult> {
    const cmd = command ?? this.testCommand;
    const parts = cmd.split(' ').filter(Boolean);
    const bin = parts[0];
    if (!bin) throw new ProviderError('POLICY', 'Empty test command');
    return this.run(bin, parts.slice(1));
  }

  async runAtBaseline(input: { write: { path: string; content: string }[]; command: string; args: string[]; timeoutMs?: number }): Promise<CommandResult> {
    const branch = await this.currentBranch();
    const base = (await exec('git', ['rev-parse', 'HEAD~1'], this.dir())).stdout.trim() || 'HEAD';
    const scratch = `rescue-baseline-${Date.now()}`;
    try {
      const checkout = await exec('git', ['checkout', '-B', scratch, base], this.dir());
      if (checkout.exitCode !== 0) throw new ProviderError('CONFLICT', `cannot check out ${base}: ${checkout.stderr.slice(0, 200)}`);
      for (const file of input.write) await this.writeFile(file.path, file.content);
      return await this.run(input.command, input.args, { timeoutMs: input.timeoutMs });
    } finally {
      await exec('git', ['checkout', '--', '.'], this.dir()).catch(() => undefined);
      await exec('git', ['clean', '-fd'], this.dir()).catch(() => undefined);
      await exec('git', ['checkout', branch], this.dir()).catch(() => undefined);
      await exec('git', ['branch', '-D', scratch], this.dir()).catch(() => undefined);
    }
  }

  async run(command: string, args: string[], opts?: { timeoutMs?: number }): Promise<CommandResult> {
    if (!ALLOWED_COMMANDS.has(command)) {
      throw new ProviderError('PERMISSION', `Command "${command}" is not on the workspace allow-list`);
    }
    return exec(command, args, this.dir(), opts?.timeoutMs ?? Number(process.env.RESCUE_TEST_TIMEOUT_MS ?? 60_000));
  }
}

// --------------------------------- helpers ---------------------------------

export function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const parts = escaped.split('**').map((p) => p.replace(/\*/g, '[^/]*'));
  return new RegExp(`^${parts.join('.*')}$`);
}

/** Every file under `root`, excluding VCS and dependency directories. */
export async function walkFiles(root: string, rel = ''): Promise<string[]> {
  const { readdir } = await import('node:fs/promises');
  const out: string[] = [];
  const entries = await readdir(path.join(root, rel), { withFileTypes: true });
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...(await walkFiles(root, child)));
    else out.push(child);
  }
  return out;
}

/** A writable home for spawned processes, even on hosts that do not set one. */
function spawnHome(): string {
  const home = process.env.HOME;
  if (home && home !== '~') return home;
  const fallback = path.join(os.tmpdir(), 'rescue-home');
  mkdirSync(fallback, { recursive: true });
  return fallback;
}

export async function exec(command: string, args: string[], cwd: string, timeoutMs = 30_000): Promise<CommandResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      // Deliberately minimal environment: no inherited credentials reach spawned test code.
      // HOME must be real and writable — with it unset, npm resolves `~` literally and writes
      // its debug logs into a directory named `~` inside the checkout, which then shows up as
      // an unauthorized file change. That only happens on hosts where HOME is absent, so it is
      // invisible in local development.
      env: {
        PATH: process.env.PATH ?? '',
        HOME: spawnHome(),
        npm_config_cache: path.join(spawnHome(), '.npm'),
        NODE_ENV: 'test',
        CI: '1',
        LANG: 'en_US.UTF-8',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ command: `${command} ${args.join(' ')}`, exitCode: null, stdout, stderr: stderr + String(err), durationMs: Date.now() - started, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        command: `${command} ${args.join(' ')}`,
        exitCode: code,
        stdout: stdout.slice(-20_000),
        stderr: stderr.slice(-20_000),
        durationMs: Date.now() - started,
        timedOut,
      });
    });
  });
}

/**
 * Build a real git repository with the fixture's commit history.
 *
 * The history matters: the incident is only diagnosable if the agents can see that the
 * faulty call site predates the release that made it fatal.
 */
export async function materializeFixtureRepo(dir: string, baseBranch: string): Promise<void> {
  await assertSafeToInitialise(dir);
  await mkdir(dir, { recursive: true });
  await exec('git', ['init', '--quiet', '-b', baseBranch], dir);
  await exec('git', ['config', 'user.name', 'checkout-api CI'], dir);
  await exec('git', ['config', 'user.email', 'ci@checkout-api.internal'], dir);
  await exec('git', ['config', 'commit.gpgsign', 'false'], dir);

  for (const generation of REPO_HISTORY) {
    if (generation.fromDemoTarget) {
      await cp(DEMO_TARGET, dir, {
        recursive: true,
        force: true,
        filter: (src) => !src.includes('/node_modules') && !src.includes('/.git/'),
      });
    }
    for (const [rel, content] of Object.entries(generation.write ?? {})) {
      const full = path.join(dir, rel);
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, content, 'utf8');
    }
    for (const rel of generation.remove ?? []) {
      await rm(path.join(dir, rel), { force: true, recursive: true });
    }
    await exec('git', ['add', '-A'], dir);
    const res = await exec(
      'git',
      [
        '-c',
        `user.name=${generation.author}`,
        '-c',
        `user.email=${generation.email}`,
        'commit',
        '--quiet',
        '--date',
        generation.date,
        '-m',
        generation.message,
      ],
      dir,
    );
    if (res.exitCode !== 0 && !/nothing to commit/i.test(res.stdout + res.stderr)) {
      throw new ProviderError('UNAVAILABLE', `fixture commit failed (${generation.message}): ${res.stderr || res.stdout}`);
    }
    if (generation.tag) await exec('git', ['tag', generation.tag], dir);
  }

  if (!(await pathExists(path.join(dir, 'package.json')))) {
    throw new ProviderError('UNAVAILABLE', 'Fixture repository is missing package.json');
  }
}

/**
 * Refuse to initialise a git repository anywhere but inside the workspace root.
 *
 * `git init` followed by `git add -A && git commit` is catastrophic if `dir` is ever wrong:
 * it commits whatever directory it lands in. This happened once during development — a stray
 * materialisation committed the entire Production Rescue project into its own repository,
 * authored as the fixture's fake CI user and backdated to the fixture's commit date. The
 * guard is cheap; the failure is not.
 */
async function assertSafeToInitialise(dir: string): Promise<void> {
  const target = path.resolve(dir);
  const root = path.resolve(WORKSPACE_ROOT);

  if (!target.startsWith(root + path.sep)) {
    throw new ProviderError(
      'PERMISSION',
      `Refusing to initialise a fixture repository at ${target}: it is outside the workspace root ${root}.`,
    );
  }
  if (target === root || target.split(path.sep).length <= root.split(path.sep).length) {
    throw new ProviderError('PERMISSION', `Refusing to initialise a fixture repository directly at the workspace root.`);
  }
  // A directory already governed by some other repository must never be re-initialised.
  if (await pathExists(target)) {
    const owner = await exec('git', ['rev-parse', '--show-toplevel'], target);
    const toplevel = owner.stdout.trim();
    if (owner.exitCode === 0 && toplevel && path.resolve(toplevel) !== target) {
      throw new ProviderError(
        'PERMISSION',
        `Refusing to initialise a fixture repository at ${target}: it already belongs to the repository at ${toplevel}.`,
      );
    }
  }
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}
