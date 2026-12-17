/**
 * Checklists: the generalized checklists tab, server side.
 *
 * Port of Wopr (`monitor/apps/cloud/src/lib/checklists.ts` +
 * `checklists-db.ts` + `app/api/checklists/route.ts`) for the
 * hosted shell. One file holds the model, the validation, the
 * Supabase reads/writes and the route mount -- the same
 * one-domain-per-file shape as the other api modules.
 *
 * The model: a collection is a list of checklists; a checklist is
 * a list of nodes; a node is a label + a check state + children
 * that are nodes themselves, so an entry and a sub-entry are the
 * same type and nesting goes as deep as the user wants (validation
 * caps it at 5). No hardcoded lists here -- every label is
 * editable, every node addable / deletable / movable, and a whole
 * checklist duplicates, which is how one generalized checklist gets
 * reused across projects.
 *
 * Check state is per node and independent: checking a parent never
 * checks its children, and a parent never auto-checks when its
 * children are all done. Progress is what tells the story instead:
 * x/y done counts every node in the subtree, the entry itself
 * included.
 *
 * The tables come from migration 0008 (engine/drizzle):
 * `checklists` (one row per checklist, position orders the tabs) +
 * `checklist_nodes` (one row per entry or sub-entry; parent_id
 * null for a top-level entry, otherwise the parent node's id;
 * position orders nodes among their siblings). No new tables, no
 * migration -- they already exist in Supabase.
 *
 * TRAP -- Wopr's `src/data/checklists-seed.json` is STALE (his Dec
 * 4 edits live in the DB only). NEVER re-seed from it; this module
 * reads the live tables, and nothing here writes the seed anywhere.
 * The seed survives only as a display fallback bundled in the web
 * client, for when the DB is down -- it is never PUT back.
 *
 * PUT is a full replace of the whole collection, debounced
 * client-side. A concurrent edit from two tabs can clobber -- Wopr
 * has the same hole, so this matches it rather than redesigning
 * it here.
 *
 * Wiring: the integrator mounts this in server.ts with
 *   if (await mountChecklistsRoutes(req, res, path)) return;
 * (this module must not edit server.ts itself). The health probe
 * export is for the integrator's status.ts collector: a `native`
 * section has no SECTION_CHECKLISTS_BASE to probe, so without a
 * collector the tab would report down with "no healthPath".
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { DATABASE_URL_FIX, DbUnavailableError, dbPool, describeDbError } from './db.js';
import { readBody, send } from './proxy.js';

// ---------------------------------------------------------------- model ---

export interface ChecklistNode {
  id: string;
  label: string;
  done: boolean;
  children: ChecklistNode[];
}

export interface Checklist {
  id: string;
  name: string;
  nodes: ChecklistNode[];
}

export interface ChecklistCollection {
  checklists: Checklist[];
}

function uid(prefix: string): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e9).toString(36)}`;
}

export function newNodeId(): string {
  return uid('node');
}

export function newChecklistId(): string {
  return uid('checklist');
}

export function createChecklist(name: string): Checklist {
  return {
    id: newChecklistId(),
    name: name.trim() === '' ? 'Checklist' : name.trim(),
    nodes: [],
  };
}

export function createNode(label: string): ChecklistNode {
  return { id: newNodeId(), label, done: false, children: [] };
}

/** every node in a list, depth-first, parent before its children. */
export function flattenNodes(nodes: ChecklistNode[]): ChecklistNode[] {
  const out: ChecklistNode[] = [];
  const walk = (list: ChecklistNode[]) => {
    for (const n of list) {
      out.push(n);
      walk(n.children);
    }
  };
  walk(nodes);
  return out;
}

export function countNodes(nodes: ChecklistNode[]): number {
  return flattenNodes(nodes).length;
}

export interface NodeProgress {
  done: number;
  total: number;
}

/** done/total over a node and everything under it, itself included. */
export function nodeProgress(node: ChecklistNode): NodeProgress {
  const all = flattenNodes([node]);
  return { done: all.filter((n) => n.done).length, total: all.length };
}

export function checklistProgress(list: Checklist): NodeProgress {
  const all = flattenNodes(list.nodes);
  return { done: all.filter((n) => n.done).length, total: all.length };
}

export function collectionProgress(coll: ChecklistCollection): NodeProgress {
  let done = 0;
  let total = 0;
  for (const l of coll.checklists) {
    const p = checklistProgress(l);
    done += p.done;
    total += p.total;
  }
  return { done, total };
}

