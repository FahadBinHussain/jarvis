import { NextResponse, type NextRequest } from 'next/server';
import { authenticateV1 } from '@/lib/apikeys';
import { engineFetch } from '@/lib/engine';
import type { EngineAccount } from '@/lib/mail';

/** v1: GET /api/v1/accounts -- accounts:read. enrolled accounts + sync state. */
export async function GET(req: NextRequest) {
  const auth = await authenticateV1(req, 'accounts:read');
  if (!auth.ok) return auth.response;
  try {
    const data = await engineFetch<{ accounts: EngineAccount[] }>('/api/accounts');
    return NextResponse.json(data);
  } catch (e) {
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : String(e) },
      { status: 502 },
    );
  }
}
