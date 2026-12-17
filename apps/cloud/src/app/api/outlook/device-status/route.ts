import { auth } from '@/auth';
import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import {
  DEVICE_COOKIE,
  deviceClientId,
  fetchMsProfileEmail,
  openDeviceCode,
  pollDeviceCode,
} from '@/lib/outlook-device';
import { enginePost } from '@/lib/engine';

/**
 * GET /api/outlook/device-status: one poll of the in-flight device-code
 * flow. The browser polls this every `interval` seconds until the user
 * finishes signing in at microsoft.com/devicelogin.
 *
 * - pending: keep polling (retryIn says how long to wait when
 *   microsoft asked us to slow down).
 * - expired / denied: the session is dead -- the cookie is cleared
 *   and the user starts again.
 * - done: the mailbox is resolved via Graph server-side, then the
 *   refresh token is imported into the engine server-side (the shell's
 *   engine proxy pattern -- ENGINE_SHARED_SECRET never reaches the
 *   browser). The cookie is cleared either way: on success the flow
 *   is over; on import failure the user starts a fresh flow (the
 *   upsert is idempotent, so a re-import of a landed account is a
 *   no-op, and the message says to check the overview first).
 */
export async function GET() {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ ok: false, error: 'unauthorized -- sign in first' }, { status: 401 });
  }
  const jar = await cookies();
  const sealed = jar.get(DEVICE_COOKIE)?.value;
  if (!sealed) {
    return NextResponse.json(
      { ok: false, error: 'no sign-in in progress -- start again from the outlook import page.' },
      { status: 400 },
    );
  }
  const clear = () => {
    jar.set(DEVICE_COOKIE, '', { maxAge: 0, path: '/api/outlook' });
  };
  let dc: string;
  try {
    dc = openDeviceCode(sealed).dc;
  } catch (e) {
    clear();
    return NextResponse.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, { status: 400 });
  }
  try {
    const polled = await pollDeviceCode(dc);
    if (polled.status === 'pending') {
      return NextResponse.json({
        ok: true,
        status: 'pending',
        ...(polled.retryIn ? { retryIn: polled.retryIn } : {}),
      });
    }
    clear();
    if (polled.status === 'expired') {
      return NextResponse.json({
        ok: true,
        status: 'expired',
        error: 'the sign-in code expired before you finished -- start again.',
      });
    }
    if (polled.status === 'denied') {
      return NextResponse.json({
        ok: true,
        status: 'denied',
        error: 'the sign-in was refused on the microsoft page -- start again if that was a mistake.',
      });
    }
    const email = await fetchMsProfileEmail(polled.accessToken);
    try {
      await enginePost<{ ok: boolean; email: string }>('/api/outlook/import', {
        email,
        refreshToken: polled.refreshToken,
        msClientId: deviceClientId(),
      });
    } catch (e) {
      return NextResponse.json(
        {
          ok: false,
          error: `signed in as ${email}, but the import into the engine failed: ${e instanceof Error ? e.message : String(e)} -- check the overview first: if the mailbox is there, it landed; if not, start again.`,
        },
        { status: 502 },
      );
    }
    return NextResponse.json({ ok: true, status: 'done', email });
  } catch (e) {
    return NextResponse.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, { status: 502 });
  }
}
