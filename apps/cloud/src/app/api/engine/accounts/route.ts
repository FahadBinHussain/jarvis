import { auth } from '@/auth';
import { NextResponse } from 'next/server';
import { engineFetch } from '@/lib/engine';
import type { EngineAccount } from '@/lib/mail';

/** proxy: GET /api/engine/accounts -> engine GET /api/accounts (secret added server-side). */
export async function GET() {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ ok: false, error: 'unauthorized -- sign in first' }, { status: 401 });
  }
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
