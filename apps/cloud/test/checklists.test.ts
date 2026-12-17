import { describe, expect, it } from 'vitest';
import {
  addChecklist,
  addNode,
  checklistProgress,
  countNodes,
  createChecklist,
  deleteChecklist,
  deleteNode,
  duplicateChecklist,
  flattenNodes,
  moveChecklist,
  moveNode,
  nodeProgress,
  renameChecklist,
  renameNode,
  toggleNode,
  validateCollection,
  type Checklist,
  type ChecklistCollection,
} from '@/lib/checklists';
import seedData from '@/data/checklists-seed.json';

function treeList(): Checklist {
  let l = createChecklist('Test');
  l = addNode(l, null, 'OTA updates');
  const ota = l.nodes[0]!.id;
  l = addNode(l, ota, 'Manifest endpoint');
  l = addNode(l, ota, 'SHA-256 download');
  l = addNode(l, null, 'User data collection');
  return l;
}

describe('node ops', () => {
  it('adds top-level entries and sub-entries', () => {
    const l = treeList();
    expect(l.nodes).toHaveLength(2);
    expect(l.nodes[0]!.children).toHaveLength(2);
    expect(countNodes(l.nodes)).toBe(4);
  });

  it('toggles one node and leaves the rest alone', () => {
    const l = treeList();
    const sub = l.nodes[0]!.children[0]!;
    const toggled = toggleNode(l, sub.id);
    expect(toggled.nodes[0]!.children[0]!.done).toBe(true);
    expect(toggled.nodes[0]!.done).toBe(false);
    expect(toggled.nodes[1]!.done).toBe(false);
    expect(toggleNode(toggled, sub.id).nodes[0]!.children[0]!.done).toBe(false);
  });

  it('renames a node and refuses to find an unknown id', () => {
    const l = treeList();
    const sub = l.nodes[0]!.children[0]!;
    expect(renameNode(l, sub.id, 'Manifest').nodes[0]!.children[0]!.label).toBe('Manifest');
    expect(renameNode(l, 'nope', 'x')).toBe(l);
  });

  it('deletes a node and its whole subtree', () => {
    const l = treeList();
    const ota = l.nodes[0]!.id;
    const next = deleteNode(l, ota);
    expect(next.nodes).toHaveLength(1);
    expect(countNodes(next.nodes)).toBe(1);
    expect(deleteNode(l, 'nope')).toBe(l);
  });

  it('moves a node up and down among its own siblings only', () => {
    const l = treeList();
    const first = l.nodes[0]!.children[0]!;
    const second = l.nodes[0]!.children[1]!;
    const moved = moveNode(l, second.id, -1);
    expect(moved.nodes[0]!.children[0]!.id).toBe(second.id);
    expect(moveNode(l, first.id, -1)).toBe(l);
    expect(moveNode(l, second.id, 1)).toBe(l);
    // a top-level entry moves among top-level entries, not into a subtree.
    const top = moveNode(l, l.nodes[1]!.id, -1);
    expect(top.nodes[0]!.label).toBe('User data collection');
    expect(top.nodes[0]!.children).toHaveLength(0);
  });

  it('counts progress over a subtree, entry itself included', () => {
    const l = treeList();
    const ota = l.nodes[0]!;
    expect(nodeProgress(ota)).toEqual({ done: 0, total: 3 });
    const one = toggleNode(l, ota.children[0]!.id);
    expect(nodeProgress(one.nodes[0]!)).toEqual({ done: 1, total: 3 });
    const both = toggleNode(one, ota.id);
    expect(nodeProgress(both.nodes[0]!)).toEqual({ done: 2, total: 3 });
    expect(checklistProgress(both)).toEqual({ done: 2, total: 4 });
  });

  it('flattens depth-first, parent before children', () => {
    const l = treeList();
    expect(flattenNodes(l.nodes).map((n) => n.label)).toEqual([
      'OTA updates',
      'Manifest endpoint',
      'SHA-256 download',
      'User data collection',
    ]);
  });
});

