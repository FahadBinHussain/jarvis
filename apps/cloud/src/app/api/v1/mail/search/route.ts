import { NextResponse, type NextRequest } from 'next/server';
import { authenticateV1 } from '@/lib/apikeys';
import { engineFetch } from '@/lib/engine';
import type { EngineMailResponse } from '@/lib/mail';

/** v1: GET /api/v1/mail/search?folder=&limit=&offset=&q=&provider=&account= -- mail:read.
 *  the same mirror search the dashboard uses (?q= turns /api/mail into
 *  a search); folder is ignored in search mode, like gmail. */
export async function GET(req: NextRequest) {
  const auth = await authenticateV1(req, 'mail:read');
  if (!auth.ok) return auth.response;
  const params = req.nextUrl.searchParams;
  const folder = params.get('folder') ?? 'inbox';
  const limit = params.get('limit') ?? '50';
  const offset = params.get('offset') ?? '0';
  const q = params.get('q');
  const provider = params.get('provider');
  const account = params.get('account');
  try {
    const data = await engineFetch<EngineMailResponse>(
      `/api/mail?folder=${encodeURIComponent(folder)}&limit=${encodeURIComponent(limit)}&offset=${encodeURIComponent(offset)}${q ? `&q=${encodeURIComponent(q)}` : ''}${provider ? `&provider=${encodeURIComponent(provider)}` : ''}${account ? `&account=${encodeURIComponent(account)}` : ''}`,
    );
    return NextResponse.json(data);
  } catch (e) {
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : String(e) },
      { status: 502 },
    );
  }
}
