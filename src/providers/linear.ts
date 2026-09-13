import { ProviderError } from '@/core/resilience';
import type { ExecutionMode, IntegrationStatus } from '@/core/types';
import { faults } from './fault';
import type { LinearIssue, LinearProvider } from './types';

/**
 * Linear — the incident system of record.
 *
 * The real provider uses Linear's GraphQL API. The mock keeps issues in memory and mirrors
 * the same shapes, including the identifier/URL format, so downstream agents and the UI
 * cannot tell the difference structurally — only the reported mode differs.
 */

export class LinearMockProvider implements LinearProvider {
  readonly name = 'linear' as const;
  readonly implementation = 'mock' as const;
  readonly mode: ExecutionMode = 'SIMULATED';
  private readonly issues = new Map<string, LinearIssue>();
  private readonly byIdempotencyKey = new Map<string, string>();
  private readonly comments = new Map<string, { id: string; body: string }[]>();
  private counter = 412;

  status(): IntegrationStatus {
    return {
      provider: 'linear',
      mode: 'SIMULATED',
      implementation: 'mock',
      detail:
        'In-memory Linear workspace. Issues, state transitions and comments are recorded locally and are NOT created in a real Linear workspace. Set LINEAR_API_KEY and LINEAR_TEAM_KEY for live Linear.',
      configuredVia: ['LINEAR_API_KEY', 'LINEAR_TEAM_KEY'],
    };
  }

  async createIssue(input: { title: string; description: string; priority?: number; labels?: string[]; idempotencyKey: string }): Promise<LinearIssue> {
    faults.maybeThrow('linear', 'createIssue');
    const existingId = this.byIdempotencyKey.get(input.idempotencyKey);
    if (existingId) return this.issues.get(existingId)!;
    const n = ++this.counter;
    const issue: LinearIssue = {
      id: `lin_${n}`,
      identifier: `OPS-${n}`,
      title: input.title,
      description: input.description,
      state: 'Triage',
      url: `local://linear/OPS-${n}`,
      priority: input.priority ?? 2,
      labels: input.labels ?? [],
    };
    this.issues.set(issue.id, issue);
    this.byIdempotencyKey.set(input.idempotencyKey, issue.id);
    return issue;
  }

  async updateIssue(input: { id: string; state?: string; description?: string; priority?: number }): Promise<LinearIssue> {
    faults.maybeThrow('linear', 'updateIssue');
    const issue = this.issues.get(input.id);
    if (!issue) throw new ProviderError('NOT_FOUND', `Linear issue ${input.id} not found`, 'linear');
    if (input.state) issue.state = input.state;
    if (input.description) issue.description = input.description;
    if (input.priority != null) issue.priority = input.priority;
    return { ...issue };
  }

  async addComment(input: { issueId: string; body: string }): Promise<{ id: string; url: string }> {
    faults.maybeThrow('linear', 'addComment');
    const issue = this.issues.get(input.issueId);
    if (!issue) throw new ProviderError('NOT_FOUND', `Linear issue ${input.issueId} not found`, 'linear');
    const list = this.comments.get(input.issueId) ?? [];
    const comment = { id: `cmt_${list.length + 1}`, body: input.body };
    list.push(comment);
    this.comments.set(input.issueId, list);
    return { id: comment.id, url: `${issue.url}#${comment.id}` };
  }

  async getIssue(id: string): Promise<LinearIssue> {
    faults.maybeThrow('linear', 'getIssue');
    const issue = this.issues.get(id);
    if (!issue) throw new ProviderError('NOT_FOUND', `Linear issue ${id} not found`, 'linear');
    return { ...issue };
  }

  async searchIssues(query: string): Promise<LinearIssue[]> {
    faults.maybeThrow('linear', 'searchIssues');
    const q = query.toLowerCase();
    return [...this.issues.values()].filter((i) => `${i.title} ${i.description}`.toLowerCase().includes(q));
  }
}

export class LinearApiProvider implements LinearProvider {
  readonly name = 'linear' as const;
  readonly implementation = 'real' as const;
  readonly mode: ExecutionMode = 'REAL';
  private teamId?: string;
  private readonly byIdempotencyKey = new Map<string, LinearIssue>();

  constructor(
    private readonly apiKey: string,
    private readonly teamKey = process.env.LINEAR_TEAM_KEY ?? '',
  ) {}

  status(): IntegrationStatus {
    return {
      provider: 'linear',
      mode: 'REAL',
      implementation: 'real',
      detail: `Live Linear GraphQL API${this.teamKey ? ` (team ${this.teamKey})` : ''}. Issues and comments are created in the real workspace.`,
      configuredVia: ['LINEAR_API_KEY', 'LINEAR_TEAM_KEY'],
    };
  }

