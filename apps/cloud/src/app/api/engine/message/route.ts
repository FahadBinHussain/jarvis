import { auth } from '@/auth';
import { NextResponse, type NextRequest } from 'next/server';
import { engineFetch } from '@/lib/engine';
import type { EngineMessage } from '@/lib/mail';

/** proxy: GET /api/engine/message?account=&id= -> engine GET /api/message. */
export async function GET(req: NextRequest) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ ok: false, error: 'unauthorized -- sign in first' }, { status: 401 });
  }
  const account = req.nextUrl.searchParams.get('account');
  const id = req.nextUrl.searchParams.get('id');
  if (!account || !id) {
    return NextResponse.json({ ok: false, error: 'account and id are required' }, { status: 400 });
  }
  try {
    const data = await engineFetch<EngineMessage>(
      `/api/message?account=${encodeURIComponent(account)}&id=${encodeURIComponent(id)}`,
    );
    return NextResponse.json(data);
  } catch (e) {
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : String(e) },
      { status: 502 },
    );
  }
}
