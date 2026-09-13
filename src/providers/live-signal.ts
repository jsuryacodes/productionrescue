import { ProviderError } from '@/core/resilience';
import type { ExecutionMode, IntegrationStatus } from '@/core/types';
import { faults } from './fault';
import type { SentryEvent, SentryEventCountPoint, SentryIssue, SentryProvider, SentryRelease } from './types';
import type { ParsedFailure, RepoFacts, RepoIssue } from './live-repo';

/**
 * Real evidence from a live repository, served through the Sentry provider interface.
 *
 * A failing test and a filed bug report are both "something is going wrong in production code",
 * which is the only thing the investigation agents actually require. Presenting them through
 * the same interface means the code investigator, the dependency investigator, the analyst, the
 * Guardian and the verifier work on a repository they have never seen without a line of
 * repo-specific code.
 *
 * The mode is REAL because the evidence is real — a test that genuinely failed on this machine,
 * or an issue a person genuinely filed. What is *absent* is reported as absent: there is no
 * error-rate time series for a failing unit test, and `getRecentErrorRate` returns null because
 * nothing has been deployed.
 */

export type LiveSignalSource =
  | { kind: 'test-failure'; failure: ParsedFailure; allFailures: ParsedFailure[]; command: string; exitCode: number | null; output: string }
  | { kind: 'github-issue'; issue: RepoIssue; others: RepoIssue[]; frames: SentryEvent['stacktrace']; errorLine: string | null };

export class LiveSignalProvider implements SentryProvider {
  readonly name = 'sentry' as const;
  readonly implementation = 'real' as const;
  readonly mode: ExecutionMode = 'REAL';

  constructor(
    private readonly source: LiveSignalSource,
    private readonly repo: RepoFacts,
    private readonly commits: { sha: string; message: string; date: string }[] = [],
  ) {}

  get signalId(): string {
    return this.source.kind === 'test-failure'
      ? `TEST-${slug(this.source.failure.name)}`
      : `ISSUE-${this.source.issue.number}`;
  }

  status(): IntegrationStatus {
    return {
      provider: 'sentry',
      mode: 'REAL',
      implementation: 'real',
      detail:
        this.source.kind === 'test-failure'
          ? `Live evidence from this repository's own test suite: \`${this.source.command}\` exited ${this.source.exitCode} with ${this.source.allFailures.length} failing test(s). This is a real failure observed on this machine, not telemetry from a hosted service.`
          : `Live evidence from GitHub issue #${this.source.issue.number}, filed by ${this.source.issue.author} on ${this.source.issue.createdAt.slice(0, 10)}. This is a real report from a real person; it has not been reproduced yet.`,
      configuredVia: ['SENTRY_AUTH_TOKEN', 'SENTRY_ORG', 'RESCUE_TARGET_REPO'],
    };
  }

  async getIssue(issueId: string): Promise<SentryIssue> {
    faults.maybeThrow('sentry', 'getIssue');
    if (issueId !== this.signalId) throw new ProviderError('NOT_FOUND', `No live signal with id ${issueId}`, 'sentry');

    if (this.source.kind === 'test-failure') {
      const { failure, allFailures } = this.source;
      return {
        id: this.signalId,
        shortId: this.signalId,
        title: `${failure.errorType}: ${failure.message}`.slice(0, 240),
        culprit: failure.frames.at(-1)?.filename ?? failure.name,
        level: 'error',
        status: 'unresolved',
        // A failing test affects everyone who runs it; claiming a user count would be a fabrication.
        count: allFailures.length,
        userCount: 0,
        firstSeen: this.repo.pushedAt,
        lastSeen: new Date().toISOString(),
        project: this.repo.ref.full,
        permalink: this.repo.ref.url,
        tags: { source: 'test-suite', test: failure.name, runner: this.source.command },
      };
    }

    const { issue } = this.source;
    return {
      id: this.signalId,
      shortId: `#${issue.number}`,
      title: issue.title,
      culprit: this.source.frames.at(-1)?.filename ?? 'reported by a user',
      level: 'error',
      status: 'unresolved',
      count: 1,
      userCount: 1,
      firstSeen: issue.createdAt,
      lastSeen: issue.createdAt,
      project: this.repo.ref.full,
      permalink: issue.url,
      tags: { source: 'github-issue', labels: issue.labels.join(',') || 'none', author: issue.author },
    };
  }

