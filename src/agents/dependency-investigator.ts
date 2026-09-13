import type { Agent, AgentContext } from '@/core/context';
import { callArgs, narrowProperty } from '@/core/code-refs';
import type { AgentResult, Evidence } from '@/core/types';

/**
 * Dependency Investigator — blast radius and contract analysis.
 *
 * Answers the question that decides whether a fix is safe: who else depends on the thing we
 * are about to change? A one-line change to a shared function is not a small change if four
 * other call sites rely on its current behaviour.
 */
export const dependencyInvestigator: Agent = {
  id: 'dependency-investigator',
  role: 'Blast radius and contracts',
  description: 'Enumerates callers of a symbol, checks whether an object actually carries a field, and reports the blast radius of a proposed change.',
  capabilities: [
    'enumerate every call site of a function',
    'determine which callers satisfy a contract and which do not',
    'check whether a property name is ever assigned on the object it is read from',
    'assess the blast radius of changing a shared module',
  ],

  async run(ctx: AgentContext): Promise<AgentResult> {
    const text = `${ctx.directive} ${JSON.stringify(ctx.inputs)}`;
    if (/field|property|exists on|never (set|populated|assigned)|attribute/i.test(text)) {
      return checkFieldExistence(ctx);
    }
    return enumerateCallers(ctx);
  },
};

async function ready(ctx: AgentContext): Promise<boolean> {
  try {
    ctx.providers.workspace.dir();
    return true;
  } catch {
    const outcome = await ctx.tool({
      provider: 'runtime',
      tool: 'prepareWorkspace',
      input: { repo: ctx.config.repo, baseBranch: ctx.config.baseBranch },
      timeoutMs: 120_000,
      fn: () => ctx.providers.workspace.prepare({ repo: ctx.config.repo, baseBranch: ctx.config.baseBranch }),
    });
    return outcome.ok;
  }
}

