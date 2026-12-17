/**
 * Supabase access for the sheets feature. the cloud shell talks to the
 * single Supabase project (monitor-mail) directly with node-postgres --
 * the same pg Pool pattern the mail engine uses (engine/src/db/
 * client.ts), and the same DATABASE_URL value (deploy-secrets.env on
 * the VM, Vercel env in production). the mail engine owns mail;
 * sheets are the user's own data store and do not go through it.
 * DATABASE_URL is the Supabase session-mode pooler URL
 * (aws-1-ap-southeast-1.pooler.supabase.com:5432) with
 * sslmode=require + uselibpqcompat=true -- the uselibpqcompat flag
 * is required because pg treats sslmode=require as verify-full and
 * Supabase's cert chain is self-signed (same fix the engine needed
 * on 2026-12-02).
 *
 * the tables come from migration 0007_sheets.sql (engine/drizzle),
 * applied to Supabase by the Dec 2 mail move (all 9 tables were
 * restored there). the Neon project is rollback-only now.
 * before the tables exist, every call here throws DbUnavailableError
 * with a plain sentence -- the api route turns it into a 503 and the
 * grid starts empty and keeps a local draft instead of failing the
 * page.
 */

import { Pool } from 'pg';
import type { Sheet, Workbook } from './sheets';

export class DbUnavailableError extends Error {}

/**
 * one pool per process, created lazily. max 2: the shell runs on
 * Vercel serverless, where each function instance holds its own
 * connections against the Supabase session pooler -- keep the
 * footprint small. (the long-lived engine uses max 8.)
 */
let pool: Pool | null = null;

function db(): Pool {
  const url = process.env['DATABASE_URL'];
  if (!url || url.trim() === '') {
    throw new DbUnavailableError(
      'DATABASE_URL is not set in the shell env -- the sheets tables cannot be reached. set it (same Supabase pooler URL the engine uses) and redeploy.',
    );
  }
  if (pool === null) {
    pool = new Pool({ connectionString: url, max: 2 });
  }
  return pool;
}

function isMissingTables(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /relation "?(sheets|sheet_rows)"? does not exist/i.test(msg);
}

function isPoolerDown(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /quota|compute|402|payment required|timeout|timed out|connect|ECONNREFUSED|ENOTFOUND/i.test(
    msg,
  );
}

function describeDbError(e: unknown): DbUnavailableError {
  if (e instanceof DbUnavailableError) return e;
  if (isMissingTables(e)) {
    return new DbUnavailableError(
      'the sheets tables do not exist yet -- migration 0007_sheets.sql has not been applied to Supabase.',
    );
  }
  if (isPoolerDown(e)) {
    return new DbUnavailableError(
      'the Supabase pooler did not answer -- the sheets database is unreachable right now.',
    );
  }
  return new DbUnavailableError(
    `the sheets database did not answer (${e instanceof Error ? e.message : String(e)}).`,
  );
}

interface SheetMetaRow {
  id: string;
  name: string;
  position: number;
  columns: string | unknown;
}

interface SheetRowRow {
  id: string;
  sheet_id: string;
  row_index: number;
  data: string | unknown;
}

/**
 * node-postgres returns jsonb columns already parsed as JS values,
 * not strings -- JSON.parse on an object throws, which used to
 * silently empty every column list and every cell (the grid then
 * came up empty and edits never survived a reload).
 * accept both shapes: parse strings, pass objects through.
 */
function parseJsonb(value: unknown): unknown {
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      return null;
    }
  }
  return value;
}

