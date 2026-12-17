import { NextResponse, type NextRequest } from 'next/server';
import { authenticateV1 } from '@/lib/apikeys';
import { enginePost } from '@/lib/engine';
import type { EngineUntrashRequest } from '@/lib/mail';

/** v1: POST /api/v1/mail/untrash -- mail:write. move back out of
 *  trash, to the inbox (undo). */
export async function POST(req: NextRequest) {
  const auth = await authenticateV1(req, 'mail:write');
  if (!auth.ok) return auth.response;
  const payload = (await req.json().catch(() => null)) as EngineUntrashRequest | null;
  if (!payload || typeof payload.account !== 'string' || !Array.isArray(payload.ids) || payload.ids.length === 0) {
    return NextResponse.json({ ok: false, error: 'account and a non-empty ids array are required' }, { status: 400 });
  }
  try {
    const data = await enginePost('/api/untrash', payload, { retryEdgeOnce: true });
    return NextResponse.json(data);
  } catch (e) {
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : String(e) },
      { status: 502 },
    );
  }
}
