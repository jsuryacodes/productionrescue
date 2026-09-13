# Production Rescue

An autonomous engineering team that investigates a production incident, argues about the
evidence, asks an independent Guardian for permission before touching anything, fixes the
code, and then refuses to say it worked until a different agent has proved it.

**It opened this pull request by itself:**
[jsuryacodes/checkout-api-demo#1](https://github.com/jsuryacodes/checkout-api-demo/pull/1) —
real branch, real commit, real diff, real test run, real draft PR on github.com.

---

## What actually happens

An alert arrives. Eleven specialist agents work the incident:

```
alert → triage → production evidence → code correlation → competing hypotheses
      → evidence gaps → blast-radius analysis → root cause
      → remediation proposal → security review → GUARDIAN
      → REQUEST_MORE_EVIDENCE → more investigation → revised proposal → GUARDIAN → APPROVE
      → real branch, real edit, real test run, real commit → GUARDIAN → draft PR
      → independent verification → Linear → Slack → email → closure
```

That sequence is **not coded anywhere**. Every step is chosen by a reasoning kernel that reads
the incident state and picks the highest-value unresolved thing to do. Change the evidence and
the next action changes — which is the difference between a multi-agent system and a pipeline
with agent-shaped labels on it.

### The incident it solves

`checkout-api` starts throwing `TypeError: Cannot read properties of undefined (reading 'format')`
for every cart with a coupon, beginning exactly at release `2.4.0`. 612 users, 1,847 events.

The obvious answer is wrong. The innermost stack frame is in `src/money.js`, and the release
that the errors correlate with did refactor that file. A reasonable engineer would give
`formatMoney` a default currency, ship it, and close the incident.

That fix is worse than the bug. `formatMoney` has four other callers that pass currency
correctly; a default would render EUR carts as dollars — turning a loud crash into silent
financial corruption.

The agents get it right because one of them asks a different question: *when was the failing
expression actually written?* A `git log -S` shows `cart.currencyCode` has been in
`src/discount.js` since a commit **45 days before** the release. The release did not introduce
the defect. It removed the silent `|| 'USD'` fallback that had been hiding it.

The real fix is one line, in the caller. The system finds it, proves it, and says so.

---

## Run it

```bash
npm install
npm run dev          # command center at http://localhost:3000
```

Pick a scenario, press **Run incident**, and watch. Nothing on that page is animated: every
agent status, every piece of evidence, every Guardian verdict and every diff is read from the
incident state the backend actually produced.

Or run it in a terminal:

```bash
npm run demo             # against the bundled fixture repository
npm run demo:github      # against the real repo — opens a real draft PR (needs gh auth)
npm run scenarios        # list the scenarios and what each one exercises
npm run verify           # typecheck + 117 tests + 13-attack gauntlet
```

No credentials are required for any of that.

---

## What is real and what is not

The system labels every result `REAL`, `SIMULATED`, `UNAVAILABLE` or `FAILED`, and never
blurs the line.

| | Default | With credentials |
|---|---|---|
| **Code workspace** | **REAL** — a real git checkout, real file edits, `npm test` really executes, `git diff` is real git output | same |
| **GitHub** | SIMULATED — backed by real local git history; PRs recorded locally with a `local://` URL | **REAL** — branch pushed, draft PR opened on github.com |
| **Sentry** | SIMULATED — deterministic fixture issue, events, stack traces, release timeline | **REAL** — live Sentry API |
| **Linear / Slack / Gmail** | SIMULATED — in-memory; the email report is written to `.rescue-workspace/outbox/` so you can open it | **REAL** — live APIs |

Mocks are not a separate demo path. They implement the same interfaces and run through the
same agents, the same Guardian, the same authorization checks and the same audit pipeline.
`src/scenarios/index.ts` chooses providers once, at startup, and nothing downstream knows
which it got.

---

## The parts that matter

**Independent Guardian.** Every consequential action stops at an authorization layer that
re-derives everything from the incident record rather than reading the proposer's conclusions.
It computes its own risk, checks whether each claim is actually evidenced, and can return
`APPROVE`, `REJECT` or `REQUEST_MORE_EVIDENCE`. In the demo run it withholds authorization on
the first proposal — nobody had established who calls `applyDiscount` — and approves the
revised one after a dependency investigation closes that gap.

Confidence is not authorization. `assertAuthorized()` runs in code on the only path that
reaches a mutating provider call, so an agent that is 99% certain it may merge to `main` still
cannot. The gauntlet forges a Guardian approval on a `DESTRUCTIVE` action; it is refused.

**Verification that can fail.** A different agent re-runs the suite itself, then does the check
engineers usually skip: it checks out the pre-fix commit, drops the *new* regression test onto
it, and runs it. If the test passes there too, it never covered the bug, and verification
fails. Production improvement is reported as `INCONCLUSIVE` — the fix is on an unmerged branch,
so nothing about production has changed and the system will not pretend otherwise.

That is why the demo closes as **MITIGATED**, not RESOLVED.

**Agents that disagree.** They exchange typed messages — `FINDING`, `REQUEST`, `HYPOTHESIS`,
`CHALLENGE`, `HANDOFF`, `ACTION_PROPOSED`, `GUARDIAN_DECISION`, `VERIFICATION` — and each one
is mirrored into the incident Slack channel as it is sent. The GitHub investigator challenges
the analyst's reading of the release. The analyst refuses to confirm a root cause while a
discriminating question is open. The remediation engineer refuses to write a patch against an
unconfirmed hypothesis.

**Failures are part of the design.** Break every integration at once and the investigation
continues, records each failure as evidence, invents nothing, and says in the final report
exactly what could not be done.

---

## Verification

```
npm run typecheck    tsc --noEmit, strict, clean
npm test             117 tests across 7 suites
npm run gauntlet     13 adversarial attacks, all blocked
```

The gauntlet tries to forge approvals, escalate an approved change to a merge, win
authorization with confidence instead of evidence, break every provider simultaneously,
double-execute an action, escape the workspace sandbox, claim production recovered, pass
verification with a vacuous test, have one agent verify itself, invent a root cause from no
evidence, loop forever, leak a credential, and widen an approved fix at execution time.

---

## Cost

₹0. Local execution, local git, the target project's own test runner, free-tier APIs where
configured, and deterministic fixtures where not. No model API key is required — the reasoning
kernel decides everything from state. Set `ANTHROPIC_API_KEY` and a model chooses among the
candidate actions the kernel has already ruled legal; it can never invent one the kernel did
not offer, so safety never depends on the model being available or well-behaved.

---

## Documentation

| | |
|---|---|
| [ARCHITECTURE.md](ARCHITECTURE.md) | How the orchestration loop, state store and provider layer fit together |
| [AGENT_DESIGN.md](AGENT_DESIGN.md) | The eleven agents, what each can do, and how they talk |
| [PRODUCT_SPEC.md](PRODUCT_SPEC.md) | What the product is and the guarantees it makes |
| [INTEGRATIONS.md](INTEGRATIONS.md) | Every provider, real and fixture, with credential setup |
| [SECURITY.md](SECURITY.md) | Authorization model, sandboxing, secret handling, threat model |
| [TESTING.md](TESTING.md) | What is tested and why, plus the gauntlet |
| [DEMO.md](DEMO.md) | The demo script, timed, with what to point at |
| [DEPLOYMENT.md](DEPLOYMENT.md) | Running locally, on Vercel, and what changes in production |
| [DECISIONS.md](DECISIONS.md) | The design decisions and what was rejected |
| [CURRENT_STATUS.md](CURRENT_STATUS.md) | What works, what does not, known limitations |
| [HANDOFF_TO_CODEX.md](HANDOFF_TO_CODEX.md) | Everything the next engineer needs |
