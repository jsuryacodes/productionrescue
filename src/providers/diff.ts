/**
 * Unified diff, without git.
 *
 * The engine shows operators exactly what changed and the Guardian counts assertions across a
 * patch, so a diff is load-bearing rather than cosmetic. On a runtime with no `git` binary this
 * produces the same shape `git diff` would.
 */

export interface DiffStat {
  additions: number;
  deletions: number;
}

/** Classic Myers-style LCS over lines. Inputs here are single source files, so O(n·m) is fine. */
function lcsMatrix(a: string[], b: string[]): number[][] {
  const table: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i]![j] = a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
  }
  return table;
}

type Op = { type: ' ' | '-' | '+'; line: string };

function diffOps(a: string[], b: string[]): Op[] {
  const table = lcsMatrix(a, b);
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      ops.push({ type: ' ', line: a[i]! });
      i++;
      j++;
    } else if (table[i + 1]![j]! >= table[i]![j + 1]!) {
      ops.push({ type: '-', line: a[i]! });
      i++;
    } else {
      ops.push({ type: '+', line: b[j]! });
      j++;
    }
  }
  while (i < a.length) ops.push({ type: '-', line: a[i++]! });
  while (j < b.length) ops.push({ type: '+', line: b[j++]! });
  return ops;
}

export function unifiedDiff(path: string, before: string | null, after: string | null, context = 3): string {
  if (before === after) return '';

  const header =
    before === null
      ? `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}`
      : after === null
        ? `diff --git a/${path} b/${path}\ndeleted file mode 100644\n--- a/${path}\n+++ /dev/null`
        : `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}`;

  const a = before === null ? [] : before.split('\n');
  const b = after === null ? [] : after.split('\n');
  const ops = diffOps(a, b);

  // Group changes into hunks with `context` unchanged lines either side.
  const hunks: string[] = [];
  let index = 0;
  let aLine = 1;
  let bLine = 1;

  while (index < ops.length) {
    if (ops[index]!.type === ' ') {
      aLine++;
      bLine++;
      index++;
      continue;
    }

    // Walk back over the leading context.
    let start = index;
    let lead = 0;
    while (start > 0 && ops[start - 1]!.type === ' ' && lead < context) {
      start--;
      lead++;
    }

    // Extend to the end of this run of changes, absorbing short gaps.
    let end = index;
    let gap = 0;
    while (end < ops.length && (ops[end]!.type !== ' ' || gap < context * 2)) {
      gap = ops[end]!.type === ' ' ? gap + 1 : 0;
      end++;
    }
    while (end > index && ops[end - 1]!.type === ' ' && end - index > context) {
      const trailing = ops.slice(index, end).filter((o) => o.type === ' ').length;
      if (trailing <= context) break;
      end--;
    }

    const slice = ops.slice(start, end);
    const aCount = slice.filter((o) => o.type !== '+').length;
    const bCount = slice.filter((o) => o.type !== '-').length;
    hunks.push(
      `@@ -${aLine - lead},${aCount} +${bLine - lead},${bCount} @@\n${slice.map((o) => `${o.type}${o.line}`).join('\n')}`,
    );

    for (const op of ops.slice(index, end)) {
      if (op.type !== '+') aLine++;
      if (op.type !== '-') bLine++;
    }
    index = end;
  }

  return hunks.length ? `${header}\n${hunks.join('\n')}` : '';
}

export function diffStat(before: string | null, after: string | null): DiffStat {
  if (before === after) return { additions: 0, deletions: 0 };
  const a = before === null ? [] : before.split('\n');
  const b = after === null ? [] : after.split('\n');
  const ops = diffOps(a, b);
  return {
    additions: ops.filter((o) => o.type === '+').length,
    deletions: ops.filter((o) => o.type === '-').length,
  };
}
