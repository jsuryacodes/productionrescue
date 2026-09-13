import { NextResponse } from 'next/server';
import { listRuns, startLiveRun, startScenarioRun } from '@/server/runner';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// Cloning, installing and testing a real repository takes time; a short budget would kill
// intake mid-clone and report a failure that never happened.
export const maxDuration = 300;

export function GET() {
  return NextResponse.json({ runs: listRuns() });
}

export async function POST(request: Request) {
  const body = (await request.json().catch(() => ({}))) as {
    repo?: string;
    scenario?: string;
    signal?: 'auto' | 'tests' | 'issues';
    issueNumber?: number;
    reportTo?: string | string[];
    allowRemediation?: boolean;
    stepDelayMs?: number;
  };

  // Pacing is clamped: a client cannot ask the backend to sit on a run indefinitely.
  const stepDelayMs = Math.min(Math.max(body.stepDelayMs ?? 0, 0), 3000);
  const reportTo = (Array.isArray(body.reportTo) ? body.reportTo : (body.reportTo ?? '').split(','))
    .map((s) => s.trim())
    .filter((s) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s));

  try {
    if (body.repo) {
      const handle = await startLiveRun({
        repo: body.repo,
        signal: body.signal ?? 'auto',
        issueNumber: body.issueNumber,
        reportTo,
        allowRemediation: body.allowRemediation ?? true,
        stepDelayMs,
      });
      return NextResponse.json({ id: handle.id, kind: handle.kind, target: handle.target, startedAt: handle.startedAt });
    }

    if (body.scenario) {
      const handle = await startScenarioRun(body.scenario, { stepDelayMs });
      return NextResponse.json({ id: handle.id, kind: handle.kind, target: handle.target, startedAt: handle.startedAt });
    }

    return NextResponse.json({ error: 'Provide a GitHub repository, or a bundled scenario id.' }, { status: 400 });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 400 });
  }
}
