/**
 * the checklist model: a collection is a list of checklists; a
 * checklist is a list of nodes; a node is a label + a check state +
 * children that are nodes themselves, so an entry and a sub-entry
 * are the same type and nesting goes as deep as the user wants
 * (validation caps it at 5). no hardcoded lists here -- every label
 * is editable, every node addable / deletable / movable, and a whole
 * checklist duplicates, which is how one generalized checklist gets
 * reused across projects.
 *
 * check state is per node and independent: checking a parent never
 * checks its children, and a parent never auto-checks when its
 * children are all done. progress is what tells the story instead:
 * x/y done counts every node in the subtree, the entry itself
 * included. everything here is pure (input in, new value out, no
 * mutation), so the component stays a thin shell over these helpers
 * and the tests can drive every operation without rendering anything.
 * the api route reuses validateCollection to reject malformed
 * payloads.
 */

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
