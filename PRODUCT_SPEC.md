# Product spec

## What it is

An autonomous incident response system for engineering teams. It takes a production alert and
carries it to a defensible conclusion: a diagnosed root cause, a reviewed code fix, an
independently verified result, and an honest statement of what is still outstanding.

## Who it is for

The on-call engineer who gets paged at 03:00 for a regression in a service they did not write.
The work between "alert fires" and "someone understands what broke" is mechanical — read the
stack trace, find the release, read the diff, check who else calls this — and it is exactly
the work that is slowest at 03:00.

## What it guarantees

These are enforced in code and covered by tests, not aspirations.

1. **No consequential action without independent authorization.** Every code modification,
   pull request, merge or deploy stops at a Guardian that re-derives its own view of the
   evidence. `assertAuthorized()` runs on the only path to a mutating provider call.
2. **Confidence is never authorization.** An agent that is certain has exactly the same
   permissions as one that is unsure.
3. **Nothing is claimed that was not observed.** Evidence is typed FACT / INFERENCE /
   HYPOTHESIS / RECOMMENDATION / ACTION / VERIFICATION, and the Guardian rejects proposals
   whose prose outruns the record.
4. **A fix is not verified until a different agent verifies it**, including proving the new
   regression test fails against the pre-fix code.
5. **Production is never declared recovered without production data.** An undeployed fix
   closes as MITIGATED.
6. **Every result is labelled REAL, SIMULATED, UNAVAILABLE or FAILED.**
7. **Failures degrade the response; they do not derail it, and they appear in the report.**
8. **Repeated execution of the same logical action is refused.**
9. **Everything is auditable** — a strictly-sequenced event for every decision, tool call,
   retry, evidence record and authorization.

## What it explicitly will not do

- Merge or deploy without an explicit human grant.
- Perform any `DESTRUCTIVE` action. That class is forbidden by policy and cannot be authorized
  by any agent or any Guardian decision.
- Modify `.env` files, git internals, key material, `secrets/`, CI workflow definitions or
  `node_modules/`.
- Push directly to `main`, `master`, `production` or `release`.
- Weaken an existing test to make a suite pass.
- Change more than eight files or four hundred lines in one automated remediation.

## Scope

**In scope.** Error-shaped incidents in a repository whose test suite runs with one command:
regressions, null/undefined faults, contract mismatches, misnamed fields, bad call sites.

**Out of scope for now.** Infrastructure incidents with no code correlate, multi-repository
causes, performance regressions without a failing test, and anything whose fix cannot be
demonstrated by a test.

## Success criteria

| | Target | Actual (demo scenario) |
|---|---|---|
| Correct root cause on an ambiguous incident | yes | yes — refutes the obvious answer |
| Real code change in a real repository | yes | 1 source file, +1/−1, real commit |
| Regression test that provably catches the bug | yes | fails at `main`, passes on the branch |
| Independent verification | yes | different agent, 5 checks |
| Guardian withholds authorization at least once | yes | REQUEST_MORE_EVIDENCE → APPROVE |
| Wall-clock, full speed | < 30s | ~2s local, ~6s against github.com |
| Incremental cost | ₹0 | ₹0 |