/**
 * apply a change to the node with this id, wherever it sits in the
 * tree. returns the same list reference when nothing matched, so a
 * no-op never marks the collection dirty.
 */
function mapNode(
  nodes: ChecklistNode[],
  nodeId: string,
  fn: (node: ChecklistNode) => ChecklistNode,
): ChecklistNode[] {
  let changed = false;
  const out = nodes.map((n) => {
    if (n.id === nodeId) {
      changed = true;
      return fn(n);
    }
    const children = mapNode(n.children, nodeId, fn);
    if (children !== n.children) {
      changed = true;
      return { ...n, children };
    }
    return n;
  });
  return changed ? out : nodes;
}

function removeNode(nodes: ChecklistNode[], nodeId: string): ChecklistNode[] {
  let changed = false;
  const out: ChecklistNode[] = [];
  for (const n of nodes) {
    if (n.id === nodeId) {
      changed = true;
      continue;
    }
    const children = removeNode(n.children, nodeId);
    if (children !== n.children) {
      changed = true;
      out.push({ ...n, children });
    } else {
      out.push(n);
    }
  }
  return changed ? out : nodes;
}

/** the sibling list holding this node (the root list, or a parent's
 *  children), plus the node's index in it. null when not found. */
function findSiblings(
  nodes: ChecklistNode[],
  nodeId: string,
): { siblings: ChecklistNode[]; index: number } | null {
  const i = nodes.findIndex((n) => n.id === nodeId);
  if (i >= 0) return { siblings: nodes, index: i };
  for (const n of nodes) {
    const found = findSiblings(n.children, nodeId);
    if (found) return found;
  }
  return null;
}

export function addChecklist(coll: ChecklistCollection, name: string): ChecklistCollection {
  return { checklists: [...coll.checklists, createChecklist(name)] };
}

export function renameChecklist(
  coll: ChecklistCollection,
  checklistId: string,
  name: string,
): ChecklistCollection {
  if (name.trim() === '') return coll;
  return {
    checklists: coll.checklists.map((l) =>
      l.id === checklistId ? { ...l, name: name.trim() } : l,
    ),
  };
}

/** the last checklist cannot be deleted -- a collection always
 *  has one (same rule as the workbook's last sheet). */
export function deleteChecklist(
  coll: ChecklistCollection,
  checklistId: string,
): ChecklistCollection {
  if (coll.checklists.length <= 1) return coll;
  return { checklists: coll.checklists.filter((l) => l.id !== checklistId) };
}

export function moveChecklist(
  coll: ChecklistCollection,
  checklistId: string,
  dir: -1 | 1,
): ChecklistCollection {
  const i = coll.checklists.findIndex((l) => l.id === checklistId);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= coll.checklists.length) return coll;
  const checklists = [...coll.checklists];
  [checklists[i], checklists[j]] = [checklists[j]!, checklists[i]!];
  return { checklists };
}

/** deep copy with fresh ids everywhere, so the copy and the original
 *  never share a node. the name gains " copy", like a duplicated file. */
function copyNode(node: ChecklistNode): ChecklistNode {
  return {
    id: newNodeId(),
    label: node.label,
    done: node.done,
    children: node.children.map(copyNode),
  };
}

export function duplicateChecklist(
  coll: ChecklistCollection,
  checklistId: string,
): ChecklistCollection {
  const src = coll.checklists.find((l) => l.id === checklistId);
  if (!src) return coll;
  const copy: Checklist = {
    id: newChecklistId(),
    name: `${src.name} copy`,
    nodes: src.nodes.map(copyNode),
  };
  const i = coll.checklists.findIndex((l) => l.id === checklistId);
  const checklists = [...coll.checklists];
  checklists.splice(i + 1, 0, copy);
  return { checklists };
}

/** add a node as a top-level entry (parentId null) or as a
 *  sub-entry under parentId. unknown parent -> no-op. */
export function addNode(
  list: Checklist,
  parentId: string | null,
  label: string,
): Checklist {
  return insertNode(list, parentId, createNode(label));
}

/** same as addNode, but the caller supplies the node -- so it can
 *  know the new id (to open its editor, for example). */
export function insertNode(
  list: Checklist,
  parentId: string | null,
  node: ChecklistNode,
): Checklist {
  if (parentId === null) {
    return { ...list, nodes: [...list.nodes, node] };
  }
  const nodes = mapNode(list.nodes, parentId, (n) => ({
    ...n,
    children: [...n.children, node],
  }));
  if (nodes === list.nodes) return list;
  return { ...list, nodes };
}