describe('collection ops', () => {
  const coll: ChecklistCollection = {
    checklists: [createChecklist('One'), createChecklist('Two')],
  };

  it('adds, renames, moves and deletes checklists', () => {
    const added = addChecklist(coll, 'Three');
    expect(added.checklists).toHaveLength(3);
    const renamed = renameChecklist(added, added.checklists[2]!.id, 'Tre');
    expect(renamed.checklists[2]!.name).toBe('Tre');
    const moved = moveChecklist(renamed, renamed.checklists[2]!.id, -1);
    expect(moved.checklists[1]!.name).toBe('Tre');
    const deleted = deleteChecklist(moved, moved.checklists[1]!.id);
    expect(deleted.checklists).toHaveLength(2);
    expect(renameChecklist(coll, coll.checklists[0]!.id, '  ')).toBe(coll);
  });

  it('refuses to delete the last checklist', () => {
    const one: ChecklistCollection = { checklists: [createChecklist('Only')] };
    expect(deleteChecklist(one, one.checklists[0]!.id)).toBe(one);
  });

  it('duplicates a checklist with fresh ids, right after the original', () => {
    const withNodes: ChecklistCollection = { checklists: [treeList()] };
    const next = duplicateChecklist(withNodes, withNodes.checklists[0]!.id);
    expect(next.checklists).toHaveLength(2);
    expect(next.checklists[1]!.name).toBe('Test copy');
    expect(next.checklists[1]!.nodes[0]!.label).toBe('OTA updates');
    expect(next.checklists[1]!.nodes[0]!.id).not.toBe(withNodes.checklists[0]!.nodes[0]!.id);
    expect(next.checklists[1]!.nodes[0]!.children[0]!.id).not.toBe(
      withNodes.checklists[0]!.nodes[0]!.children[0]!.id,
    );
    expect(next.checklists[1]!.nodes[0]!.children[0]!.label).toBe(
      withNodes.checklists[0]!.nodes[0]!.children[0]!.label,
    );
    expect(duplicateChecklist(withNodes, 'nope')).toBe(withNodes);
  });
});

describe('validateCollection', () => {
  it('accepts the bundled seed', () => {
    const checked = validateCollection(seedData as unknown);
    expect(checked.ok).toBe(true);
    if (checked.ok) {
      expect(checked.collection.checklists).toHaveLength(1);
      const list = checked.collection.checklists[0]!;
      expect(list.name).toBe('Android app checklist');
      expect(list.nodes.map((n) => n.label)).toEqual(['OTA updates', 'User data collection']);
      expect(list.nodes[0]!.children).toHaveLength(9);
      expect(list.nodes[1]!.children).toHaveLength(11);
      expect(list.nodes[0]!.children[0]!.label).toContain('GET /api/app-release');
      expect(list.nodes[0]!.children[2]!.label).toContain('USER_ACTION_NOT_REQUIRED');
      expect(list.nodes[1]!.children[4]!.label).toContain('never silently drop data');
      expect(checklistProgress(list)).toEqual({ done: 0, total: 22 });
    }
  });

  it('rejects bad shapes', () => {
    expect(validateCollection(null).ok).toBe(false);
    expect(validateCollection({ checklists: [] }).ok).toBe(true);
    expect(
      validateCollection({ checklists: [{ id: 'x', name: 'X', nodes: 'nope' }] }).ok,
    ).toBe(false);
    expect(
      validateCollection({
        checklists: [
          { id: 'x', name: 'X', nodes: [{ id: 'n', label: 'a', done: false, children: [] }] },
          { id: 'x', name: 'Y', nodes: [] },
        ],
      }).ok,
    ).toBe(false);
    expect(
      validateCollection({
        checklists: [
          {
            id: 'x',
            name: 'X',
            nodes: [{ id: 'n', label: 'a', done: false, children: [{ id: 'n', label: 'b', done: false, children: [] }] }],
          },
        ],
      }).ok,
    ).toBe(false);
  });

  it('rejects nesting deeper than 5 levels', () => {
    const deep = (d: number): unknown =>
      d === 0
        ? { id: `n${d}`, label: 'leaf', done: false, children: [] }
        : { id: `n${d}`, label: `l${d}`, done: false, children: [deep(d - 1)] };
    expect(
      validateCollection({ checklists: [{ id: 'x', name: 'X', nodes: [deep(5)] }] }).ok,
    ).toBe(false);
    expect(
      validateCollection({ checklists: [{ id: 'x', name: 'X', nodes: [deep(3)] }] }).ok,
    ).toBe(true);
  });

  it('coerces done to boolean', () => {
    const checked = validateCollection({
      checklists: [
        {
          id: 'x',
          name: 'X',
          nodes: [{ id: 'n', label: 'a', done: 'yes', children: [] }],
        },
      ],
    });
    expect(checked.ok).toBe(true);
    if (checked.ok) {
      expect(checked.collection.checklists[0]!.nodes[0]!.done).toBe(false);
    }
  });
});
