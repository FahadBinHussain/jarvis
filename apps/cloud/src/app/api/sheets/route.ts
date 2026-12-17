import { auth } from '@/auth';
import { NextResponse } from 'next/server';
import { DbUnavailableError, getEnrolledEmails, loadWorkbook, saveWorkbook } from '@/lib/sheets-db';
import { applyLiveEnrollment, validateWorkbook } from '@/lib/sheets';

/**
 * GET /api/sheets -> the whole workbook from Supabase.
 * PUT /api/sheets -> full replace with the posted workbook.
 * both sit behind the sign-in wall (middleware + the session check
 * here, same as the /api/engine/* routes). when Supabase is down or the
 * 0007 tables do not exist yet, the answer is a loud 503 -- the grid
 * then starts empty and keeps a local draft instead. there is no
 * bundled copy anymore, so a down database shows as empty, loudly,
 * never as stale data.
 *
 * enrolled is live, not stored: both verbs overlay the Mail Accounts
 * sheet's `enrolled` column from the engine's `accounts` table before
 * answering, so a saved workbook can never carry stale enrollment
 * back to the grid.
 */

function unauthorized() {
  return NextResponse.json({ ok: false, error: 'unauthorized -- sign in first' }, { status: 401 });
}

export async function GET() {
  const session = await auth();
  if (!session?.user) return unauthorized();
  try {
    const workbook = await loadWorkbook();
    const enrolled = await getEnrolledEmails();
    return NextResponse.json({ ok: true, workbook: applyLiveEnrollment(workbook, enrolled) });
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
  const checked = validateWorkbook(body);
  if (!checked.ok) {
    return NextResponse.json({ ok: false, error: checked.error }, { status: 400 });
  }
  try {
    // re-derive enrolled before saving, so a hand-edited `enrolled`
    // cell (or a stale one from an old draft) never lands in the db
    // as if it were true -- enrollment is the engine's fact, not a note.
    const enrolled = await getEnrolledEmails();
    await saveWorkbook(applyLiveEnrollment(checked.workbook, enrolled));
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
