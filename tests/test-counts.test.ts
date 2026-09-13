import { describe, expect, it } from 'vitest';
import { parseTestCounts } from '@/agents/remediation-engineer';

/**
 * `node --test` emits TAP on some hosts and its spec reporter on others. A parser that knows
 * only one reports "0 of 0 passing" on the other — which looked like a broken suite in
 * production and, worse, would have let an empty run count as green.
 */

describe('reading a test runner’s output', () => {
  it('reads the TAP summary', () => {
    expect(parseTestCounts('ok 1 - a\nok 2 - b\n# tests 15\n# pass 14\n# fail 1\n')).toEqual({ total: 15, failed: 1 });
  });

  it('reads the node spec reporter summary — the format Vercel actually produced', () => {
    const output = `
> checkout-api@2.4.0 test
> node --test test/*.test.js

✔ totals a cart (0.78ms)
✔ summarises a cart (0.80ms)
✖ renders a EUR cart in its own currency (0.13ms)

ℹ tests 15
ℹ suites 0
ℹ pass 14
ℹ fail 1
`;
    expect(parseTestCounts(output)).toEqual({ total: 15, failed: 1 });
  });

  it('reads Jest and Vitest summaries', () => {
    expect(parseTestCounts('Tests:       1 failed, 14 passed, 15 total')).toEqual({ total: 15, failed: 1 });
    expect(parseTestCounts('Tests:       15 passed, 15 total')).toEqual({ total: 15, failed: 0 });
  });

  it('reads a pytest summary', () => {
    expect(parseTestCounts('=== 14 passed, 1 failed in 0.42s ===')).toEqual({ total: 15, failed: 1 });
  });

  it('falls back to counting per-test marks when there is no summary', () => {
    expect(parseTestCounts('✔ one\n✔ two\n✖ three\n')).toEqual({ total: 3, failed: 1 });
    expect(parseTestCounts('ok 1 - one\nnot ok 2 - two\n')).toEqual({ total: 2, failed: 1 });
  });

  it('reports nothing rather than guessing when the output is unrecognisable', () => {
    expect(parseTestCounts('Build succeeded.\n')).toEqual({ total: 0, failed: 0 });
  });
});
