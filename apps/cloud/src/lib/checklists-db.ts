/**
 * Supabase access for the checklists feature. same mechanism as the
 * sheets feature (src/lib/sheets-db.ts): the cloud shell talks to
 * the single Supabase project (monitor-mail) directly with
 * node-postgres, one lazy pool per process, max 2, same DATABASE_URL
 * (the Supabase session-mode pooler URL with sslmode=require +
 * uselibpqcompat=true). no second storage mechanism -- same pool
 * pattern, same full-replace save, same loud DbUnavailableError the
 * api route turns into a 503.
 *
 * the tables come from migration 0008_checklists.sql
 * (engine/drizzle): checklists (one row per checklist, position
 * orders the tabs) + checklist_nodes (one row per entry or
 * sub-entry; parent_id null for a top-level entry, otherwise the
 * parent node's id; position orders nodes among their siblings).
 * before the tables exist, every call here throws
 * DbUnavailableError with a plain sentence -- the api route turns
 * it into a 503 and the page falls back to the bundled seed + a
 * local draft instead of failing the page.
 */

import { Pool } from 'pg';
import { DbUnavailableError } from './sheets-db';
import type { Checklist, ChecklistCollection, ChecklistNode } from './checklists';

/** re-exported so the api route imports everything checklists from
 *  this one module -- the class itself lives in sheets-db.ts, the
 *  single definition both features share. */
export { DbUnavailableError } from './sheets-db';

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
      'DATABASE_URL is not set in the shell env -- the checklists tables cannot be reached. set it (same Supabase pooler URL the engine uses) and redeploy.',
    );
  }
  if (pool === null) {
    pool = new Pool({ connectionString: url, max: 2 });
  }
  return pool;
}

function isMissingTables(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /relation "?(checklists|checklist_nodes)"? does not exist/i.test(msg);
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
      'the checklists tables do not exist yet -- migration 0008_checklists.sql has not been applied to Supabase.',
    );
  }
  if (isPoolerDown(e)) {
    return new DbUnavailableError(
      'the Supabase pooler did not answer -- the checklists database is unreachable right now.',
    );
  }
  return new DbUnavailableError(
    `the checklists database did not answer (${e instanceof Error ? e.message : String(e)}).`,
  );
}

interface ChecklistMetaRow {
  id: string;
  name: string;
  position: number;
}

interface ChecklistNodeRow {
  id: string;
  checklist_id: string;
  parent_id: string | null;
  position: number;
  label: string;
  done: boolean;
}

export async function loadCollection(): Promise<ChecklistCollection> {
  const sql = db();
  let meta: ChecklistMetaRow[];
  let rows: ChecklistNodeRow[];
  try {
    meta = (
      await sql.query(
        'SELECT id, name, position FROM checklists ORDER BY position ASC, id ASC',
      )
    ).rows as ChecklistMetaRow[];
    rows = (
      await sql.query(
        'SELECT id, checklist_id, parent_id, position, label, done FROM checklist_nodes ORDER BY checklist_id ASC, position ASC',
      )
    ).rows as ChecklistNodeRow[];
  } catch (e) {
    throw describeDbError(e);
  }
  const checklists: Checklist[] = meta.map((m) => {
    const own = rows
      .filter((r) => r.checklist_id === m.id)
      .sort((a, b) => a.position - b.position);
    // assemble the tree from flat rows: a node whose parent is
    // missing (or whose parent chain loops) lands at the top level
    // instead of vanishing -- a corrupt row must never eat a subtree.
    const byId = new Map<string, ChecklistNode>();
    for (const r of own) {
      byId.set(r.id, { id: r.id, label: r.label, done: r.done === true, children: [] });
    }
    const roots: ChecklistNode[] = [];
    for (const r of own) {
      const node = byId.get(r.id)!;
      const parent = r.parent_id === null ? null : byId.get(r.parent_id);
      if (parent === null || parent === undefined || parent === node) {
        roots.push(node);
      } else {
        parent.children.push(node);
      }
    }
    return { id: m.id, name: m.name, nodes: roots };
  });
  return { checklists };
}

/**
 * full replace: upsert every checklist in the payload, replace its
 * nodes, and delete checklists that are no longer in the payload.
 * idempotent -- a retry after a partial write lands the same state.
 * one statement per round trip (same as the old Neon driver); a
 * failed save leaves the previous state and the client retries.
 * nodes are inserted depth-first, parents before children, so the
 * parent_id foreign key always points at a row that already exists.
 */
export async function saveCollection(coll: ChecklistCollection): Promise<void> {
  const sql = db();
  try {
    const ids = coll.checklists.map((l) => l.id);
    if (ids.length > 0) {
      const placeholders = ids.map((_, i) => `$${i + 1}`).join(', ');
      await sql.query(`DELETE FROM checklists WHERE id NOT IN (${placeholders})`, ids);
    } else {
      await sql.query('DELETE FROM checklists');
    }
    for (let pos = 0; pos < coll.checklists.length; pos++) {
      const l = coll.checklists[pos]!;
      await sql.query(
        `INSERT INTO checklists (id, name, position, updated_at)
         VALUES ($1, $2, $3, now())
         ON CONFLICT (id) DO UPDATE
           SET name = EXCLUDED.name, position = EXCLUDED.position,
               updated_at = now()`,
        [l.id, l.name, pos],
      );
      await sql.query('DELETE FROM checklist_nodes WHERE checklist_id = $1', [l.id]);
      const flat: { node: ChecklistNode; parentId: string | null; position: number }[] = [];
      const walk = (nodes: ChecklistNode[], parentId: string | null) => {
        for (let i = 0; i < nodes.length; i++) {
          const node = nodes[i]!;
          flat.push({ node, parentId, position: i });
          walk(node.children, node.id);
        }
      };
      walk(l.nodes, null);
      for (const { node, parentId, position } of flat) {
        await sql.query(
          `INSERT INTO checklist_nodes (id, checklist_id, parent_id, position, label, done)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [node.id, l.id, parentId, position, node.label, node.done],
        );
      }
    }
  } catch (e) {
    throw describeDbError(e);
  }
}