async function enumerateCallers(ctx: AgentContext): Promise<AgentResult> {
  if (!(await ready(ctx))) return { summary: 'Workspace unavailable.', ok: false };

  const symbol = resolveSymbol(ctx);
  if (!symbol) return { summary: 'No symbol identified to analyse.', ok: false };

  const outcome = await ctx.tool({
    provider: 'runtime',
    tool: 'findCallers',
    input: { symbol },
    summarize: (h) => `${(h as unknown[]).length} references`,
    fn: () => ctx.providers.workspace.grep(`\\b${symbol}\\s*\\(`),
  });
  if (!outcome.ok) return { summary: `Could not search for ${symbol}: ${outcome.error?.class}`, ok: false, error: outcome.error };

  // Separate real call sites from the definition and from test usage.
  const all = outcome.value ?? [];
  const callSites = all.filter((h) => !/^\s*(function|const|let|var|export|module\.exports)/.test(h.text) && !/^\s*\*/.test(h.text));
  const production = callSites.filter((h) => !h.path.startsWith('test/') && !h.path.startsWith('repro/'));
  const tests = callSites.filter((h) => h.path.startsWith('test/') || h.path.startsWith('repro/'));

  // Which call sites satisfy the contract? A second argument that is a literal or a plain
  // property read is "explicit"; a missing second argument is not.
  const analysed = production.map((h) => {
    const parts = callArgs(h.text, symbol) ?? [];
    return { ...h, args: parts, argCount: parts.length, second: parts[1]?.trim() ?? '' };
  });

  const arity = mode(analysed.map((a) => a.argCount));
  const conforming = analysed.filter((a) => a.argCount >= arity && a.second);
  const deviating = analysed.filter((a) => !conforming.includes(a));

  const evidence: Evidence[] = [];
  evidence.push(
    ctx.observe({
      kind: 'FACT',
      claim: `${symbol} has ${production.length} production call site(s): ${production.map((h) => `${h.path}:${h.line}`).join(', ')}${tests.length ? ` (plus ${tests.length} in tests/harness)` : ''}.`,
      source: 'runtime',
      sourceType: 'call_graph',
      provider: 'runtime',
      tool: 'findCallers',
      ref: symbol,
      raw: production,
      confidence: 1,
      mode: ctx.providers.workspace.mode,
    }),
  );

  if (conforming.length > 0) {
    evidence.push(
      ctx.observe({
        kind: 'FACT',
        claim: `${conforming.length} of ${production.length} callers of ${symbol} pass an explicit second argument: ${conforming.map((c) => `${c.path}:${c.line} (${c.second})`).join(', ')}. They rely on the argument being honoured and would be silently affected by a default.`,
        source: 'runtime',
        sourceType: 'contract_analysis',
        provider: 'runtime',
        tool: 'findCallers',
        ref: symbol,
        raw: conforming,
        confidence: 0.95,
        mode: ctx.providers.workspace.mode,
      }),
    );
  }

  if (deviating.length > 0) {
    evidence.push(
      ctx.observe({
        kind: 'FACT',
        claim: `${deviating.length} caller(s) of ${symbol} deviate from the contract other callers follow: ${deviating.map((d) => `${d.path}:${d.line} (${d.text})`).join(', ')}.`,
        source: 'runtime',
        sourceType: 'contract_analysis',
        provider: 'runtime',
        tool: 'findCallers',
        ref: symbol,
        raw: deviating,
        confidence: 0.95,
        mode: ctx.providers.workspace.mode,
      }),
    );
  }

  // The safety conclusion, stated as an inference and directed at whoever proposed the change.
  const blastRadius = conforming.length;
  const inference = ctx.observe({
    kind: 'INFERENCE',
    claim:
      blastRadius > 0
        ? `Changing the contract of ${symbol} (for example by defaulting its second argument) would silently alter behaviour for ${blastRadius} correct caller(s). A change scoped to the single deviating caller has a blast radius of 1 file and cannot affect the others.`
        : `${symbol} has no other production callers, so changing it in place has a blast radius limited to itself.`,
    source: 'agent',
    sourceType: 'blast_radius',
    ref: symbol,
    confidence: 0.9,
    mode: 'REAL',
  });
  evidence.push(inference);

  if (ctx.inputs.requirementId) {
    ctx.store.satisfyRequirement(String(ctx.inputs.requirementId), ctx.agent, evidence.map((e) => e.id), `${production.length} callers analysed`);
  }

  const target = ctx.inputs.guardianRequest ? 'guardian' : 'root-cause-analyst';
  await ctx.say({
    type: 'FINDING',
    to: target,
    subject: `${symbol}: ${production.length} call sites, ${deviating.length} deviating, blast radius of a shared-module change is ${blastRadius} caller(s)`,
    body: [
      conforming.length ? `Correct callers: ${conforming.map((c) => `${c.path}:${c.line}`).join(', ')}.` : '',
      deviating.length ? `Deviating: ${deviating.map((d) => `${d.path}:${d.line}`).join(', ')}.` : '',
      inference.claim,
    ]
      .filter(Boolean)
      .join(' '),
    refs: { evidence: evidence.map((e) => e.id) },
  });

  return { summary: `${symbol}: ${production.length} callers, ${deviating.length} deviating, blast radius ${blastRadius}.`, ok: true };
}

