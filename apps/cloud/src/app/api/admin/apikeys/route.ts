import { auth } from '@/auth';
import { NextResponse, type NextRequest } from 'next/server';
import { engineFetch, enginePost } from '@/lib/engine';

/** key management, session-only: the dashboard calls these, never
 *  the v1 key routes. GET lists keys (no hashes, ever); POST creates
 *  one and returns the raw secret ONCE -- the page shows it a single
 *  time and the server forgets it. */

export interface AdminApiKeyRow {
  keyId: string;
  name: string;
  scopes: string[];
  createdBy: string;
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export async function GET() {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ ok: false, error: 'unauthorized -- sign in first' }, { status: 401 });
  }
  try {
    const data = await engineFetch<{ keys: AdminApiKeyRow[] }>('/api/apikeys');
    return NextResponse.json(data);
  } catch (e) {
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : String(e) },
      { status: 502 },
    );
  }
}

export async function POST(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.email) {
    return NextResponse.json({ ok: false, error: 'unauthorized -- sign in first' }, { status: 401 });
  }
  const body = (await req.json().catch(() => null)) as {
    name?: unknown;
    scopes?: unknown;
    expiresAt?: unknown;
  } | null;
  if (!body || typeof body.name !== 'string' || body.name.trim() === '') {
    return NextResponse.json({ ok: false, error: 'name is required' }, { status: 400 });
  }
  if (!Array.isArray(body.scopes) || body.scopes.length === 0) {
    return NextResponse.json({ ok: false, error: 'at least one scope is required' }, { status: 400 });
  }
  try {
    const data = await enginePost<{ ok: boolean; keyId: string; key: string; scopes: string[]; expiresAt: string | null }>(
      '/api/apikeys',
      { name: body.name.trim(), scopes: body.scopes, expiresAt: body.expiresAt ?? null, createdBy: session.user.email },
    );
    return NextResponse.json(data, { status: 201 });
  } catch (e) {
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : String(e) },
      { status: 502 },
    );
  }
}
