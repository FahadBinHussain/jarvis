import { NextResponse, type NextRequest } from 'next/server';
import { authenticateV1 } from '@/lib/apikeys';
import { engineFetch } from '@/lib/engine';
import type { EngineMessage } from '@/lib/mail';

/** v1: GET /api/v1/mail/:id?account= -- mail:read. one message, body
 *  from the DB cache (fetch-on-miss, like the dashboard reader). */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authenticateV1(req, 'mail:read');
  if (!auth.ok) return auth.response;
  const { id } = await params;
  const account = req.nextUrl.searchParams.get('account') ?? '';
  if (!account) {
    return NextResponse.json({ ok: false, error: 'account is required' }, { status: 400 });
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
