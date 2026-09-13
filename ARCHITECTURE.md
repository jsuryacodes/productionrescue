# Architecture

## The shape of it

```
                         ┌──────────────────────────────┐
  incident signal  ───▶  │      Orchestrator loop       │
                         │  reason → dispatch → record  │
                         └──────────────┬───────────────┘
                                        │ asks
                         ┌──────────────▼───────────────┐
                         │      Reasoning kernel        │  ← reads state, emits candidates,
                         │  (LlmPlanner wraps it when   │    scores them, picks one
                         │   a model key is present)    │
                         └──────────────┬───────────────┘
                                        │ names an agent
        ┌───────────────────────────────▼────────────────────────────────┐
        │  11 agents — each reads and writes the shared incident store   │
        └───────────────────────────────┬────────────────────────────────┘
                                        │ every call goes through
                         ┌──────────────▼───────────────┐
                         │  runTool: timeout, retry,    │
                         │  structured errors, audit    │
                         └──────────────┬───────────────┘
                                        │
     ┌──────────┬──────────┬────────────┼────────────┬──────────┬──────────┐
  Sentry     GitHub      Linear       Slack       Gmail    CodeWorkspace
  real|fix   real|git    real|mem     real|mem    real|file    always real
```

Mutating provider calls additionally pass `assertAuthorized()`, which throws unless the action
carries a Guardian approval and satisfies policy.

## The loop

`src/core/orchestrator.ts` is 150 lines and contains no incident knowledge. It does not know
what a Sentry issue is, what order investigations happen in, or when a fix is ready:

```ts
while (steps < maxSteps) {
  const decision = await planner.plan({ store, config });   // reason
  store.recordPlannerDecision(decision);                    // audit
  if (decision.done) break;
  const agent = AGENT_REGISTRY.get(decision.agent);
  const result = await agent.run(createAgentContext({ ... }));  // act
  store.record(result.ok ? 'AGENT_COMPLETED' : 'AGENT_FAILED', ...);  // observe
}
```

Every branch in the incident response comes from state, not from control flow here. An agent
that throws is recorded as a failed step; the loop continues, because one broken agent is not
a reason to abandon an incident.

## The reasoning kernel

`src/core/planner.ts`. On each step it derives the set of things that are *currently
unresolved* and turns each into a scored candidate:

| Trigger read from state | Candidate | Score |
|---|---|---|
| no evidence, phase TRIAGE | commander triages | 100 |
| evidence says the issue is already resolved upstream | commander closes as duplicate | 97 |
| code change pending, no security review | security reviewer | 99 |
| action `PENDING_GUARDIAN` | guardian | 98 |
| action `APPROVED`, not executed | the proposing agent executes | 96 |
| Guardian `REQUEST_MORE_EVIDENCE` with an unmet requirement | the agent the Guardian named | 95 |
| all Guardian requirements met | remediation engineer redesigns | 94 |
| remediation failed its own tests | analyst re-examines | 93 |
| verification `FAILED` | analyst reopens | 93 |
| unanswered `CHALLENGE` / `REQUEST` message | the addressee | 91 / 89 |
| contradictory evidence | analyst arbitrates | 90 |
| unmet evidence requirement on a live hypothesis | the agent the requirement names | 80 + confidence |
| production evidence missing | sentry investigator | 88 |
| production evidence uncorrelated with code | github investigator | 87 |
| ≥3 facts, no hypotheses | analyst forms hypotheses | 86 |
| every gap closed, nothing confirmed | analyst adjudicates | 85 |
| root cause confirmed, no remediation in flight | remediation engineer | 84 |
| remediation applied, unverified | verification engineer | 83 |
| verification settled, Linear stale | linear coordinator | 72–74 |
| verified outcome not communicated | comms agent | 70 |
| everything settled | commander closes | 68 |

Repeated work loses 25 points per prior attempt and is dropped after three, which is what
stops a loop without a hardcoded sequence. The top six candidates and their scores are written
into the audit trail on every step, so "is it really dynamic?" is answerable from the record
rather than from a claim.

