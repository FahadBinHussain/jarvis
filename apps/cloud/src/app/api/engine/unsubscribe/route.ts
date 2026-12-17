import { auth } from '@/auth';
import { NextResponse, type NextRequest } from 'next/server';
import { enginePost } from '@/lib/engine';
import type { EngineUnsubscribeRequest } from '@/lib/mail';

/** proxy: POST /api/engine/unsubscribe -> engine POST /api/unsubscribe.
 *  unsubscribes one message from its sender's list via the engine
 *  dispatcher (one-click POST, mailto, body link, ESP flow). the
 *  engine's 422 loud failure -- the sender plus every step tried --
 *  reaches the mail UI as a 502 (enginePost throws on any non-2xx),
 *  but cleanEngineError keeps the engine's error text verbatim, so
 *  the red toast still prints the full loud failure. gmail only: the
 *  engine 400s for outlook, proton and yahoo accounts, and the mail
 *  UI hides the button for those. */
export async function POST(req: NextRequest) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ ok: false, error: 'unauthorized -- sign in first' }, { status: 401 });
  }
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
