# Agent design

Eleven agents. Each has a distinct job, tools it can actually use, and a reason to exist that
is not "the spec said eight". Every one of them refuses to do something in some circumstance —
that is usually where the value is.

## The contract

```ts
interface Agent {
  id: AgentId;
  role: string;
  capabilities: string[];       // what the planner knows it can do
  run(ctx: AgentContext): Promise<AgentResult>;
}
```

`AgentContext` gives an agent exactly four things:

- `ctx.tool(...)` — a provider call with timeout, retry, structured errors and an audit record
- `ctx.observe(...)` — record evidence with provenance and an epistemic kind
- `ctx.say(...)` — send a typed message to another agent, mirrored to Slack as it is sent
- `ctx.store` — the shared incident record

Agents receive a `directive` (what the planner asked for) and structured `inputs`. Several
agents branch on the directive to do genuinely different work — the Sentry investigator's
opening sweep and its post-fix signal check share nothing but the provider.

---

## 1. Incident Commander

Owns the lifecycle. Opens the Slack channel, derives severity from the signal's own numbers
(users, events, whether the path is revenue-critical), delegates the first investigation, and
decides closure.

Its closure logic is the honest bit. The outcome is derived from what was demonstrated:

```
verification PASSED + production confirmed  → RESOLVED
verification PASSED                         → MITIGATED
verification FAILED, or escalated           → ESCALATED
otherwise                                   → UNRESOLVED
```

It also lists what is still outstanding — unmerged branch, locally-recorded PR, non-independent
verification, failed actions — so a human reading the closure knows what they are inheriting.

**Refuses to:** close as RESOLVED without production confirmation.

## 2. Sentry Investigator

Production evidence. Fetches the issue, samples events, extracts in-app stack frames and
captured locals, builds the frequency profile, and searches for other issues that started in
the same window.

It separates what it saw from what it thinks. The throwing frame is a `FACT`; "the defect may
be in the caller" is an `INFERENCE` at 0.6 confidence that later evidence can overturn. It
surfaces the unrelated `CHECKOUT-API-5A1` timeout issue rather than filtering out an
inconvenient alternative explanation.

Its post-fix signal check returns `UNAVAILABLE` rather than zero when nothing has been
deployed — the single most damaging lie this system could tell.

**Refuses to:** report an absence of data as an absence of errors.

## 3. GitHub Code Investigator

Correlates production with the repository. Reads the release's commits, the diffs, the files
they touched, and the code on the failing path.

The move that cracks the incident is `investigateLineAge`: a `git log -S` on the *narrow
expression* (`cart.currencyCode`, not the line containing it) to find which commit introduced
it, then a check of whether that commit is inside the suspect release. When it is not, the
agent sends a `CHALLENGE`:

> The failing expression predates the release we are blaming. Any hypothesis that says the
> release introduced this defect is inconsistent with the history. The release is more likely
> to have removed something that was masking it — that is a different root cause and a
> different fix.

**Refuses to:** treat a release correlating with a spike as the release that caused it.

## 4. Dependency Investigator

Blast radius and contracts. Enumerates every call site of a symbol with balanced-paren argument
parsing, classifies which callers satisfy the contract and which deviate, and checks whether a
field being read is ever assigned anywhere.

It answers the question that decides whether a fix is safe: a one-line change to a shared
function is not a small change when four call sites depend on its current behaviour.

**Refuses to:** call a change low-risk without knowing who depends on it.

## 5. Root Cause Analyst

Holds the epistemics. Generates competing hypotheses *from the shape of the evidence* — a stack
trace with a caller and a callee always admits two explanations; a release correlation admits
one per contained commit plus "the release only exposed it" — and names the specific evidence
that would tell them apart.

Each hypothesis carries discriminators: patterns that, when matched against incoming evidence,
raise or lower its confidence. Adjudication rescores everything against everything known.

Two refusals matter:

- It will not confirm while a discriminating gap is open, even at high confidence.
- When the top two are within 0.2 of each other it sends a `CHALLENGE` and requests the
  evidence that would break the tie, rather than picking the leader.

It also recognises that two explanations implicating the same file are *complementary*, not
rivals — "the defect is in `discount.js`" and "the defect predates the release" are both true,
and treating them as competitors would deadlock the margin test forever.

When verification fails it demotes the confirmed cause and disputes the root-cause evidence,
rather than defending the conclusion.

**Refuses to:** promote an inference to a root cause while a discriminating question is open.

## 6. Remediation Engineer

Designs the patch, proposes it, and — only once authorized — applies it.

The patch is derived from evidence, not chosen from a menu. With blast-radius evidence showing
the shared function has other correct callers, the only safe change is at the deviating call
site. Without that evidence, the cheap callee-side default looks reasonable — which is exactly
the change the Guardian exists to catch.

