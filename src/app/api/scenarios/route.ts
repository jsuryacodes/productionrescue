import { NextResponse } from 'next/server';
import { scenarios } from '@/server/runner';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function GET() {
  return NextResponse.json({ scenarios: scenarios() });
}
