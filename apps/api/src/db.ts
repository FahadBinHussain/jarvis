/**
 * Shared Supabase access for the hosted shell's own tables.
 *
 * The shell talks to the single Supabase project (monitor-mail)
 * directly with node-postgres -- the same pg Pool pattern the mail
 * engine uses, and the same DATABASE_URL value (the Supabase
 * session-mode pooler URL with sslmode=require +
 * uselibpqcompat=true -- the uselibpqcompat flag is required
 * because pg treats sslmode=require as verify-full and Supabase's
 * cert chain is self-signed, same fix the engine needed on
 * 2026-12-02). The engine stays mail-only: sheets and checklists
 * are the shell's own data and do not go through it (decision D3).
 *
 * ONE pool per process, shared by sheets.ts and checklists.ts --
 * two pools would double the connections against the session
 * pooler for no reason. Created lazily, max 2: the shell is
 * long-lived, but the pooler is shared with the engine, so the
 * footprint stays small. (The long-lived engine uses max 8.)
 *
 * Every call that cannot reach the database throws
 * DbUnavailableError with a plain sentence -- the route turns it
 * into a loud 503 naming DATABASE_URL, and the tab falls back to
 * a local draft instead of failing the page or, worse, showing
 * stale data as if it were live.
 */

import { Pool } from 'pg';

export class DbUnavailableError extends Error {}

let pool: Pool | null = null;

export function dbPool(): Pool {
  const url = process.env['DATABASE_URL'];
  if (!url || url.trim() === '') {
    throw new DbUnavailableError(
      'DATABASE_URL is not set in the shell env -- the Supabase tables cannot be reached. ' +
        'set it in apps/api/.env (same session-mode pooler URL the engine uses) and restart the api.',
    );
  }
  if (pool === null) {
    pool = new Pool({ connectionString: url, max: 2, idleTimeoutMillis: 600_000 });
  }
  return pool;
}

/**
 * node-postgres returns jsonb columns already parsed as JS values,
 * not strings -- JSON.parse on an object throws, which used to
 * silently empty every column list and every cell (the grid then
 * came up empty and edits never survived a reload). Accept both
 * shapes: parse strings, pass objects through.
 */
export function parseJsonb(value: unknown): unknown {
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      return null;
    }
  }
  return value;
}

function isMissingTables(e: unknown, tables: readonly string[]): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return tables.some((t) => new RegExp(`relation " ?${t}" ? does not exist`, 'i').test(msg));
}

function isPoolerDown(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /quota|compute|402|payment required|timeout|timed out|connect|ECONNREFUSED|ENOTFOUND/i.test(
    msg,
  );
}

/**
 * Turn a raw pg failure into a DbUnavailableError that names the
 * fix: a missing table names its migration, a dead pooler says so,
 * anything else carries the raw message. Callers answer 503 with
 * { error, fix } -- fix always names DATABASE_URL, the one var
 * that can make this go away.
 */
export function describeDbError(
  e: unknown,
  tables: readonly string[],
  migration: string,
): DbUnavailableError {
  if (e instanceof DbUnavailableError) return e;
  if (isMissingTables(e, tables)) {
    return new DbUnavailableError(
      `the ${tables.join(' / ')} tables do not exist yet -- ${migration} has not been applied to Supabase.`,
    );
  }
  if (isPoolerDown(e)) {
    return new DbUnavailableError(
      'the Supabase pooler did not answer -- the database is unreachable right now.',
    );
  }
  return new DbUnavailableError(
    `the database did not answer (${e instanceof Error ? e.message : String(e)}).`,
  );
}

/** the fix every 503 from this module carries: the one var to set. */
export const DATABASE_URL_FIX =
  'set DATABASE_URL in apps/api/.env to the Supabase session-mode pooler URL the engine uses, then restart the api.';
