import { ProviderError } from '@/core/resilience';

/** Git Data operations publish only the validated snapshot. Target code never receives this client. */
export class LiveGitHub {
  constructor(private readonly token: string, readonly repo: string) {
    // An empty repo is allowed only as a placeholder; every API call re-validates.
    if (repo && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error('Invalid GitHub repository');
  }

  async api<T>(suffix: string, body?: unknown): Promise<T> {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(this.repo)) throw new ProviderError('NOT_FOUND', 'No GitHub repository configured', 'github');
    const response = await fetch(`https://api.github.com/repos/${this.repo}${suffix}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json', 'User-Agent': 'production-rescue' },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(25_000),
    });
    if (!response.ok) throw new ProviderError(response.status === 401 ? 'AUTH' : response.status === 403 ? 'PERMISSION' : response.status === 404 ? 'NOT_FOUND' : 'UNAVAILABLE',
      `GitHub ${response.status} for ${suffix.split('?')[0]}`, 'github');
    return response.json() as Promise<T>;
  }

  async head(ref: string): Promise<{ sha: string; tree: string }> {
    const commit = await this.api<{ sha: string; commit: { tree: { sha: string } } }>(`/commits/${encodeURIComponent(ref)}`);
    return { sha: commit.sha, tree: commit.commit.tree.sha };
  }

  async history(branch: string): Promise<{ sha: string; message: string; date: string; url: string }[]> {
    const commits = await this.api<{ sha: string; commit: { message: string; author?: { date: string } }; html_url: string }[]>(`/commits?sha=${encodeURIComponent(branch)}&per_page=8`);
    return commits.map((c) => ({ sha: c.sha, message: c.commit.message.slice(0, 1000), date: c.commit.author?.date ?? '', url: c.html_url }));
  }

  async publishCommit(input: { baseline: string; tree: string; branch: string; message: string; files: { path: string; content: string }[] }): Promise<{ sha: string; branch: string }> {
    if (!/^rescue\/[A-Za-z0-9_-]+$/.test(input.branch)) throw new Error('Publication requires a unique rescue branch');
    const original = await this.api<{ truncated: boolean; tree: { path: string; mode: string; type: string }[] }>(`/git/trees/${input.tree}?recursive=1`);
    if (original.truncated) throw new Error('Repository tree exceeds safe publication inventory size');
    const entries = input.files.map((f) => {
      const existing = original.tree.find((entry) => entry.path === f.path);
      if (existing && (existing.type !== 'blob' || !['100644', '100755'].includes(existing.mode))) throw new Error(`Refusing non-regular file ${f.path}`);
      return { path: f.path, mode: existing?.mode ?? '100644', type: 'blob', content: f.content };
    });
    const tree = await this.api<{ sha: string }>('/git/trees', { base_tree: input.tree, tree: entries });
    const commit = await this.api<{ sha: string }>('/git/commits', { message: input.message, tree: tree.sha, parents: [input.baseline] });
    // Create, never update or force-push. A collision fails closed.
    await this.api('/git/refs', { ref: `refs/heads/${input.branch}`, sha: commit.sha });
    return { sha: commit.sha, branch: input.branch };
  }

  async openPullRequest(input: { branch: string; base: string; title: string; body: string }): Promise<{ number: number; html_url: string; state: string }> {
    return this.api('/pulls', { head: input.branch, base: input.base, title: input.title.slice(0, 240), body: input.body, draft: true });
  }
}
