import { auth } from '@/auth';
import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import {
  DEVICE_COOKIE,
  OutlookConfigError,
  requestDeviceCode,
  sealDeviceCode,
} from '@/lib/outlook-device';

/**
 * POST /api/outlook/device-start: begin one outlook device-code flow.
 *
 * Returns the user_code + verification uri for the browser. The
 * device_code itself NEVER leaves the server: it is sealed into an
 * httpOnly cookie (path /api/outlook) that only device-status reads.
 * No tokens in the JSON, no tokens in logs.
 */
export async function POST() {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ ok: false, error: 'unauthorized -- sign in first' }, { status: 401 });
  }
  try {
    const started = await requestDeviceCode();
    const sealed = sealDeviceCode(started.deviceCode, started.expiresIn);
    const jar = await cookies();
    jar.set(DEVICE_COOKIE, sealed, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      path: '/api/outlook',
      maxAge: Math.min(started.expiresIn, 900),
    });
    return NextResponse.json({
      ok: true,
      user_code: started.userCode,
      verification_uri: started.verificationUri,
      verification_uri_complete: started.verificationUriComplete,
      expires_in: started.expiresIn,
      interval: started.interval,
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const status = e instanceof OutlookConfigError ? 503 : 502;
    return NextResponse.json({ ok: false, error: message }, { status });
  }
}
