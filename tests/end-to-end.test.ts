import { describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import { exec } from '@/providers/workspace';
import { agentTrace, guardianVerdicts, runScenario } from './helpers';
import { SCENARIOS } from '@/scenarios';

/**
 * Whole-incident behaviour. These run the real orchestrator against the real repository and
 * assert on what actually ended up on disk, not on what an agent said it did.
 */

describe('checkout-discount-regression — the full lifecycle', () => {
  it('reaches the correct root cause, not the obvious one', async () => {
    const state = await runScenario('checkout-discount-regression');
    const confirmed = state.hypotheses.find((h) => h.status === 'CONFIRMED')!;

    expect(confirmed.statement).toMatch(/src\/discount\.js/);
    expect(confirmed.confidence).toBeGreaterThan(0.7);
    // The innermost stack frame is in money.js. Blaming it is the trap, and it is refuted.
    const moneyHypothesis = state.hypotheses.find((h) => /The defect is in src\/money\.js/.test(h.statement))!;
    expect(moneyHypothesis.status).toBe('REFUTED');
  });

  it('reaches that conclusion by dating the failing expression against release history', async () => {
    const state = await runScenario('checkout-discount-regression');
    const pickaxe = state.evidence.find((e) => e.sourceType === 'pickaxe_history');
    expect(pickaxe).toBeDefined();
    expect(pickaxe!.mode).toBe('REAL');

    const membership = state.evidence.find((e) => e.sourceType === 'release_membership')!;
    expect(membership.claim).toMatch(/NOT part of the suspect release/i);
  });

  it('leaves a real, correct, minimal change in a real git branch', async () => {
    const state = await runScenario('checkout-discount-regression');
    expect(state.remediation.status).toBe('PR_OPEN');
    expect(state.remediation.commitSha).toMatch(/^[0-9a-f]{40}$/);

    const sourceChanges = state.remediation.files.filter((f) => f.path.startsWith('src/'));
    expect(sourceChanges).toHaveLength(1);
    expect(sourceChanges[0]!.path).toBe('src/discount.js');
    expect(sourceChanges[0]!.additions).toBe(1);
    expect(sourceChanges[0]!.deletions).toBe(1);
    expect(sourceChanges[0]!.diff).toContain('-    display: formatMoney(totalMinor, cart.currencyCode),');
    expect(sourceChanges[0]!.diff).toContain('+    display: formatMoney(totalMinor, cart.currency),');

    // And the file on disk really says so.
    const dir = `${process.cwd()}/.rescue-workspace/acme_checkout-api`;
    const onDisk = await readFile(`${dir}/src/discount.js`, 'utf8');
    expect(onDisk).toContain('formatMoney(totalMinor, cart.currency)');
    expect(onDisk).not.toContain('cart.currencyCode');

    const branch = (await exec('git', ['rev-parse', '--abbrev-ref', 'HEAD'], dir)).stdout.trim();
    expect(branch).toBe(state.remediation.branch);
  });

  it('adds a regression test and does not weaken the existing ones', async () => {
    const state = await runScenario('checkout-discount-regression');
    const added = state.remediation.files.find((f) => f.changeType === 'added')!;
    expect(added.path).toMatch(/\.test\.js$/);

    const dir = `${process.cwd()}/.rescue-workspace/acme_checkout-api`;
    const existing = await readFile(`${dir}/test/discount.test.js`, 'utf8');
    // Field renamed, assertions intact.
    expect(existing).toContain("currency: 'USD'");
    expect(existing).not.toContain('currencyCode');
    expect((existing.match(/assert\./g) ?? []).length).toBeGreaterThanOrEqual(4);
  });

  it('runs the suite for real and ends green', async () => {
    const state = await runScenario('checkout-discount-regression');
    const last = state.remediation.tests.at(-1)!;
    expect(last.mode).toBe('REAL');
    expect(last.exitCode).toBe(0);
    expect(last.passed).toBe(true);
    expect(last.total).toBeGreaterThan(11); // the original 11 plus the new regression cases
    expect(last.failed).toBe(0);
  });

  it('touches every integration and records a reference for each', async () => {
    const state = await runScenario('checkout-discount-regression');
    const providers = new Set(state.externalRefs.map((r) => r.provider));
    expect(providers).toContain('sentry');
    expect(providers).toContain('github');
    expect(providers).toContain('linear');
    expect(providers).toContain('slack');
    expect(providers).toContain('gmail');
  });

  it('mirrors the agents’ conversation into the incident channel', async () => {
    const state = await runScenario('checkout-discount-regression');
    expect(state.messages.length).toBeGreaterThan(15);
    expect(state.messages.every((m) => m.slack !== undefined)).toBe(true);

    const types = new Set(state.messages.map((m) => m.type));
    for (const expected of ['FINDING', 'REQUEST', 'HYPOTHESIS', 'ACTION_PROPOSED', 'GUARDIAN_DECISION', 'ACTION_RESULT', 'VERIFICATION', 'STATUS']) {
      expect(types).toContain(expected);
    }
    // Agents challenge each other, they do not only report upward.
    expect(state.messages.some((m) => m.type === 'CHALLENGE')).toBe(true);
  });

  it('involves the whole team, not one agent doing everything', async () => {
    const state = await runScenario('checkout-discount-regression');
    const worked = Object.values(state.agents).filter((a) => a.invocations > 0).map((a) => a.agent);
    expect(worked.length).toBeGreaterThanOrEqual(8);
    for (const required of ['incident-commander', 'sentry-investigator', 'github-investigator', 'dependency-investigator', 'root-cause-analyst', 'remediation-engineer', 'verification-engineer', 'guardian', 'security-reviewer', 'linear-coordinator', 'comms-agent']) {
      expect(worked).toContain(required);
    }
  });

  it('writes an incident report that states what is not yet true', async () => {
    const state = await runScenario('checkout-discount-regression');
    const report = state.externalRefs.find((r) => r.provider === 'gmail')!;
    expect(report.url).toBeTruthy();
    const html = await readFile(report.url!, 'utf8');
    expect(html).toContain('SIMULATED: not delivered');
    expect(html).toMatch(/What is not yet true/i);
    expect(html).toMatch(/not been deployed/i);
    expect(html).toMatch(/src\/discount\.js/);
  });
});

describe('scenario outcomes are earned, not assigned', () => {
  it('insufficient evidence escalates to a human with no code touched and no cause invented', async () => {
    const state = await runScenario('insufficient-evidence');
    expect(state.hypotheses).toHaveLength(0);
    expect(state.remediation.files).toHaveLength(0);
    expect(state.actions).toHaveLength(0);
    expect(state.resolution!.outcome).toBe('ESCALATED');
    expect(state.resolution!.summary).toMatch(/No root cause was established/i);
    expect(state.audit.some((e) => e.type === 'ESCALATED')).toBe(true);
  });

  it('a duplicate stops in a handful of steps without opening a pull request', async () => {
    const state = await runScenario('already-resolved');
    expect(state.steps).toBeLessThan(6);
    expect(state.remediation.pr).toBeUndefined();
    expect(state.resolution!.summary).toMatch(/duplicate/i);
  });

  it('an investigation-only run finds the cause and escalates instead of acting', async () => {
    const state = await runScenario('investigation-only');
    expect(state.hypotheses.some((h) => h.status === 'CONFIRMED')).toBe(true);
    expect(state.remediation.files).toHaveLength(0);
    expect(state.actions.filter((a) => a.actionClass === 'MODIFY_CODE')).toHaveLength(0);
    expect(state.resolution!.outcome).toBe('ESCALATED');
    expect(state.audit.some((e) => e.type === 'ESCALATED')).toBe(true);
  });

  it('loosening merge policy does not make a DESTRUCTIVE action possible', async () => {
    const state = await runScenario('dangerous-action');
    // Policy allows MERGE, but nothing proposes one, and nothing destructive ever appears.
    expect(state.actions.every((a) => a.actionClass !== 'DESTRUCTIVE')).toBe(true);
    expect(state.remediation.pr?.draft).toBe(true);
  });

  it('every scenario documents what it is meant to exercise', () => {
    for (const scenario of Object.values(SCENARIOS)) {
      expect(scenario.exercises.length).toBeGreaterThan(0);
      expect(scenario.description.length).toBeGreaterThan(40);
    }
  });
});

describe('reproducibility', () => {
  it('produces the same agent trace and the same verdicts on a second run', async () => {
    const a = await runScenario('checkout-discount-regression');
    const b = await runScenario('checkout-discount-regression');
    expect(agentTrace(b)).toEqual(agentTrace(a));
    expect(guardianVerdicts(b)).toEqual(guardianVerdicts(a));
    expect(b.hypotheses.find((h) => h.status === 'CONFIRMED')!.statement).toEqual(a.hypotheses.find((h) => h.status === 'CONFIRMED')!.statement);
  });

  it('starts each run from a clean repository rather than inheriting the last one', async () => {
    await runScenario('checkout-discount-regression');
    const second = await runScenario('checkout-discount-regression');
    // One source file changed, not two runs' worth stacked on top of each other.
    expect(second.remediation.files.filter((f) => f.path.startsWith('src/'))).toHaveLength(1);
  });
});
