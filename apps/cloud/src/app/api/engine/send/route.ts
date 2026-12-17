import { auth } from '@/auth';
import { NextResponse, type NextRequest } from 'next/server';
import { enginePost } from '@/lib/engine';
import type { EngineSendRequest, EngineSendResult } from '@/lib/mail';

/** proxy: POST /api/engine/send -> engine POST /api/send (compose + send
 *  via the account's gmail.modify grant). the engine builds the raw
 *  message and answers gmail's verdict; any failure returns here as a
 *  502 carrying that verdict verbatim, so the page can print it. */
export async function POST(req: NextRequest) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ ok: false, error: 'unauthorized -- sign in first' }, { status: 401 });
  }
  const payload = (await req.json().catch(() => null)) as EngineSendRequest | null;
  if (!payload || typeof payload.account !== 'string' || typeof payload.to !== 'string' || typeof payload.body !== 'string') {
    return NextResponse.json({ ok: false, error: 'account, to and body are required' }, { status: 400 });
  }
  try {
    const data = await enginePost<EngineSendResult>('/api/send', payload);
    return NextResponse.json(data);
  } catch (e) {
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : String(e) },
      { status: 502 },
    );
  }
}
