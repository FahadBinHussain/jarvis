import { NextResponse, type NextRequest } from 'next/server';
import { authenticateV1 } from '@/lib/apikeys';
import { enginePost } from '@/lib/engine';
import type { EngineUnsubscribeRequest } from '@/lib/mail';

/** v1: POST /api/v1/mail/unsubscribe -- mail:unsubscribe. the engine
 *  dispatcher tries, in order: the List-Unsubscribe one-click POST
 *  (RFC 8058, header fresh-fetched from gmail), a mailto: unsubscribe
 *  mail, an unsubscribe link in the body, a per-sender ESP flow --
 *  and answers 422 naming the sender and every step tried when
 *  nothing works. that 422 reaches the caller as a 502 -- enginePost
 *  throws on any non-2xx -- but cleanEngineError keeps the engine's
 *  error text verbatim (prefixed with the status and path), so the
 *  sender + every step tried still arrive intact. the shell's own mail
 *  UI rides the session proxy (/api/engine/unsubscribe) instead of
 *  this keyed route. */
export async function POST(req: NextRequest) {
  const auth = await authenticateV1(req, 'mail:unsubscribe');
  if (!auth.ok) return auth.response;
  const payload = (await req.json().catch(() => null)) as EngineUnsubscribeRequest | null;
  if (!payload || typeof payload.account !== 'string' || typeof payload.id !== 'string' || !payload.id) {
    return NextResponse.json({ ok: false, error: 'account and id (a gmail message id) are required' }, { status: 400 });
  }
  try {
    const data = await enginePost('/api/unsubscribe', payload, { retryEdgeOnce: true });
    return NextResponse.json(data);
  } catch (e) {
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : String(e) },
      { status: 502 },
    );
  }
}
