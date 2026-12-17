import { NextResponse, type NextRequest } from 'next/server';
import { authenticateV1 } from '@/lib/apikeys';
import { enginePost } from '@/lib/engine';
import type { EngineModifyRequest } from '@/lib/mail';

/** v1: POST /api/v1/mail/modify -- mail:write. one batchModify behind
 *  every label-shaped action: archive (remove INBOX), star/unstar
 *  (STARRED), read/unread (UNREAD), labels. */
export async function POST(req: NextRequest) {
  const auth = await authenticateV1(req, 'mail:write');
  if (!auth.ok) return auth.response;
  const payload = (await req.json().catch(() => null)) as EngineModifyRequest | null;
  if (!payload || typeof payload.account !== 'string' || !Array.isArray(payload.ids) || payload.ids.length === 0) {
    return NextResponse.json({ ok: false, error: 'account and a non-empty ids array are required' }, { status: 400 });
  }
  try {
    const data = await enginePost('/api/modify', payload, { retryEdgeOnce: true });
    return NextResponse.json(data);
  } catch (e) {
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : String(e) },
      { status: 502 },
    );
  }
}
