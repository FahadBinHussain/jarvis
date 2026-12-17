import { NextResponse, type NextRequest } from 'next/server';
import { authenticateV1 } from '@/lib/apikeys';
import { enginePost } from '@/lib/engine';
import type { EngineSendRequest, EngineSendResult } from '@/lib/mail';

/** v1: POST /api/v1/mail/send -- mail:send. compose + send via the
 *  account's gmail.modify grant; the engine builds the raw message
 *  and answers gmail's verdict. NO edge retry here, ever: a send
 *  that somehow did land must not be duplicated. */
export async function POST(req: NextRequest) {
  const auth = await authenticateV1(req, 'mail:send');
  if (!auth.ok) return auth.response;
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
