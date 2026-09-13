# Integrations

Every integration has two implementations behind one interface. Selection happens once, in
`buildProviders()` (`src/providers/index.ts`), based on whether credentials are present. No
agent ever branches on which one it got.

| Provider | Real implementation | Fixture implementation | Reported as |
|---|---|---|---|
| GitHub | `api.github.com` + `git push` | the real local git repository | REAL / SIMULATED |
| Sentry | `sentry.io` REST API | deterministic issue, events, releases, time series | REAL / SIMULATED |
| Linear | GraphQL API | in-memory workspace | REAL / SIMULATED |
| Slack | Web API | in-memory channel, fully readable | REAL / SIMULATED |
| Gmail | Gmail REST API via OAuth refresh token | writes the rendered MIME to `.rescue-workspace/outbox/` | REAL / SIMULATED |
| Code workspace | real git checkout + real test runner | — | **always REAL** |

## The code workspace is always real

This is the part that makes "GitHub remediation" meaningful rather than a claim. Regardless of
credentials:

- `git clone` or a materialised repository with genuine commit history and tags
- real `git checkout -b`, real file writes, real `git add` / `git commit`
- `npm test` spawned as a real subprocess against the target project's own runner
- `git diff` output is real git output
- `git log -S` pickaxe history is real git history

When GitHub is a fixture, what is simulated is the *hosting* — commits, diffs, file contents
and history are genuine. A locally-recorded pull request gets a `local://` URL, never a
`github.com` one, and the final report says so explicitly.

---

## GitHub

**Real mode.** Set `GITHUB_TOKEN` (scope: `repo`), or `RESCUE_USE_GH_CLI=1` to reuse the `gh`
CLI's credentials. The CLI path is opt-in on purpose: an operator's personal token should never
be picked up implicitly.

```bash
RESCUE_USE_GH_CLI=1 \
RESCUE_TARGET_REPO=jsuryacodes/checkout-api-demo \
RESCUE_CLONE_URL=https://github.com/jsuryacodes/checkout-api-demo.git \
npm run rescue -- --scenario checkout-discount-regression
```

or just `npm run demo:github`.

**What it does for real:** reads repo metadata, commits, diffs, file contents, code search and
open PRs; pushes a branch with `--force-with-lease`; opens a **draft** pull request.

**Idempotency:** the PR cache is keyed on the action's idempotency key, and before creating one
it checks GitHub for an existing open PR with the same head and base. Re-running the demo
updates the same branch and reuses the same PR rather than opening a second.

**Token handling:** the token is passed in argv for a single `git push` and never written into
the repository's stored remote config. Error output is redacted before it reaches a log.

**Failure classes:** 401 → `AUTH`, 403 with `x-ratelimit-remaining: 0` → `RATE_LIMIT`, other
403 → `PERMISSION`, 404 → `NOT_FOUND`, 422 → `CONFLICT`.

## Sentry

**Real mode.** `SENTRY_AUTH_TOKEN` + `SENTRY_ORG` (both required). Token scopes:
`project:read`, `event:read`, and `project:write` only if you want the system to resolve
issues.

**Fixture mode.** A complete incident: issue `CHECKOUT-API-4F2` with 1,847 events across 612
users, three sampled events with in-app stack frames and captured locals, a release timeline
that steps from zero to non-zero exactly at `2.4.0`, and a second unrelated issue that started
in the same window so there is a genuine alternative explanation on the table.

The fixture references **real commit shas** — `buildScenario` materialises the repository
first, reads its `git log`, and resolves the release's commit subjects to actual shas. The
Sentry evidence therefore points at commits an agent can really inspect.

Responses from the real API are validated with zod; a response that fails validation is raised
as `MALFORMED_RESPONSE` rather than feeding `undefined` into an agent's reasoning.

## Linear

**Real mode.** `LINEAR_API_KEY` (Settings → API → Personal API key). `LINEAR_TEAM_KEY` is the
short prefix such as `OPS`; omit it to use the first team the key can see. The provider
resolves the team id and the workflow state id by name.

**What it does:** creates the incident issue, keeps its description current with root cause,
ruled-out hypotheses, verification checks and Guardian decisions, moves it to a state that
matches the evidence, and comments the audit summary.

Creation is idempotent per incident id.

## Slack

**Real mode.** `SLACK_BOT_TOKEN` (`xoxb-…`) with `chat:write`, `channels:read`,
`channels:history`. Add `channels:manage` only if you want the agents to create the incident
channel; otherwise set `SLACK_INCIDENT_CHANNEL` to an existing channel ID and they will post
there.

Slack is the collaboration layer, not a notification sink. Every inter-agent message is
mirrored as it is sent, with the sender as the username and a reference line naming the
evidence, hypothesis or action it cites. The channel transcript *is* the record of how the
agents reasoned together.

A Slack failure never stops an investigation: the message is still recorded, its mirror is
marked `FAILED`, and that becomes a caveat on the final report.

## Gmail

**Real mode.** `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, `GMAIL_REFRESH_TOKEN`, `GMAIL_SENDER`.
Uses the Gmail REST API with an OAuth refresh token — no SDK dependency and no SMTP password
on disk. Scope: `https://www.googleapis.com/auth/gmail.send`.

**Fixture mode.** Writes the exact MIME body it would have sent to
`.rescue-workspace/outbox/report-NNN.html`, prefixed with `<!-- SIMULATED: not delivered -->`.
The report is a real artefact you can open; it is simply not delivered.

The report carries the root cause, what was ruled out, the files changed, the test results,
every Guardian decision, and a **"What is not yet true"** section.

---

## Failure injection

Real integrations fail in ways that are hard to reproduce on demand, so every provider call
runs through `faults.maybeThrow()`:

```bash
RESCUE_FAULTS='slack.*=UNAVAILABLE,linear.createIssue=AUTH,github.createPullRequest=RATE_LIMIT:1' npm run demo
```

`provider.tool=CLASS[:count]`. The trailing count fails only the first *n* calls, which is how
retry-and-recover is exercised rather than asserted about. The `integration-outage` scenario
uses exactly this.

## Adding a provider

1. Add the interface to `src/providers/types.ts`.
2. Implement `XApiProvider` and `XMockProvider` in `src/providers/x.ts`. Both must implement
   `status()` and raise `ProviderError` with a real error class.
3. Wire selection into `buildProviders()`.
4. Agents call it through `ctx.tool({ provider, tool, fn })` — never directly.
