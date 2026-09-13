import { afterEach, describe, expect, it } from 'vitest';
import { buildProviders, faults, integrationStatuses } from '@/providers';
import { GitHubLocalProvider } from '@/providers/github';
import { SentryFixtureProvider } from '@/providers/sentry';
import { LocalCodeWorkspace } from '@/providers/workspace';
import { ProviderError } from '@/core/resilience';

/**
 * Provider contracts.
 *
 * Agents only ever see these interfaces, so the interfaces are where correctness has to
 * live: structured errors rather than undefined, honest modes, and no vendor detail leaking
 * upward.
 */

afterEach(() => faults.reset());

describe('provider selection and reporting', () => {
  it('reports every integration with a mode and the env var names that would change it', () => {
    const statuses = integrationStatuses(buildProviders({ forceMock: true }));
    expect(new Set(statuses.map((s) => s.provider))).toEqual(new Set(['gmail', 'github', 'linear', 'runtime', 'sentry', 'slack']));
    for (const s of statuses) {
      expect(['REAL', 'SIMULATED', 'UNAVAILABLE', 'FAILED']).toContain(s.mode);
      expect(s.configuredVia.length).toBeGreaterThan(0);
      expect(s.detail.length).toBeGreaterThan(20);
    }
  });

  it('never puts a credential value into an integration status', () => {
    process.env.GITHUB_TOKEN = 'ghp_secretsecretsecretsecret0123';
    try {
      const statuses = integrationStatuses(buildProviders());
      const serialized = JSON.stringify(statuses);
      expect(serialized).not.toContain('ghp_secretsecretsecretsecret0123');
      expect(statuses.find((s) => s.provider === 'github')!.configuredVia).toContain('GITHUB_TOKEN');
    } finally {
      delete process.env.GITHUB_TOKEN;
    }
  });

  it('keeps the code workspace REAL even when every hosted integration is a fixture', () => {
    const statuses = integrationStatuses(buildProviders({ forceMock: true }));
    expect(statuses.find((s) => s.provider === 'runtime')!.mode).toBe('REAL');
    expect(statuses.filter((s) => s.provider !== 'runtime').every((s) => s.mode === 'SIMULATED')).toBe(true);
  });
});

describe('errors are structured, never undefined', () => {
  it('raises NOT_FOUND for a Sentry issue that does not exist', async () => {
    const sentry = new SentryFixtureProvider();
    await expect(sentry.getIssue('NOPE-1')).rejects.toMatchObject({ errorClass: 'NOT_FOUND' });
  });

  it('raises NOT_FOUND for a file that does not exist in the repository', async () => {
    const ws = new LocalCodeWorkspace();
    await ws.prepare({ repo: 'acme/checkout-api', baseBranch: 'main' });
    const github = new GitHubLocalProvider(() => ws.dir());
    await expect(github.getFile('acme/checkout-api', 'src/nonexistent.js')).rejects.toMatchObject({ errorClass: 'NOT_FOUND' });
  });

  it('injects each failure class faithfully', async () => {
    const sentry = new SentryFixtureProvider();
    for (const cls of ['AUTH', 'PERMISSION', 'RATE_LIMIT', 'TIMEOUT', 'UNAVAILABLE', 'MALFORMED_RESPONSE'] as const) {
      faults.clear();
      faults.set('sentry.getIssue', cls);
      await expect(sentry.getIssue('CHECKOUT-API-4F2')).rejects.toMatchObject({ errorClass: cls });
    }
  });

  it('marks transport-ish failures retryable and credential failures not', () => {
    expect(new ProviderError('RATE_LIMIT', 'x').retryable).toBe(true);
    expect(new ProviderError('TIMEOUT', 'x').retryable).toBe(true);
    expect(new ProviderError('UNAVAILABLE', 'x').retryable).toBe(true);
    expect(new ProviderError('AUTH', 'x').retryable).toBe(false);
    expect(new ProviderError('PERMISSION', 'x').retryable).toBe(false);
  });

  it('exhausts a counted fault and then succeeds', async () => {
    const sentry = new SentryFixtureProvider();
    faults.set('sentry.getIssue', 'RATE_LIMIT', 1);
    await expect(sentry.getIssue('CHECKOUT-API-4F2')).rejects.toThrow();
    await expect(sentry.getIssue('CHECKOUT-API-4F2')).resolves.toMatchObject({ id: 'CHECKOUT-API-4F2' });
  });
});