  private async gql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const res = await fetch('https://api.linear.app/graphql', {
      method: 'POST',
      headers: { Authorization: this.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    });
    if (res.status === 401 || res.status === 400) throw new ProviderError('AUTH', 'Linear rejected the API key', 'linear');
    if (res.status === 429) throw new ProviderError('RATE_LIMIT', 'Linear rate limit exceeded', 'linear');
    if (!res.ok) throw new ProviderError('UNAVAILABLE', `Linear ${res.status}`, 'linear');
    const body = (await res.json().catch(() => {
      throw new ProviderError('MALFORMED_RESPONSE', 'Linear returned unparseable JSON', 'linear');
    })) as { data?: T; errors?: { message: string }[] };
    if (body.errors?.length) throw new ProviderError('UNKNOWN', `Linear: ${body.errors[0]!.message}`, 'linear');
    if (!body.data) throw new ProviderError('MALFORMED_RESPONSE', 'Linear response had no data', 'linear');
    return body.data;
  }

  private async resolveTeam(): Promise<string> {
    if (this.teamId) return this.teamId;
    const data = await this.gql<{ teams: { nodes: { id: string; key: string }[] } }>('{ teams(first: 50) { nodes { id key } } }');
    const team = this.teamKey ? data.teams.nodes.find((t) => t.key === this.teamKey) : data.teams.nodes[0];
    if (!team) throw new ProviderError('NOT_FOUND', `Linear team ${this.teamKey || '(first)'} not found`, 'linear');
    this.teamId = team.id;
    return team.id;
  }

  async createIssue(input: { title: string; description: string; priority?: number; labels?: string[]; idempotencyKey: string }): Promise<LinearIssue> {
    faults.maybeThrow('linear', 'createIssue');
    const cached = this.byIdempotencyKey.get(input.idempotencyKey);
    if (cached) return cached;
    const teamId = await this.resolveTeam();
    const data = await this.gql<{ issueCreate: { success: boolean; issue: RawIssue } }>(
      `mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier title description url priority state { name } labels { nodes { name } } } } }`,
      { input: { teamId, title: input.title, description: input.description, priority: input.priority ?? 2 } },
    );
    if (!data.issueCreate.success) throw new ProviderError('UNKNOWN', 'Linear refused to create the issue', 'linear');
    const issue = toIssue(data.issueCreate.issue);
    this.byIdempotencyKey.set(input.idempotencyKey, issue);
    return issue;
  }

  async updateIssue(input: { id: string; state?: string; description?: string; priority?: number }): Promise<LinearIssue> {
    faults.maybeThrow('linear', 'updateIssue');
    const payload: Record<string, unknown> = {};
    if (input.description) payload.description = input.description;
    if (input.priority != null) payload.priority = input.priority;
    if (input.state) {
      const teamId = await this.resolveTeam();
      const states = await this.gql<{ workflowStates: { nodes: { id: string; name: string }[] } }>(
        `query($teamId: ID!) { workflowStates(filter: { team: { id: { eq: $teamId } } }, first: 50) { nodes { id name } } }`,
        { teamId },
      );
      const match = states.workflowStates.nodes.find((s) => s.name.toLowerCase() === input.state!.toLowerCase());
      if (match) payload.stateId = match.id;
    }
    const data = await this.gql<{ issueUpdate: { issue: RawIssue } }>(
      `mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { issue { id identifier title description url priority state { name } labels { nodes { name } } } } }`,
      { id: input.id, input: payload },
    );
    return toIssue(data.issueUpdate.issue);
  }

  async addComment(input: { issueId: string; body: string }): Promise<{ id: string; url: string }> {
    faults.maybeThrow('linear', 'addComment');
    const data = await this.gql<{ commentCreate: { comment: { id: string; url: string } } }>(
      `mutation($input: CommentCreateInput!) { commentCreate(input: $input) { comment { id url } } }`,
      { input: { issueId: input.issueId, body: input.body } },
    );
    return data.commentCreate.comment;
  }

  async getIssue(id: string): Promise<LinearIssue> {
    faults.maybeThrow('linear', 'getIssue');
    const data = await this.gql<{ issue: RawIssue }>(
      `query($id: String!) { issue(id: $id) { id identifier title description url priority state { name } labels { nodes { name } } } }`,
      { id },
    );
    return toIssue(data.issue);
  }

  async searchIssues(query: string): Promise<LinearIssue[]> {
    faults.maybeThrow('linear', 'searchIssues');
    const data = await this.gql<{ searchIssues: { nodes: RawIssue[] } }>(
      `query($term: String!) { searchIssues(term: $term, first: 20) { nodes { id identifier title description url priority state { name } labels { nodes { name } } } } }`,
      { term: query },
    );
    return data.searchIssues.nodes.map(toIssue);
  }
}

interface RawIssue {
  id: string;
  identifier: string;
  title: string;
  description?: string | null;
  url: string;
  priority?: number | null;
  state?: { name: string } | null;
  labels?: { nodes: { name: string }[] } | null;
}

function toIssue(raw: RawIssue): LinearIssue {
  return {
    id: raw.id,
    identifier: raw.identifier,
    title: raw.title,
    description: raw.description ?? '',
    url: raw.url,
    state: raw.state?.name ?? 'Unknown',
    priority: raw.priority ?? 2,
    labels: raw.labels?.nodes.map((l) => l.name) ?? [],
  };
}
