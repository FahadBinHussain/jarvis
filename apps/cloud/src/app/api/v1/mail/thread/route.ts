import { NextResponse, type NextRequest } from 'next/server';
import { authenticateV1 } from '@/lib/apikeys';
import { engineFetch } from '@/lib/engine';
import type { EngineThread } from '@/lib/mail';

/** v1: GET /api/v1/mail/thread?account=&thread= -- mail:read. a whole
 *  conversation, oldest first, bodies included. */
export async function GET(req: NextRequest) {
  const auth = await authenticateV1(req, 'mail:read');
  if (!auth.ok) return auth.response;
  const account = req.nextUrl.searchParams.get('account') ?? '';
  const thread = req.nextUrl.searchParams.get('thread') ?? '';
  if (!account || !thread) {
    return NextResponse.json({ ok: false, error: 'account and thread are required' }, { status: 400 });
  }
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
