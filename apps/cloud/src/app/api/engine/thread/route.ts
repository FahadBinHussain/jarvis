import { auth } from '@/auth';
import { NextResponse, type NextRequest } from 'next/server';
import { engineFetch } from '@/lib/engine';
import type { EngineThread } from '@/lib/mail';

/** proxy: GET /api/engine/thread?account=&thread= -> engine GET /api/thread. */
export async function GET(req: NextRequest) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ ok: false, error: 'unauthorized -- sign in first' }, { status: 401 });
  }
  const account = req.nextUrl.searchParams.get('account') ?? '';
  const thread = req.nextUrl.searchParams.get('thread') ?? '';
  try {
    const data = await engineFetch<EngineThread>(
      `/api/thread?account=${encodeURIComponent(account)}&thread=${encodeURIComponent(thread)}`,
    );
    return NextResponse.json(data);
  } catch (e) {
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : String(e) },
      { status: 502 },
    );
  }
}