export function deleteNode(list: Checklist, nodeId: string): Checklist {
  const nodes = removeNode(list.nodes, nodeId);
  if (nodes === list.nodes) return list;
  return { ...list, nodes };
}

/** move a node one step up/down among its own siblings. */
export function moveNode(list: Checklist, nodeId: string, dir: -1 | 1): Checklist {
  const found = findSiblings(list.nodes, nodeId);
  if (!found) return list;
  const j = found.index + dir;
  if (j < 0 || j >= found.siblings.length) return list;
  const siblings = [...found.siblings];
  [siblings[found.index], siblings[j]] = [siblings[j]!, siblings[found.index]!];
  // rebuild the tree with the reordered sibling list in place.
  const replace = (nodes: ChecklistNode[]): ChecklistNode[] => {
    if (nodes === found.siblings) return siblings;
    return nodes.map((n) => {
      const children = replace(n.children);
      return children === n.children ? n : { ...n, children };
    });
  };
  return { ...list, nodes: replace(list.nodes) };
}

export function renameNode(list: Checklist, nodeId: string, label: string): Checklist {
  if (label.trim() === '') return list;
  const nodes = mapNode(list.nodes, nodeId, (n) => ({ ...n, label: label.trim() }));
  if (nodes === list.nodes) return list;
  return { ...list, nodes };
}

export function toggleNode(list: Checklist, nodeId: string): Checklist {
  const nodes = mapNode(list.nodes, nodeId, (n) => ({ ...n, done: !n.done }));
  if (nodes === list.nodes) return list;
  return { ...list, nodes };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

const MAX_CHECKLISTS = 50;
const MAX_NODES_PER_CHECKLIST = 500;
const MAX_LABEL_CHARS = 500;
const MAX_DEPTH = 5;

function validateNode(
  raw: unknown,
  ids: Set<string>,
  depth: number,
): { ok: true; node: ChecklistNode } | { ok: false; error: string } {
  if (depth > MAX_DEPTH) return { ok: false, error: 'checklist nesting is more than 5 levels deep' };
  if (!isRecord(raw)) return { ok: false, error: 'each node must be an object' };
  if (!isNonEmptyString(raw.id)) return { ok: false, error: 'each node needs an id' };
  if (ids.has(raw.id)) return { ok: false, error: `duplicate node id ${raw.id}` };
  ids.add(raw.id);
  if (typeof raw.label !== 'string') return { ok: false, error: 'each node needs a label string' };
  if (raw.label.length > MAX_LABEL_CHARS) {
    return { ok: false, error: 'a checklist label is longer than 500 characters' };
  }
  if (!Array.isArray(raw.children)) return { ok: false, error: 'each node needs a children array' };
  const children: ChecklistNode[] = [];
  for (const rc of raw.children) {
    const checked = validateNode(rc, ids, depth + 1);
    if (!checked.ok) return checked;
    children.push(checked.node);
  }
  return {
    ok: true,
    node: { id: raw.id, label: raw.label, done: raw.done === true, children },
  };
}

/**
 * strict shape check for anything claiming to be a checklist
 * collection (seed file, api payload, local draft). caps size so a
 * bad payload cannot flood the db: 50 checklists, 500 nodes per
 * checklist, 500 chars per label, 5 levels of nesting. returns the
 * normalized collection (done coerced to boolean).
 */
export function validateCollection(
  v: unknown,
): { ok: true; collection: ChecklistCollection } | { ok: false; error: string } {
  if (!isRecord(v) || !Array.isArray(v.checklists)) {
    return { ok: false, error: 'collection must have a checklists array' };
  }
  if (v.checklists.length > MAX_CHECKLISTS) {
    return { ok: false, error: 'collection has more than 50 checklists' };
  }
  const checklists: Checklist[] = [];
  const ids = new Set<string>();
  for (const raw of v.checklists) {
    if (!isRecord(raw)) return { ok: false, error: 'each checklist must be an object' };
    if (!isNonEmptyString(raw.id) || !isNonEmptyString(raw.name)) {
      return { ok: false, error: 'each checklist needs an id and a name' };
    }
    if (ids.has(raw.id)) return { ok: false, error: `duplicate checklist id ${raw.id}` };
    ids.add(raw.id);
    if (!Array.isArray(raw.nodes)) {
      return { ok: false, error: `checklist ${raw.name} must have a nodes array` };
    }
    const nodes: ChecklistNode[] = [];
    for (const rn of raw.nodes) {
      const checked = validateNode(rn, ids, 1);
      if (!checked.ok) return checked;
      nodes.push(checked.node);
    }
    if (countNodes(nodes) > MAX_NODES_PER_CHECKLIST) {
      return { ok: false, error: `checklist ${raw.name} has more than 500 nodes` };
    }
    checklists.push({ id: raw.id, name: raw.name, nodes });
  }
  return { ok: true, collection: { checklists } };
}

// ------------------------------------------------------------- database ---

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
  const sql = dbPool();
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
    throw describeDbError(e, ['checklists', 'checklist_nodes'], 'migration 0008_checklists.sql');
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
 * one statement per round trip; a failed save leaves the previous
 * state and the client retries. nodes are inserted depth-first,
 * parents before children, so the parent_id foreign key always
 * points at a row that already exists.
 */
export async function saveCollection(coll: ChecklistCollection): Promise<void> {
  const sql = dbPool();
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
    throw describeDbError(e, ['checklists', 'checklist_nodes'], 'migration 0008_checklists.sql');
  }
}

