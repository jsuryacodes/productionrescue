import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Orchestrator } from '@/core/orchestrator';
import { log } from '@/core/logger';
import type { IncidentState } from '@/core/types';
import { buildProviders, integrationStatuses } from '@/providers';
import { buildScenario, listScenarios } from '@/scenarios';
import { intakeLiveRepo, type IntakeProgress } from '@/scenarios/live';

const logger = log.scope('runner');
const run = promisify(execFile);

/**
 * Registry of incident runs.
 *
 * A live investigation has two distinct phases and the UI needs to see both. Intake — cloning
 * a stranger's repository, installing its dependencies, running its tests — takes tens of
 * seconds and can legitimately end with "there is nothing wrong here". Only if it finds a real
 * problem does the agent loop start. Both phases stream from the same handle.
 */

export type RunStatus = 'INTAKE' | 'RUNNING' | 'FINISHED' | 'NO_INCIDENT' | 'ERROR';

export interface RunHandle {
  id: string;
  kind: 'live' | 'scenario';
  target: string;
  startedAt: string;
  finishedAt?: string;
  status: RunStatus;
  error?: string;
  /** Set when intake declined to open an incident — this is an outcome, not a failure. */
  refusal?: { reason: string; detail?: string };
  intake: IntakeProgress[];
  orchestrator?: Orchestrator;
  emitter: EventEmitter;
}

declare global {
  // eslint-disable-next-line no-var
  var __rescueRuns: Map<string, RunHandle> | undefined;
}

// Survives Next's dev-mode module reloading, which would otherwise orphan a live run.
const runs = (globalThis.__rescueRuns ??= new Map<string, RunHandle>());

export interface RunSummary {
  id: string;
  kind: 'live' | 'scenario';
  target: string;
  title: string;
  status: RunStatus;
  startedAt: string;
  severity: string;
  phase: string;
  outcome?: string;
}

export function listRuns(limit = 25): RunSummary[] {
  return [...runs.values()]
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    .slice(0, limit)
    .map(summarise);
}

function summarise(handle: RunHandle): RunSummary {
  const state = handle.orchestrator?.store.state;
  return {
    id: handle.id,
    kind: handle.kind,
    target: handle.target,
    title: state?.title ?? handle.target,
    status: handle.status,
    startedAt: handle.startedAt,
    severity: state?.severity ?? '—',
    phase: state?.phase ?? (handle.status === 'INTAKE' ? 'INTAKE' : handle.status),
    outcome: state?.resolution?.outcome,
  };
}

export function getRun(id: string): RunHandle | undefined {
  return runs.get(id);
}

export function getState(id: string): IncidentState | undefined {
  return runs.get(id)?.orchestrator?.store.state;
}

/** Everything the stream needs, in one object. */
export function snapshot(handle: RunHandle) {
  return {
    id: handle.id,
    kind: handle.kind,
    target: handle.target,
    status: handle.status,
    error: handle.error,
    refusal: handle.refusal,
    intake: handle.intake,
    state: handle.orchestrator?.store.state ?? null,
  };
}

export interface StartLiveInput {
  repo: string;
  signal?: 'auto' | 'tests' | 'issues';
  issueNumber?: number;
  reportTo?: string[];
  allowRemediation?: boolean;
  stepDelayMs?: number;
}

/**
 * Read-only GitHub access for intake. Prefers an explicit token; falls back to the `gh` CLI
 * only when the operator has opted in, so a personal token is never picked up by accident.
 */