`LlmPlanner` wraps the kernel when a model key is configured: the kernel produces the legal
action space, the model picks within it. A model that is unavailable, returns malformed JSON,
or names an option the kernel did not offer falls back to the kernel's own ranking. Safety
never depends on the model.

## Shared state

`src/core/state.ts`. One `IncidentStore` per incident. Agents do not pass findings to each
other through conversation context — they read and write this:

- `evidence[]` — every claim, with `kind` (FACT / INFERENCE / HYPOTHESIS / RECOMMENDATION /
  ACTION / VERIFICATION), source, producing agent, provider, tool, ref, confidence and
  execution mode
- `hypotheses[]` — competing explanations, each with the specific evidence requirements that
  would settle it
- `messages[]` — typed inter-agent messages, each mirrored to Slack as it is sent
- `actions[]` — proposals with their action class, risk, idempotency key and Guardian decisions
- `toolExecutions[]` — every provider call including retries and error classes
- `remediation` / `verification` — branch, commit, files, diffs, test runs, PR, checks
- `audit[]` — a strictly-sequenced event for every mutation

Every mutation appends an audit event and emits `change`, which is what the UI streams. There
is no second source of truth for the UI to drift away from.

## Evidence and epistemics

The type system distinguishes what was observed from what was concluded. `ctx.observe()`
requires a `kind`, and the Guardian will not authorize a change whose root cause is supported
only by `INFERENCE` with no `FACT` behind it.

A hypothesis carries `requiredEvidence[]` — named gaps, each assigned to an agent that can
close it. Those gaps are the planner's main work queue, and they are why evidence drives the
next action: the analyst does not say "now investigate dependencies", it says "this hypothesis
cannot be settled without knowing every caller of `formatMoney`", and the planner routes that
to whoever can answer it.

## Authorization

`src/core/authz.ts` defines seven action classes and what each requires:

```
READ_ONLY    auto        LOW_RISK   auto
MODIFY_CODE  guardian    CREATE_PR  guardian
MERGE        human       DEPLOY     human
DESTRUCTIVE  forbidden
```

Plus structural limits that apply even to an approved action: protected paths (`.env`,
`.git/`, keys, `secrets/`, `.github/workflows/`, `node_modules/`), protected branches, a file
count ceiling, and a same-branch PR check.

`assertAuthorized()` is called by the executor immediately before any side effect, from the
action's own recorded state. It deliberately ignores the proposer's confidence.

## Providers

`src/providers/*`. Agents depend only on the interfaces in `types.ts`. Selection happens once
in `buildProviders()`: real when credentials exist, deterministic fixture otherwise.

`CodeWorkspaceProvider` is the interesting one — it is always real. A real checkout on disk,
real `git checkout -b`, real file writes, a real `npm test` subprocess, real `git diff`. When
GitHub is a fixture, what is simulated is the *hosting*, not the code: commits, diffs, file
contents and `git log -S` results are genuine git output from a genuine repository.

`runTool()` wraps every call with a timeout, exponential-backoff retries for retryable error
classes only, structured error classification, and a `ToolExecution` record written whether it
succeeded or failed.

`faults` injects specific failures by `provider.tool` with an optional count, which is how the
failure paths are actually exercised rather than asserted about.

## Frontend

Next.js App Router, one page. `POST /api/incidents` starts a run in a background task;
`GET /api/incidents/:id/stream` is server-sent events pushing a full state snapshot on each
audit burst (coalesced to 120ms). A whole-state push means the UI cannot drift out of sync
with the backend, which is the one thing it must never do.

The page groups the audit trail into planner steps and renders, per step, the decision, the
alternatives considered with their scores, and the evidence, hypotheses, Guardian decisions and
test runs that step produced.

## Layout

```
src/
  core/         types, state store, planner, orchestrator, authz, resilience, llm, logger
  agents/       eleven agents + registry
  providers/    interfaces, real + fixture implementations, workspace, fault injection
  scenarios/    incident inputs (signals, fixture overrides, faults, policy)
  server/       run registry
  app/          command center + API routes
  cli/          rescue (run an incident), gauntlet (attack the system)
demo-target/    the checkout-api service, with its real defect
tests/          7 suites, 117 tests
```
