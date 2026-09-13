import { NextResponse } from 'next/server';
import { capabilities, health } from '@/server/runner';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  const [integrations, runtimeCapabilities] = await Promise.all([health(), capabilities()]);
  return NextResponse.json({ integrations, capabilities: runtimeCapabilities });
}