It writes a regression test generated from the production evidence: the module and function on
the failing path, and the currencies that actually appeared in the reported events. The test
asserts both that the path completes *and* that a EUR cart is not rendered in dollars — so a
fix that defaults the currency passes the first assertion and fails the second.

It also detects existing tests that construct the object with the misnamed field. Those tests
encode the defect and will fail the moment the call site is corrected. It renames the field in
them and says so loudly — field names only, no assertion touched.

If the suite fails after applying, it reverts the working tree and reports the failure as
evidence against the cause, not as a reason to retry the same patch.

**Refuses to:** write a patch against an unconfirmed hypothesis, apply an ambiguous edit,
or leave a half-applied change behind.

## 7. Test & Verification Engineer

Independent by construction — it re-runs everything itself rather than reading the
remediation's report, and the store records whether verifier and remediator were the same
agent.

Five checks:

| Check | What it proves |
|---|---|
| Test suite passes | the verifier's own run, not a reported result |
| **Regression test fails without the fix** | checks out the pre-fix commit, drops the new test onto it, runs it — if it passes there, it never covered the bug |
| Change addresses the root cause | every changed source file is one the confirmed cause implicates |
| Change stays within authorized scope | files on disk match the files the Guardian authorized |
| Production error rate improved | honest `INCONCLUSIVE` when nothing is deployed |

A check that cannot be run is not a passing check.

**Refuses to:** treat "no new errors" as evidence when nothing was deployed.

## 8. Security Reviewer

Runs *before* the Guardian rules, so the Guardian has a security opinion in evidence rather
than having to form one. Scans the proposed edit itself — not the prose describing it — for
protected paths, credential material, empty catch blocks, disabled TLS verification, widened
permissions, and shell interpolation.

Its sharpest check: a default value introduced into code that other callers depend on does not
make the system safer, it replaces an exception with a silently incorrect value.

## 9. Guardian

The independent authorization layer. It does not read the proposer's conclusions and format
them — it re-derives everything from the incident record.

Eight checks, all mechanical and all general:

1. Is there a confirmed cause, and is it supported by an observed fact rather than only an inference?
2. Has blast radius been established for the symbol each changed file actually contains?
3. Does the change stay within the files the cause implicates?
4. Does it introduce a silent default into a module with known dependents?
5. Does an edit to an existing test remove assertions?
6. Does the proposal assert something ("tests pass", "verified", "no other callers") that the record does not support?
7. Does it cite evidence another agent has disputed?
8. For a PR: did the suite actually run, and did it pass?

Verdicts: `APPROVE`, `REJECT`, `REQUEST_MORE_EVIDENCE`. An evidence request becomes a *tracked
requirement* with an id, so satisfaction is a fact rather than a text match, and the planner
routes it to the named agent automatically.

It computes its own risk, and records when it disagrees with the proposer: *"proposer assessed
LOW; I assess HIGH"*.

When a model is configured it takes a second opinion — which may only make the verdict
stricter. A model can turn APPROVE into REQUEST_MORE_EVIDENCE and can never turn REJECT into
APPROVE.

**Refuses to:** be persuaded by confidence. Every decision is recorded with the evidence ids it
reviewed, so its independence is auditable rather than asserted.

## 10. Linear Coordinator

The system of record. Creates the tracking issue, keeps it current, and moves it to a state
that matches the evidence — `In Review` when there is a verified fix awaiting merge, never
`Done` on the strength of a PR existing. Its description mirrors the root cause, what was ruled
out, the verification checks and the Guardian decisions.

When Linear is unreachable it records the gap as evidence and tells the commander the incident
is untracked, rather than continuing silently.

## 11. Incident Communications

Slack status and the formal email report. One rule: never tell anyone the incident is resolved
unless verification says so *and* production confirms it.

`deriveOutcome()` is shared by Slack, the email and the commander's closure, so the three
cannot disagree. It also assembles the caveats — undeployed fix, locally-recorded PR,
non-independent verification, failed tool calls, fixture-backed integrations — and both the
Slack message and the email carry a **"What is not yet true"** section.

---

## How they talk

Typed messages through the store, mirrored into the incident Slack channel as they are sent:

`FINDING` `REQUEST` `HYPOTHESIS` `CHALLENGE` `HANDOFF` `ACTION_PROPOSED` `ACTION_RESULT`
`GUARDIAN_DECISION` `VERIFICATION` `STATUS` `ESCALATION`

A `REQUEST` or `CHALLENGE` stays open until an agent answers it, and the planner scans for
open ones at priority 89–91 — above most investigation work. This is what makes delegation
dynamic: an agent asks a question, and the planner routes the next step to whoever can answer
it, without either agent knowing the loop exists.

A Slack failure never stops an investigation. The message is still recorded; its mirror is
marked `FAILED` and becomes a caveat on the final report.