async function checkFieldExistence(ctx: AgentContext): Promise<AgentResult> {
  if (!(await ready(ctx))) return { summary: 'Workspace unavailable.', ok: false };

  const field = resolveField(ctx);
  if (!field) return { summary: 'No field name identified to check.', ok: false };

  const readsOutcome = await ctx.tool({
    provider: 'runtime',
    tool: 'findFieldReads',
    input: { field },
    summarize: (h) => `${(h as unknown[]).length} references`,
    fn: () => ctx.providers.workspace.grep(`\\.${field}\\b`),
  });
  const writesOutcome = await ctx.tool({
    provider: 'runtime',
    tool: 'findFieldWrites',
    input: { field },
    summarize: (h) => `${(h as unknown[]).length} assignments`,
    // Object-literal keys, explicit assignment, and shorthand destructuring all count as "set".
    fn: () => ctx.providers.workspace.grep(`(^|[^.\\w])${field}\\s*[:=]`),
  });

  const reads = (readsOutcome.value ?? []).filter((h) => !h.path.startsWith('test/'));
  const writes = (writesOutcome.value ?? []).filter((h) => !h.path.startsWith('test/'));

  const evidence: Evidence[] = [];
  const claim =
    writes.length === 0
      ? `The field \`${field}\` is read at ${reads.length} location(s) (${reads.map((r) => `${r.path}:${r.line}`).join(', ')}) but is never assigned anywhere in production code. Every read of it evaluates to undefined.`
      : `The field \`${field}\` is assigned at ${writes.map((w) => `${w.path}:${w.line}`).join(', ')} and read at ${reads.map((r) => `${r.path}:${r.line}`).join(', ')}.`;

  evidence.push(
    ctx.observe({
      kind: 'FACT',
      claim,
      source: 'runtime',
      sourceType: 'field_analysis',
      provider: 'runtime',
      tool: 'findFieldWrites',
      ref: field,
      raw: { reads, writes },
      confidence: 1,
      mode: ctx.providers.workspace.mode,
    }),
  );

  // If the field is never written, find the name that actually is — that is the fix.
  if (writes.length === 0) {
    const base = field.replace(/Code$|Id$|Name$/, '');
    const altOutcome = await ctx.tool({
      provider: 'runtime',
      tool: 'findFieldWrites',
      input: { field: base },
      fn: () => ctx.providers.workspace.grep(`(^|[^.\\w])${base}\\s*[:=]`),
    });
    const altWrites = (altOutcome.value ?? []).filter((h) => !h.path.startsWith('test/'));
    if (base !== field && altWrites.length > 0) {
      evidence.push(
        ctx.observe({
          kind: 'FACT',
          claim: `The similarly named field \`${base}\` IS assigned at ${altWrites.map((w) => `${w.path}:${w.line}`).join(', ')}. The read of \`${field}\` is a name mismatch against \`${base}\`.`,
          source: 'runtime',
          sourceType: 'field_analysis',
          provider: 'runtime',
          tool: 'findFieldWrites',
          ref: base,
          raw: altWrites,
          confidence: 0.95,
          mode: ctx.providers.workspace.mode,
        }),
      );
    }
  }

  if (ctx.inputs.requirementId) {
    ctx.store.satisfyRequirement(String(ctx.inputs.requirementId), ctx.agent, evidence.map((e) => e.id), claim);
  }

  await ctx.say({
    type: 'FINDING',
    to: ctx.inputs.guardianRequest ? 'guardian' : 'root-cause-analyst',
    subject: writes.length === 0 ? `\`${field}\` is never assigned — every read is undefined` : `\`${field}\` is assigned in ${writes.length} place(s)`,
    body: evidence.map((e) => e.claim).join(' '),
    refs: { evidence: evidence.map((e) => e.id) },
  });

  return { summary: claim, ok: true };
}

// ─────────────────────────── helpers ───────────────────────────

function resolveSymbol(ctx: AgentContext): string | undefined {
  const text = `${ctx.directive} ${JSON.stringify(ctx.inputs)}`;
  const explicit = text.match(/\b(?:callers?|call sites?|consumers?|dependents?|contract) of\s+`?([A-Za-z_$][\w$]*)`?/i);
  if (explicit) return explicit[1];
  const backticked = text.match(/`([A-Za-z_$][\w$]*)`/);
  if (backticked) return backticked[1];
  // Otherwise use the throwing frame's function from the stack trace.
  const frames = ctx.store.state.evidence
    .filter((e) => e.sourceType === 'stack_trace')
    .flatMap((e) => ((e.raw as { frames?: { function: string; inApp: boolean }[] })?.frames ?? []));
  return frames.filter((f) => f.inApp).at(-1)?.function;
}

function resolveField(ctx: AgentContext): string | undefined {
  if (ctx.inputs.field) return String(ctx.inputs.field);
  const narrow = narrowProperty(`${ctx.directive} ${JSON.stringify(ctx.inputs)}`);
  if (narrow) return narrow;
  // Fall back to the property read on the calling frame of the stack trace.
  const frames = ctx.store.state.evidence
    .filter((e) => e.sourceType === 'stack_trace')
    .flatMap((e) => ((e.raw as { frames?: { contextLine?: string; inApp: boolean }[] })?.frames ?? []));
  const caller = frames.filter((f) => f.inApp).at(-2);
  return caller?.contextLine ? narrowProperty(`\`${caller.contextLine}\``) : undefined;
}

function mode(numbers: number[]): number {
  if (numbers.length === 0) return 0;
  const counts = new Map<number, number>();
  for (const n of numbers) counts.set(n, (counts.get(n) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]![0];
}