export async function githubToken(): Promise<string | undefined> {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  if (process.env.RESCUE_USE_GH_CLI !== '1') return undefined;
  try {
    const { stdout } = await run('gh', ['auth', 'token']);
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

export async function startLiveRun(input: StartLiveInput): Promise<RunHandle> {
  const id = `RUN_${Math.random().toString(36).slice(2, 10)}`;
  const emitter = new EventEmitter();
  emitter.setMaxListeners(0);

  const handle: RunHandle = {
    id,
    kind: 'live',
    target: input.repo,
    startedAt: new Date().toISOString(),
    status: 'INTAKE',
    intake: [],
    emitter,
  };
  runs.set(id, handle);

  // Deliberately not awaited: intake and the agent loop are background work the UI observes.
  void (async () => {
    try {
      const token = await githubToken();
      const intake = await intakeLiveRepo({
        repo: input.repo,
        signal: input.signal ?? 'auto',
        issueNumber: input.issueNumber,
        githubToken: token,
        reportTo: input.reportTo,
        allowRemediation: input.allowRemediation ?? true,
        onProgress: (progress) => {
          handle.intake.push(progress);
          emitter.emit('tick');
        },
      });

      if (!intake.ok) {
        handle.status = intake.stage === 'no-incident' ? 'NO_INCIDENT' : 'ERROR';
        handle.refusal = { reason: intake.reason, detail: intake.detail };
        handle.finishedAt = new Date().toISOString();
        emitter.emit('tick');
        return;
      }

      const orchestrator = new Orchestrator(intake.store, intake.providers, intake.config, { stepDelayMs: input.stepDelayMs });
      handle.orchestrator = orchestrator;
      handle.status = 'RUNNING';
      handle.target = intake.repo.ref.full;
      intake.store.on('audit', () => emitter.emit('tick'));
      emitter.emit('tick');

      await orchestrator.run();
      handle.status = 'FINISHED';
    } catch (err) {
      handle.status = 'ERROR';
      handle.error = err instanceof Error ? err.message : String(err);
      logger.error(`${id} failed`, { error: handle.error });
    } finally {
      handle.finishedAt = new Date().toISOString();
      emitter.emit('tick');
    }
  })();

  return handle;
}

/** The bundled scenarios, for a reproducible demo that needs no network. */
export async function startScenarioRun(scenarioId: string, opts: { forceMock?: boolean; stepDelayMs?: number } = {}): Promise<RunHandle> {
  const built = await buildScenario(scenarioId, { forceMock: opts.forceMock });
  const orchestrator = new Orchestrator(built.store, built.providers, built.config, { stepDelayMs: opts.stepDelayMs });
  const emitter = new EventEmitter();
  emitter.setMaxListeners(0);

  const handle: RunHandle = {
    id: built.store.state.id,
    kind: 'scenario',
    target: scenarioId,
    startedAt: new Date().toISOString(),
    status: 'RUNNING',
    intake: [],
    orchestrator,
    emitter,
  };
  runs.set(handle.id, handle);
  built.store.on('audit', () => emitter.emit('tick'));

  void orchestrator
    .run()
    .then(() => {
      handle.status = 'FINISHED';
    })
    .catch((err) => {
      handle.status = 'ERROR';
      handle.error = err instanceof Error ? err.message : String(err);
      logger.error(`${handle.id} failed`, { error: handle.error });
    })
    .finally(() => {
      handle.finishedAt = new Date().toISOString();
      emitter.emit('tick');
    });

  return handle;
}

export function stopRun(id: string): boolean {
  const handle = runs.get(id);
  if (!handle?.orchestrator || handle.status !== 'RUNNING') return false;
  handle.orchestrator.stop();
  return true;
}

export function scenarios() {
  return listScenarios().map((s) => ({ id: s.id, name: s.name, description: s.description, exercises: s.exercises, severity: s.severity }));
}

/**
 * What each integration would do right now, without starting a run.
 *
 * Reports capability honestly: a token that is present but has never been used is `configured`,
 * not `connected`. Only the code workspace can claim to be live without a network call.
 */
/**
 * Which binaries this deployment can actually execute.
 *
 * The engine clones repositories and runs their test suites, which needs real `git` and `node`
 * on PATH. A serverless runtime may have neither. Probing rather than assuming means the UI
 * can tell an operator exactly what this particular deployment can and cannot do, instead of
 * failing halfway through an investigation.
 */
export async function capabilities(): Promise<{ git: boolean; node: boolean; npm: boolean; writableTmp: boolean; detail: string }> {
  const probe = async (bin: string, args: string[]) => {
    try {
      await run(bin, args, { timeout: 5000 });
      return true;
    } catch {
      return false;
    }
  };
  const [git, node, npm] = await Promise.all([probe('git', ['--version']), probe('node', ['--version']), probe('npm', ['--version'])]);

  let writableTmp = false;
  try {
    const { mkdir, writeFile, unlink } = await import('node:fs/promises');
    const path = await import('node:path');
    const dir = process.env.RESCUE_WORKSPACE_DIR ?? '/tmp';
    // The directory may not exist yet; creating it is part of what we are testing.
    await mkdir(dir, { recursive: true });
    const probeFile = path.join(dir, `.probe-${Date.now()}`);
    await writeFile(probeFile, 'ok');
    await unlink(probeFile);
    writableTmp = true;
  } catch {
    writableTmp = false;
  }

  const full = git && node && writableTmp;
  return {
    git, node, npm, writableTmp,
    detail: full
      ? 'This deployment can clone repositories and run their test suites directly.'
      : `This deployment cannot run a full live investigation${!git ? ' (no git)' : ''}${!node ? ' (no node)' : ''}${!writableTmp ? ' (no writable workspace)' : ''}. Built-in scenarios and read-only GitHub analysis still work.`,
  };
}

export async function health() {
  const providers = buildProviders();
  const statuses = integrationStatuses(providers);
  const token = await githubToken();

  return statuses.map((s) => ({
    provider: s.provider,
    mode: s.mode,
    implementation: s.implementation,
    detail: s.detail,
    configuredVia: s.configuredVia,
    ready: s.provider === 'github' ? Boolean(token) || s.mode === 'REAL' : s.mode === 'REAL',
  }));
}