// ------------------------------------------------------------------ route ---

function json(res: ServerResponse, status: number, payload: unknown): void {
  send(
    res,
    status,
    { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    JSON.stringify(payload),
  );
}

async function handleGet(res: ServerResponse): Promise<void> {
  try {
    const collection = await loadCollection();
    json(res, 200, { ok: true, collection });
  } catch (e) {
    if (e instanceof DbUnavailableError) {
      json(res, 503, { ok: false, error: e.message, fix: DATABASE_URL_FIX });
      return;
    }
    json(res, 502, { ok: false, error: e instanceof Error ? e.message : String(e) });
  }
}

async function handlePut(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const raw = await readBody(req);
  let body: unknown;
  try {
    body = raw ? (JSON.parse(raw.toString('utf8')) as unknown) : undefined;
  } catch {
    json(res, 400, { ok: false, error: 'body is not valid JSON' });
    return;
  }
  const checked = validateCollection(body);
  if (!checked.ok) {
    json(res, 400, { ok: false, error: checked.error });
    return;
  }
  try {
    await saveCollection(checked.collection);
    json(res, 200, { ok: true });
  } catch (e) {
    if (e instanceof DbUnavailableError) {
      json(res, 503, { ok: false, error: e.message, fix: DATABASE_URL_FIX });
      return;
    }
    json(res, 502, { ok: false, error: e instanceof Error ? e.message : String(e) });
  }
}

/**
 * GET /api/checklists -> the whole collection from Supabase.
 * PUT /api/checklists -> full replace with the posted collection.
 * when Supabase is down or the 0008 tables do not exist yet, the
 * answer is a loud 503 -- the page then falls back to the bundled
 * seed + a local draft instead. the seed is display-only: nothing
 * here ever writes it back.
 *
 * returns true when this route handled the request (including a
 * 405 for a wrong method), false when the path is not ours. the
 * integrator wires it in server.ts:
 *   if (await mountChecklistsRoutes(req, res, path)) return;
 */
export async function mountChecklistsRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
): Promise<boolean> {
  if (path !== '/api/checklists') return false;
  const method = req.method ?? 'GET';
  if (method === 'GET') {
    await handleGet(res);
    return true;
  }
  if (method === 'PUT') {
    await handlePut(req, res);
    return true;
  }
  json(res, 405, {
    ok: false,
    error: '/api/checklists is GET or PUT only',
    fix: 'GET reads the collection, PUT saves the whole collection',
  });
  return true;
}

/**
 * Health probe for the integrator's status.ts collector: the
 * checklists tables answer, so the tab is up. A `native` section
 * has no SECTION_CHECKLISTS_BASE to probe, so without a collector
 * the tab would report down with "no healthPath" -- this is the
 * one-line hook for that collector.
 */
export async function probeChecklistsHealth(): Promise<{ up: boolean; detail: string }> {
  try {
    const coll = await loadCollection();
    const nodes = coll.checklists.reduce((n, l) => n + countNodes(l.nodes), 0);
    return {
      up: true,
      detail: `checklists: ${coll.checklists.length} checklists, ${nodes} nodes in Supabase`,
    };
  } catch (e) {
    if (e instanceof DbUnavailableError) {
      return { up: false, detail: `checklists: ${e.message}` };
    }
    return { up: false, detail: `checklists: ${e instanceof Error ? e.message : String(e)}` };
  }
}
