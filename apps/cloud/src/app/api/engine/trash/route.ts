import { auth } from '@/auth';
import { NextResponse, type NextRequest } from 'next/server';
import { enginePost } from '@/lib/engine';
import type { EngineTrashRequest } from '@/lib/mail';

/** proxy: POST /api/engine/trash -> engine POST /api/trash. moves
 *  messages to trash via gmail; permanent delete does not exist in this
 *  app by design (it would need the full mail.google.com scope). */
export async function POST(req: NextRequest) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ ok: false, error: 'unauthorized -- sign in first' }, { status: 401 });
  }
  const payload = (await req.json().catch(() => null)) as EngineTrashRequest | null;
  if (!payload || typeof payload.account !== 'string' || !Array.isArray(payload.ids) || payload.ids.length === 0) {
    return NextResponse.json({ ok: false, error: 'account and a non-empty ids array are required' }, { status: 400 });
  }
  try {
    const data = await enginePost('/api/trash', payload, { retryEdgeOnce: true });
    return NextResponse.json(data);
  } catch (e) {
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : String(e) },
      { status: 502 },
    );
  }
}
