import { execFileSync } from 'node:child_process';
import type { IntegrationStatus } from '@/core/types';
import { GitHubApiProvider, GitHubLocalProvider } from './github';
import { GmailApiProvider } from './gmail';
import { FileOutboxProvider, ResendProvider } from './email';
import { LinearApiProvider, LinearMockProvider } from './linear';
import { SentryApiProvider, SentryFixtureProvider, type SentryFixtureOptions } from './sentry';
import { SlackApiProvider, SlackMockProvider } from './slack';
import type { Providers } from './types';
import { ApiCodeWorkspace } from './api-workspace';
import { LocalCodeWorkspace } from './workspace';

export * from './types';
export { faults } from './fault';
export { LocalCodeWorkspace } from './workspace';
export { ApiCodeWorkspace } from './api-workspace';

/**
 * Provider selection.
 *
 * A provider is real when its credentials are present, and a deterministic fixture
 * otherwise. Selection happens once, here — no agent ever branches on "are we in demo
 * mode", because there is no demo mode: there is one pipeline with different providers
 * plugged into it.
 */

export interface BuildProvidersOptions {
  /** Force every provider to its mock implementation (tests, reproducible demo). */
  forceMock?: boolean;
  sentryFixture?: SentryFixtureOptions;
  targetRepo?: string;
  cloneUrl?: string;
  testCommand?: string;
  /** Reuse an already-prepared workspace rather than building a new one. */
  workspace?: Providers['workspace'];
}

/**
 * Reads the GitHub token. Prefers an explicit env var; `gh` CLI credentials are used only
 * when RESCUE_USE_GH_CLI is set, so the operator's personal token is never picked up by
 * accident.
 */
function resolveGitHubToken(): string | undefined {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  if (process.env.RESCUE_USE_GH_CLI === '1') {
    try {
      const token = execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      return token || undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function buildProviders(opts: BuildProvidersOptions = {}): Providers {
  const mockOnly = opts.forceMock || process.env.RESCUE_FORCE_MOCK === '1';
  const githubToken = mockOnly ? undefined : resolveGitHubToken();

  // Where there is no git binary — a serverless runtime — the workspace is fetched and
  // published through the GitHub API instead. Both are real checkouts that really run tests;
  // they differ only in how the code arrives and how a commit is written.
  const workspace: Providers['workspace'] = opts.workspace
    ? opts.workspace
    : useApiWorkspace()
      ? new ApiCodeWorkspace(githubToken, process.env.RESCUE_WORKSPACE_DIR ?? '/tmp/rescue-workspace')
      : new LocalCodeWorkspace({
          cloneUrl: mockOnly ? undefined : opts.cloneUrl ?? process.env.RESCUE_CLONE_URL,
          testCommand: opts.testCommand,
        });
  const github = githubToken
    ? new GitHubApiProvider(githubToken, process.env.GITHUB_API_URL, () => workspace.dir())
    : new GitHubLocalProvider(() => workspace.dir());

  const sentryToken = mockOnly ? undefined : process.env.SENTRY_AUTH_TOKEN;
  const sentryOrg = process.env.SENTRY_ORG;
  const sentry = sentryToken && sentryOrg ? new SentryApiProvider(sentryToken, sentryOrg) : new SentryFixtureProvider(opts.sentryFixture);

  const linearKey = mockOnly ? undefined : process.env.LINEAR_API_KEY;
  const linear = linearKey ? new LinearApiProvider(linearKey) : new LinearMockProvider();

  const slackToken = mockOnly ? undefined : process.env.SLACK_BOT_TOKEN;
  const slack = slackToken ? new SlackApiProvider(slackToken) : new SlackMockProvider();

  // Email: Resend needs one key and works from a serverless runtime; Gmail is kept for anyone
  // who would rather send from their own mailbox. With neither, the report is rendered to disk.
  const resendKey = mockOnly ? undefined : process.env.RESEND_API_KEY;
  const mailFrom = process.env.RESCUE_MAIL_FROM ?? 'Production Rescue <onboarding@resend.dev>';
  const gmailReady =
    !mockOnly &&
    process.env.GMAIL_CLIENT_ID &&
    process.env.GMAIL_CLIENT_SECRET &&
    process.env.GMAIL_REFRESH_TOKEN &&
    process.env.GMAIL_SENDER;

  const gmail = resendKey
    ? new ResendProvider(resendKey, mailFrom)
    : gmailReady
      ? new GmailApiProvider(
          process.env.GMAIL_CLIENT_ID!,
          process.env.GMAIL_CLIENT_SECRET!,
          process.env.GMAIL_REFRESH_TOKEN!,
          process.env.GMAIL_SENDER!,
        )
      : new FileOutboxProvider();

  return { sentry, github, linear, slack, gmail, workspace };
}

/**
 * True when this runtime cannot shell out to git. Explicitly overridable so the API path can
 * be exercised locally rather than only discovered in production.
 */
function useApiWorkspace(): boolean {
  if (process.env.RESCUE_WORKSPACE_MODE === 'api') return true;
  if (process.env.RESCUE_WORKSPACE_MODE === 'local') return false;
  return Boolean(process.env.VERCEL);
}

export function integrationStatuses(providers: Providers): IntegrationStatus[] {
  return [providers.sentry, providers.github, providers.linear, providers.slack, providers.gmail, providers.workspace].map((p) => p.status());
}

/** Env var *names* only — used by the UI and docs so nothing leaks a value. */
export const INTEGRATION_ENV_VARS = {
  github: ['GITHUB_TOKEN', 'RESCUE_USE_GH_CLI', 'RESCUE_TARGET_REPO', 'RESCUE_CLONE_URL'],
  sentry: ['SENTRY_AUTH_TOKEN', 'SENTRY_ORG', 'SENTRY_PROJECT', 'SENTRY_ISSUE_ID'],
  linear: ['LINEAR_API_KEY', 'LINEAR_TEAM_KEY'],
  slack: ['SLACK_BOT_TOKEN', 'SLACK_INCIDENT_CHANNEL'],
  gmail: ['RESEND_API_KEY', 'RESCUE_MAIL_FROM', 'GMAIL_CLIENT_ID', 'GMAIL_CLIENT_SECRET', 'GMAIL_REFRESH_TOKEN', 'GMAIL_SENDER', 'RESCUE_REPORT_TO'],
  runtime: ['RESCUE_WORKSPACE_DIR', 'RESCUE_TEST_COMMAND', 'RESCUE_FORCE_MOCK', 'RESCUE_FAULTS'],
} as const;