describe('the Sentry fixture tells the truth about what it does not know', () => {
  it('returns null for a post-fix window that does not exist, rather than zero', async () => {
    const sentry = new SentryFixtureProvider();
    expect(await sentry.getRecentErrorRate('CHECKOUT-API-4F2', new Date().toISOString())).toBeNull();
  });

  it('can be configured with real post-deploy data when a scenario has some', async () => {
    const sentry = new SentryFixtureProvider({ recentErrorRate: { count: 0, since: '2026-09-13T00:00:00Z' } });
    expect(await sentry.getRecentErrorRate('CHECKOUT-API-4F2', '2026-09-13T00:00:00Z')).toEqual({ count: 0, since: '2026-09-13T00:00:00Z' });
  });

  it('reports a second, unrelated issue in the same window instead of hiding it', async () => {
    const sentry = new SentryFixtureProvider();
    const issues = await sentry.searchIssues('checkout-api', 'is:unresolved');
    expect(issues.length).toBeGreaterThan(1);
  });
});

describe('local git really is git', () => {
  it('returns genuine commit history, diffs and pickaxe results', async () => {
    const ws = new LocalCodeWorkspace();
    await ws.prepare({ repo: 'acme/checkout-api', baseBranch: 'main' });
    const github = new GitHubLocalProvider(() => ws.dir());

    const commits = await github.listCommits('acme/checkout-api', { limit: 10 });
    expect(commits.length).toBe(5);
    expect(commits[0]!.message).toMatch(/centralise currency formatting/);
    expect(commits[0]!.sha).toMatch(/^[0-9a-f]{40}$/);

    const head = await github.getCommit('acme/checkout-api', commits[0]!.sha);
    expect(head.diff).toContain('Intl.NumberFormat');
    expect(head.files.map((f) => f.path)).toContain('src/money.js');

    const hits = await github.searchCode('acme/checkout-api', 'currencyCode');
    expect(hits.some((h) => h.path === 'src/discount.js')).toBe(true);
  });

  it('returns an empty result for a search with no matches, not an error', async () => {
    const ws = new LocalCodeWorkspace();
    await ws.prepare({ repo: 'acme/checkout-api', baseBranch: 'main' });
    const github = new GitHubLocalProvider(() => ws.dir());
    expect(await github.searchCode('acme/checkout-api', 'zzzz_definitely_absent_zzzz')).toEqual([]);
  });

  it('never claims a github.com URL for a locally recorded pull request', async () => {
    const ws = new LocalCodeWorkspace();
    await ws.prepare({ repo: 'acme/checkout-api', baseBranch: 'main' });
    const github = new GitHubLocalProvider(() => ws.dir());
    const pr = await github.createPullRequest({ repo: 'acme/checkout-api', title: 't', body: '', head: 'x', base: 'main', idempotencyKey: 'k' });
    expect(pr.url).toMatch(/^local:\/\//);
    expect(github.mode).toBe('SIMULATED');
  });

  it('reports that a branch was not pushed when there is no remote', async () => {
    const ws = new LocalCodeWorkspace();
    await ws.prepare({ repo: 'acme/checkout-api', baseBranch: 'main' });
    await ws.createBranch('test-branch');
    const github = new GitHubLocalProvider(() => ws.dir());
    const result = await github.pushBranch({ repo: 'acme/checkout-api', branch: 'test-branch', workspaceDir: ws.dir(), idempotencyKey: 'k' });
    expect(result.pushed).toBe(false);
  });

  it('runs the target project’s real test suite', async () => {
    const ws = new LocalCodeWorkspace();
    await ws.prepare({ repo: 'acme/checkout-api', baseBranch: 'main' });
    const result = await ws.runTests('npm test');
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/# pass \d+/);
  });

  it('is idempotent: preparing twice does not destroy work in progress', async () => {
    const ws = new LocalCodeWorkspace();
    const first = await ws.prepare({ repo: 'acme/checkout-api', baseBranch: 'main' });
    await ws.writeFile('scratch.txt', 'work in progress');
    const second = await ws.prepare({ repo: 'acme/checkout-api', baseBranch: 'main' });
    expect(second.dir).toBe(first.dir);
    expect(await ws.readFile('scratch.txt')).toBe('work in progress');
    await ws.reset();
  });
});
