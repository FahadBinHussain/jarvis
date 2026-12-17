import { auth } from '@/auth';
import { NextResponse, type NextRequest } from 'next/server';
import { engineFetch } from '@/lib/engine';
import type { EngineMailResponse } from '@/lib/mail';

/** proxy: GET /api/engine/mail?folder=&limit=&q=&provider=&account= -> engine GET /api/mail. */
export async function GET(req: NextRequest) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ ok: false, error: 'unauthorized -- sign in first' }, { status: 401 });
  }
  const folder = req.nextUrl.searchParams.get('folder') ?? 'inbox';
  const limit = req.nextUrl.searchParams.get('limit') ?? '50';
  const offset = req.nextUrl.searchParams.get('offset') ?? '0';
  const q = req.nextUrl.searchParams.get('q');
  const provider = req.nextUrl.searchParams.get('provider');
  const account = req.nextUrl.searchParams.get('account');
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