export async function loadWorkbook(): Promise<Workbook> {
  const sql = db();
  let meta: SheetMetaRow[];
  let rows: SheetRowRow[];
  try {
    meta = (
      await sql.query(
        'SELECT id, name, position, columns FROM sheets ORDER BY position ASC, id ASC',
      )
    ).rows as SheetMetaRow[];
    rows = (
      await sql.query(
        'SELECT id, sheet_id, row_index, data FROM sheet_rows ORDER BY sheet_id ASC, row_index ASC',
      )
    ).rows as SheetRowRow[];
  } catch (e) {
    throw describeDbError(e);
  }
  const sheets: Sheet[] = meta.map((m) => {
    let columns: Sheet['columns'] = [];
    const parsedCols: unknown = parseJsonb(m.columns);
    if (Array.isArray(parsedCols)) {
      columns = parsedCols.filter(
        (c): c is Sheet['columns'][number] =>
          typeof c === 'object' &&
          c !== null &&
          typeof (c as { id?: unknown }).id === 'string' &&
          typeof (c as { name?: unknown }).name === 'string',
      );
    }
    const sheetRows = rows
      .filter((r) => r.sheet_id === m.id)
      .sort((a, b) => a.row_index - b.row_index)
      .map((r) => {
        let cells: Record<string, string> = {};
        const parsed: unknown = parseJsonb(r.data);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
            cells[k] = typeof v === 'string' ? v : String(v ?? '');
          }
        }
        for (const c of columns) if (!(c.id in cells)) cells[c.id] = '';
        return { id: r.id, cells };
      });
    return { id: m.id, name: m.name, columns, rows: sheetRows };
  });
  return { sheets };
}

/**
 * the live enrolled set: every email in the engine's `accounts` table
 * (one row per enrolled mailbox, same Supabase project, same pool as
 * the sheets tables -- no new connection, no engine round trip). the
 * api route overlays this onto the Mail Accounts sheet's `enrolled`
 * column on every read and re-derives it on every save, so the column
 * can never go stale the way the Nov 22 file figures did.
 */
export async function getEnrolledEmails(): Promise<Set<string>> {
  const sql = db();
  let rows: { email: string }[];
  try {
    rows = (await sql.query('SELECT email FROM accounts')).rows as { email: string }[];
  } catch (e) {
    throw describeDbError(e);
  }
  return new Set(
    rows
      .map((r) => r.email.trim().toLowerCase())
      .filter((e) => e !== ''),
  );
}

/**
 * full replace: upsert every sheet in the payload, replace its rows,
 * and delete sheets that are no longer in the payload. idempotent --
 * a retry after a partial write lands the same state. one statement
 * per round trip (same as the old Neon driver); a failed save leaves
 * the previous state and the client retries.
 */
export async function saveWorkbook(wb: Workbook): Promise<void> {
  const sql = db();
  try {
    const ids = wb.sheets.map((s) => s.id);
    if (ids.length > 0) {
      const placeholders = ids.map((_, i) => `$${i + 1}`).join(', ');
      await sql.query(`DELETE FROM sheets WHERE id NOT IN (${placeholders})`, ids);
    } else {
      await sql.query('DELETE FROM sheets');
    }
    for (let pos = 0; pos < wb.sheets.length; pos++) {
      const s = wb.sheets[pos]!;
      await sql.query(
        `INSERT INTO sheets (id, name, position, columns, updated_at)
         VALUES ($1, $2, $3, $4::jsonb, now())
         ON CONFLICT (id) DO UPDATE
           SET name = EXCLUDED.name, position = EXCLUDED.position,
               columns = EXCLUDED.columns, updated_at = now()`,
        [s.id, s.name, pos, JSON.stringify(s.columns)],
      );
      await sql.query('DELETE FROM sheet_rows WHERE sheet_id = $1', [s.id]);
      for (let ri = 0; ri < s.rows.length; ri++) {
        const r = s.rows[ri]!;
        await sql.query(
          `INSERT INTO sheet_rows (id, sheet_id, row_index, data)
           VALUES ($1, $2, $3, $4::jsonb)`,
          [r.id, s.id, ri, JSON.stringify(r.cells)],
        );
      }
    }
  } catch (e) {
    throw describeDbError(e);
  }
}
