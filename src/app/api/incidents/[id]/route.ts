import { NextResponse } from 'next/server';
import { getRun, snapshot, stopRun } from '@/server/runner';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const handle = getRun(id);
  if (!handle) return NextResponse.json({ error: 'No such incident.' }, { status: 404 });
  return NextResponse.json(snapshot(handle));
}

export async function DELETE(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return NextResponse.json({ stopped: stopRun(id) });
}
