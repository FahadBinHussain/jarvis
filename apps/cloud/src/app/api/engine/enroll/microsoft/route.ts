import { auth } from '@/auth';
import { NextResponse } from 'next/server';
import { engineBase, EngineConfigError } from '@/lib/engine';

/** microsoft enroll lives on the engine (it owns the oauth client); the
 *  shell only hands the browser over to it. */
export async function GET() {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ ok: false, error: 'unauthorized -- sign in first' }, { status: 401 });
  }
  try {
    return NextResponse.redirect(`${engineBase()}/enroll/microsoft`);
  } catch (e) {
    return NextResponse.json(
      { ok: false, error: e instanceof EngineConfigError ? e.message : String(e) },
      { status: 502 },
    );
  }
}
