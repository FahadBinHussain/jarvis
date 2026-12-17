import { auth } from '@/auth';
import { NextResponse } from 'next/server';
import { DbUnavailableError, loadCollection, saveCollection } from '@/lib/checklists-db';
import { validateCollection } from '@/lib/checklists';

/**
 * GET /api/checklists -> the whole collection from Supabase.
 * PUT /api/checklists -> full replace with the posted collection.
 * both sit behind the sign-in wall (middleware + the session check
 * here, same as the /api/sheets route). when Supabase is down or the
 * 0008 tables do not exist yet, the answer is a loud 503 -- the page
 * then falls back to the bundled seed + a local draft instead.
 */

function unauthorized() {
  return NextResponse.json({ ok: false, error: 'unauthorized -- sign in first' }, { status: 401 });
}

export async function GET() {
  const session = await auth();
  if (!session?.user) return unauthorized();
  try {
    const collection = await loadCollection();
    return NextResponse.json({ ok: true, collection });
  } catch (e) {
    if (e instanceof DbUnavailableError) {
      return NextResponse.json({ ok: false, error: e.message }, { status: 503 });
    }
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : String(e) },
      { status: 502 },
    );
  }
}

export async function PUT(req: Request) {
  const session = await auth();
  if (!session?.user) return unauthorized();
  let body: unknown;
  try {
    body = (await req.json()) as unknown;
  } catch {
    return NextResponse.json({ ok: false, error: 'body is not valid JSON' }, { status: 400 });
  }
  const checked = validateCollection(body);
  if (!checked.ok) {
    return NextResponse.json({ ok: false, error: checked.error }, { status: 400 });
  }
  try {
    await saveCollection(checked.collection);
    return NextResponse.json({ ok: true });
  } catch (e) {
    if (e instanceof DbUnavailableError) {
      return NextResponse.json({ ok: false, error: e.message }, { status: 503 });
    }
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : String(e) },
      { status: 502 },
    );
  }
}
