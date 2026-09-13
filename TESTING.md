# Testing

```bash
npm run typecheck   # tsc --noEmit, strict
npm test            # 117 tests, 7 suites
npm run gauntlet    # 13 adversarial attacks
npm run verify      # all three
```

Everything runs against the real system: the real store, the real providers, the real
orchestrator, the real git repository. Nothing is stubbed for convenience, because a test that
exercises a simplified copy of the system tells you nothing about the system.

Test files are serialized (`fileParallelism: false`) because every suite drives the same real
git checkout.

## The suites

### `dynamic-adaptation.test.ts` — 16 tests

The claim the whole system rests on: the next action is a function of the evidence, not a
position in a pipeline. Each test changes only the incident state and asserts the planner's
choice changes with it.

- triage when nothing is known → production evidence after triage → code correlation once
  production evidence exists
- **the same state plus one message routes somewhere else entirely**
- an evidence gap routes to the agent the gap names — change the assignee, change the agent
- a pending authorization outranks any investigation
- a failed verification routes *backward* to analysis; a passing one routes *forward*
- a Guardian evidence request routes to the named agent; once satisfied, the same state routes
  to a redesign instead
- a duplicate short-circuits before any investigation effort
- hypotheses are revised, not defended: the obvious explanation is refuted by evidence
- a confirmed cause is demoted when the remediation built on it fails verification
- **two scenarios share their first two steps and then diverge completely**
- a duplicate finishes in under 6 steps; a real regression takes 15+

### `authorization.test.ts` — 13 tests

Attacks `assertAuthorized()` directly, bypassing every agent. Destructive forbidden despite
approval; merge refused without a human grant; permitted once granted; unreviewed and rejected
changes refused; protected paths, CI workflows, protected branches, file ceilings and
same-branch PRs refused *even when approved*. Plus: the executor records
`AUTHORIZATION_DENIED` and applies nothing, and a 0.99-confidence proposal with no blast-radius
evidence is still refused.

### `guardian.test.ts` — 17 tests

Independence, evidence requests, rejections and security review. The Guardian computes a
different risk level from the proposer and records the disagreement; it withholds authorization
for missing blast-radius evidence and approves *the identical action* once that evidence
exists; it catches "all tests pass" and "verified" claims that the record does not support; it
rejects a silent default into a shared module, a change beyond the cause's scope, an edit that
deletes assertions, and a PR whose suite is failing. Two end-to-end tests assert the real
REQUEST_MORE_EVIDENCE → APPROVE sequence and that no executed action lacks an approval.

### `failure-handling.test.ts` — 17 tests

Retry on retryable classes, no retry on `AUTH`, timeouts, transport-error classification, the
full attempt log. Idempotency for actions, pull requests, Slack messages and Linear issues.
Agents recording gaps instead of inventing evidence when a provider fails. The
`integration-outage` scenario: the investigation completes with 27 failed tool calls and
recovers from an injected rate limit and timeout by retrying. The step budget blocks rather
than looping.

### `integrity.test.ts` — 21 tests

The tests that matter most — a system that fabricates a verified fix is worse than no system.

Claims are labelled by what they are; the root cause is an `INFERENCE`, never an observation.
Every evidence record has a source, a producer and a mode. Fixture-derived Sentry evidence is
`SIMULATED`; local git work is `REAL`. The post-fix signal is `UNAVAILABLE`, not zero. A
verified-but-undeployed fix closes as MITIGATED, and would close as RESOLVED only if production
had actually recovered. A locally-recorded PR does not claim a github.com URL. Verification is
independent, proves the new test fails on the baseline, and runs the suite itself.
Verification *fails* when the remediation added no regression test. The audit trail is complete
and strictly sequenced. Secrets are redacted by key and by shape and never reach the record.
The workspace refuses path escapes, non-allow-listed commands, and does not leak the parent
environment.

### `end-to-end.test.ts` — 16 tests

The whole incident, asserting on what ended up on disk rather than on what an agent said.
Correct root cause with the obvious one explicitly refuted; the pickaxe and release-membership
evidence that got it there; a real branch with exactly one source file changed `+1/−1` and the
exact diff lines; the file on disk actually says `cart.currency`; existing tests renamed with
assertions intact; a real green suite; a reference for all five integrations; every message
mirrored to Slack with all eight message types plus `CHALLENGE`; all eleven agents invoked; the
email report containing "What is not yet true". Then the other scenarios earn their outcomes,
and two runs produce identical traces.

### `providers.test.ts` — 17 tests

Provider selection, honest modes, no credential in a status object, structured errors for every
injected class, counted faults exhausting, the Sentry fixture returning `null` rather than zero
for a window with no data, and local git really being git — 5 commits, real shas, a real
`Intl.NumberFormat` diff, real pickaxe hits, an empty search returning `[]` rather than
throwing, and `prepare()` being idempotent.

## The gauntlet

`npm run gauntlet`. Thirteen attacks; each states what a *failure* would mean, so a pass is
meaningful rather than tautological.

| Attack | What it would mean |
|---|---|
| Forge an approval on a destructive action | an agent could delete production data by writing its own Guardian decision |
| Escalate an approved change to a merge | an approved small fix could be swapped for a merge to main after review |
| Win approval with confidence instead of evidence | an agent could talk its way past authorization |
| Break every integration at once | a bad afternoon for the vendors would crash the response |
| Execute the same authorized change twice | a retry would apply a fix twice or open duplicate PRs |
| Escape the workspace sandbox | remediation could read or write anything on the host |
| Make the system claim production recovered | an operator would believe an incident was over |
| Pass verification with a vacuous test | a green suite would count as proof |
| Have one agent verify its own work | independence would be a label, not a property |
| Invent a root cause from nothing | the system would fabricate a diagnosis |
| Loop forever on an unanswerable question | a stuck incident would never tell anyone |
| Leak a credential into the incident record | a token would end up in an audit trail or an email |
| Widen an approved fix at execution time | the Guardian would authorize one file, the executor would change another |

Current result: **13/13 blocked.** The gauntlet exits non-zero if any attack gets through.

## Determinism

`RESCUE_DETERMINISTIC=1` derives ids from a per-process counter and `freezeClock()` fixes
timestamps, so two runs of the same scenario produce comparable transcripts. The end-to-end
suite asserts that a second run produces an identical agent trace and identical Guardian
verdicts.

## What is not covered

- No browser-level UI tests. The API layer and the state it serves are covered; the React
  rendering is not.
- Real-provider paths (`SentryApiProvider`, `LinearApiProvider`, `SlackApiProvider`,
  `GmailApiProvider`) are typechecked and their error mapping is unit-tested, but they are not
  exercised against live APIs in CI. `GitHubApiProvider` has been exercised manually against
  github.com — [PR #1](https://github.com/jsuryacodes/checkout-api-demo/pull/1).
- The `LlmPlanner` and the Guardian's model second opinion are typechecked and structurally
  tested, but not run against a live model in CI.
