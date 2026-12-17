import { auth } from '@/auth';
import { NextResponse, type NextRequest } from 'next/server';
import { enginePost } from '@/lib/engine';

/** revoke a key, session-only: sets revoked_at, effective at once --
 *  the next verify call rejects it. there is no un-revoke; rotate
 *  (create a new key, revoke the old one) is the way back. */
export async function POST(_req: NextRequest, { params }: { params: Promise<{ keyId: string }> }) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ ok: false, error: 'unauthorized -- sign in first' }, { status: 401 });
  }
  const { keyId } = await params;
  try {
    const data = await enginePost(`/api/apikeys/${encodeURIComponent(keyId)}/revoke`, {});
    return NextResponse.json(data);
  } catch (e) {
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : String(e) },
      { status: 502 },
    );
  }
}
