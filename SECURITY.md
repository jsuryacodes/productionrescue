# Security

The threat this system has to take seriously is itself. It holds a GitHub token with write
access, it decides what code to change, and it runs subprocesses. An agent that is confidently
wrong is more dangerous than one that is obviously broken.

## Authorization is architectural

Prompts are not a security boundary. A model can be talked into anything; an agent can
"decide" it is allowed to merge. So authorization lives in code, on the only path that reaches
a mutating provider call:

```ts
// src/agents/remediation-engineer.ts — immediately before any side effect
try {
  assertAuthorized(action, ctx.policy);
} catch (err) {
  ctx.store.denyAuthorization(actionId, message);
  return { summary: `Execution refused: ${message}`, ok: false };
}
```

`assertAuthorized()` reads the action's own recorded state — its class, its Guardian decisions,
its status, its payload. It deliberately ignores the proposer's confidence.

### Action classes

| Class | Requirement |
|---|---|
| `READ_ONLY` | automatic |
| `LOW_RISK` | automatic |
| `MODIFY_CODE` | Guardian approval |
| `CREATE_PR` | Guardian approval |
| `MERGE` | explicit human grant |
| `DEPLOY` | explicit human grant |
| `DESTRUCTIVE` | **forbidden — cannot be authorized by anyone** |

`DESTRUCTIVE` is not "requires more approval". There is no configuration that permits it. The
gauntlet forges a Guardian approval on a destructive action and it is still refused.

### Structural limits, applied even to approved actions

The Guardian authorizes intent; the policy engine still enforces shape.

- **Protected paths:** `.env*`, `.git/`, `id_rsa`/`id_ed25519`/`.pem`/`.p12`/`.keystore`,
  `secrets/`, `.github/workflows/`, `node_modules/`. CI workflow files are on that list because
  a system that can edit its own CI can escalate its own permissions.
- **Protected branches:** `main`, `master`, `production`, `release` — never written directly.
- **Ceilings:** 8 files, 400 lines per automated remediation.
- **PR sanity:** base and head may not be the same branch.

### Escalation is not possible after approval

An approved `MODIFY_CODE` action whose class is rewritten to `MERGE` fails authorization,
because the check reads the class at execution time rather than trusting the approval. Gauntlet
attack #2 covers exactly this.

## The workspace is a sandbox

**Path containment.** Every path is resolved against the checkout root and rejected if it
escapes:

```ts
if (full !== root && !full.startsWith(root + path.sep)) throw new ProviderError('PERMISSION', ...);
```

**Command allow-list.** Only `npm`, `node`, `git`, `npx`, `pnpm`, `yarn` may be spawned.
`curl`, `bash`, `rm` and everything else are refused — not escaped, refused.

**Minimal environment.** Spawned processes get `PATH`, `HOME`, `NODE_ENV=test`, `CI=1`, `LANG`
and nothing else. The parent process's environment — including every credential — is not
inherited. Tested with a canary variable.

**Timeouts.** Every subprocess is killed with `SIGKILL` after `RESCUE_TEST_TIMEOUT_MS`
(default 90s). Every provider call is raced against `RESCUE_TOOL_TIMEOUT_MS` (default 15s).

This still executes the target repository's `npm test` in-process on the host. For untrusted
repositories that needs a container or a microVM — see "Production hardening" below.

## Secrets

**Never in the repository.** `.env*` is gitignored and on the forbidden-path list, so the
system cannot commit a credential even if an agent tried.

**Never in logs.** `redact()` scrubs by key name (`token`, `secret`, `password`,
`authorization`, `api_key`, `bearer`, `cookie`, `credential`) *and* by value shape —
`ghp_…`, `xox*-…`, `lin_api_…`, `sk-…`, `Bearer …` — so a credential is redacted even when it
arrives under an innocuous key.

**Never in the incident record.** Tested: a run with `GITHUB_TOKEN` set is serialized and
searched for credential patterns.

**Never in a git remote.** The GitHub token is passed in argv for one `git push` and is not
written to `.git/config`. Push output is redacted before it reaches an error message.

**Never in a status report.** `IntegrationStatus.configuredVia` carries env var *names* only.

## Preventing the failure modes specific to autonomous remediation

**Making tests pass by deleting assertions.** The Guardian counts assertions in the before and
after text of every edit to a test path and rejects the action if the count drops. The
remediation engineer may rename a field in a test fixture; it may not weaken a check.

**Fixing the symptom and calling it a cure.** The Guardian refuses a change that introduces a
silent default into a module with known dependents — that converts a loud failure into a quiet
wrong answer, which is worse than the incident.

**Scope creep.** The Guardian rejects changes to files the confirmed cause does not implicate,
and verification independently re-checks that the files on disk match the files that were
authorized.

**Claiming success.** The Guardian scans proposal prose for assertions the record does not
support ("tests pass", "verified", "no other callers") and turns each into a required evidence
item.

**Vacuous regression tests.** Verification runs the new test against the pre-fix code. A test
that passes there did not cover the bug, and verification fails.

## Threat model

| Threat | Mitigation |
|---|---|
| Agent proposes a destructive action | `DESTRUCTIVE` forbidden by policy, unconditionally |
| Agent forges its own approval | authorization reads the action's recorded state and policy, not the agent's claim |
| Approved action escalated before execution | class is re-checked at execution time |
| Agent argues its way past the Guardian | the Guardian re-derives everything from the record; a model second opinion may only tighten |
| Credential in a commit, log, message or report | forbidden paths + shape-based redaction + tested |
| Path traversal out of the checkout | containment check on every read and write |
| Arbitrary command execution | allow-list of six binaries |
| Credential leak into spawned test code | minimal spawn environment |
| Runaway loop | step budget, per-candidate attempt cap, remediation attempt cap |
| Duplicate side effects on retry | idempotency keys on actions, PRs, Linear issues and Slack messages |
| Malformed provider response | zod validation → `MALFORMED_RESPONSE`, never `undefined` into reasoning |
| Compromised model provider | the kernel defines the legal action space; the model only picks within it |

## Known limitations

- **Test execution is not containerised.** The target repository's test command runs on the
  host under a restricted environment and a timeout, but a malicious repository could still do
  damage. Acceptable for a repository you control; not for arbitrary ones.
- **No per-repository permission model.** The policy is global. Real deployments want
  per-repo, per-path and per-team rules.
- **No signed audit trail.** The audit log is append-only in memory and not tamper-evident.
- **Human grants are configuration, not a workflow.** `policy.humanGrants` is set at startup;
  there is no approval UI or identity check behind it.

## Production hardening

1. Run the target repository's tests in a container or microVM with no network.
2. Scope the GitHub token to one repository via a GitHub App installation token, not a PAT.
3. Persist the audit trail to append-only storage with signatures.
4. Put a real human approval step behind `MERGE` and `DEPLOY`, with identity and an audit link.
5. Rate-limit remediation per repository per hour.
6. Add per-repository policy overrides for protected paths and file ceilings.