  async listEvents(issueId: string, limit = 10): Promise<SentryEvent[]> {
    faults.maybeThrow('sentry', 'listEvents');
    if (issueId !== this.signalId) throw new ProviderError('NOT_FOUND', `No live signal with id ${issueId}`, 'sentry');

    if (this.source.kind === 'test-failure') {
      return this.source.allFailures.slice(0, limit).map((failure, i) => ({
        id: `${slug(failure.name)}-${i}`,
        issueId: this.signalId,
        timestamp: new Date().toISOString(),
        message: `${failure.errorType}: ${failure.message}`,
        release: this.commits[0]?.sha.slice(0, 12) ?? this.repo.defaultBranch,
        environment: 'test',
        stacktrace: failure.frames,
        tags: { test: failure.name, 'error.type': failure.errorType },
        contexts: { test: { name: failure.name, output: failure.raw.slice(0, 1500) } },
      }));
    }

    const { issue, frames, errorLine } = this.source;
    return [
      {
        id: `issue-${issue.number}`,
        issueId: this.signalId,
        timestamp: issue.createdAt,
        message: errorLine ?? issue.title,
        release: this.commits[0]?.sha.slice(0, 12) ?? this.repo.defaultBranch,
        environment: 'production',
        stacktrace: frames,
        tags: { 'issue.number': String(issue.number), 'issue.author': issue.author },
        contexts: { report: { title: issue.title, body: issue.body.slice(0, 3000), labels: issue.labels } },
      },
    ];
  }

  async getLatestEvent(issueId: string): Promise<SentryEvent> {
    const events = await this.listEvents(issueId, 1);
    const latest = events[0];
    if (!latest) throw new ProviderError('NOT_FOUND', `Signal ${issueId} has no events`, 'sentry');
    return latest;
  }

  /** The repository's recent commits, presented as releases so release correlation still works. */
  async listReleases(project: string, limit = 5): Promise<SentryRelease[]> {
    faults.maybeThrow('sentry', 'listReleases');
    return this.commits.slice(0, limit).map((c) => ({
      version: c.sha.slice(0, 12),
      dateCreated: c.date,
      dateReleased: c.date,
      commits: [c.sha],
      newGroups: 0,
      projects: [project],
    }));
  }

  async getRelease(project: string, version: string): Promise<SentryRelease> {
    faults.maybeThrow('sentry', 'getRelease');
    const found = (await this.listReleases(project, 50)).find((r) => r.version === version || version.startsWith(r.version));
    if (!found) throw new ProviderError('NOT_FOUND', `No commit matching ${version}`, 'sentry');
    return found;
  }

  /**
   * There is no error-rate history for a failing unit test or a filed issue. Returning an
   * invented series would be the single most dishonest thing this provider could do, so it
   * returns nothing and the agents record the absence.
   */
  async getIssueTimeSeries(): Promise<SentryEventCountPoint[]> {
    faults.maybeThrow('sentry', 'getIssueTimeSeries');
    return [];
  }

  /** Nothing has been deployed, so no post-fix production window exists. */
  async getRecentErrorRate(): Promise<{ count: number; since: string } | null> {
    faults.maybeThrow('sentry', 'getRecentErrorRate');
    return null;
  }

  async searchIssues(): Promise<SentryIssue[]> {
    faults.maybeThrow('sentry', 'searchIssues');
    if (this.source.kind !== 'test-failure') return [];
    // Other failing tests in the same run are genuine related signals.
    return Promise.all(
      this.source.allFailures.slice(1, 4).map(async (failure, i) => ({
        id: `TEST-${slug(failure.name)}-${i}`,
        shortId: `TEST-${slug(failure.name)}`,
        title: `${failure.errorType}: ${failure.message}`.slice(0, 200),
        culprit: failure.frames.at(-1)?.filename ?? failure.name,
        level: 'error' as const,
        status: 'unresolved' as const,
        count: 1,
        userCount: 0,
        firstSeen: this.repo.pushedAt,
        lastSeen: new Date().toISOString(),
        project: this.repo.ref.full,
        permalink: this.repo.ref.url,
      })),
    );
  }

  async updateIssueStatus(issueId: string): Promise<SentryIssue> {
    throw new ProviderError('PERMISSION', `Live signals are observations, not records that can be mutated (${issueId}).`, 'sentry');
  }
}

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'failure';
}
