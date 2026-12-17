import { beforeEach, describe, expect, it, vi } from 'vitest';

const queryMock = vi.fn();
vi.mock('pg', () => ({
  // Pool is constructed with `new` -- the mock must be a class, not
  // an arrow function (vi.fn with an arrow impl throws "not a
  // constructor" at `new Pool(...)`).
  Pool: class {
    query = queryMock;
  },
}));

process.env.DATABASE_URL = 'postgres://localhost:5432/postgres';

import { loadCollection, saveCollection } from '@/lib/checklists-db';

describe('loadCollection', () => {
  beforeEach(() => {
    queryMock.mockReset();
  });

  it('assembles the tree from flat rows, children under parents in position order', async () => {
    queryMock
      .mockResolvedValueOnce({
        rows: [{ id: 'android-app', name: 'Android app checklist', position: 0 }],
      })
      .mockResolvedValueOnce({
        rows: [
          { id: 'ota', checklist_id: 'android-app', parent_id: null, position: 0, label: 'OTA updates', done: false },
          { id: 'ota-1', checklist_id: 'android-app', parent_id: 'ota', position: 0, label: 'Manifest endpoint', done: true },
          { id: 'ota-2', checklist_id: 'android-app', parent_id: 'ota', position: 1, label: 'SHA-256 download', done: false },
          { id: 'ud', checklist_id: 'android-app', parent_id: null, position: 1, label: 'User data collection', done: false },
        ],
      });
    const coll = await loadCollection();
    expect(coll.checklists).toHaveLength(1);
    const list = coll.checklists[0]!;
    expect(list.name).toBe('Android app checklist');
    expect(list.nodes.map((n) => n.label)).toEqual(['OTA updates', 'User data collection']);
    expect(list.nodes[0]!.children.map((n) => n.label)).toEqual([
      'Manifest endpoint',
      'SHA-256 download',
    ]);
    expect(list.nodes[0]!.children[0]!.done).toBe(true);
  });

  it('lands an orphan node at the top level instead of dropping it', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ id: 'c1', name: 'C', position: 0 }] })
      .mockResolvedValueOnce({
        rows: [
          { id: 'n1', checklist_id: 'c1', parent_id: 'missing', position: 0, label: 'orphan', done: false },
        ],
      });
    const coll = await loadCollection();
    expect(coll.checklists[0]!.nodes.map((n) => n.label)).toEqual(['orphan']);
  });
});

describe('saveCollection', () => {
  beforeEach(() => {
    queryMock.mockReset();
    queryMock.mockResolvedValue({ rows: [] });
  });

  it('full-replaces: deletes missing checklists, upserts, then inserts nodes parents-first', async () => {
    await saveCollection({
      checklists: [
        {
          id: 'c1',
          name: 'Android app checklist',
          nodes: [
            {
              id: 'ota',
              label: 'OTA updates',
              done: false,
              children: [
                { id: 'ota-1', label: 'Manifest', done: true, children: [] },
                { id: 'ota-2', label: 'Download', done: false, children: [] },
              ],
            },
          ],
        },
      ],
    });
    const calls = queryMock.mock.calls.map((c) => String(c[0]).replace(/\s+/g, ' ').trim());
    expect(calls[0]).toContain('DELETE FROM checklists WHERE id NOT IN');
    expect(calls[1]).toContain('INSERT INTO checklists');
    expect(calls[2]).toContain('DELETE FROM checklist_nodes WHERE checklist_id');
    const nodeInserts = calls.slice(3);
    expect(nodeInserts).toHaveLength(3);
    expect(nodeInserts.every((c) => c.includes('INSERT INTO checklist_nodes'))).toBe(true);
    // the parent row lands before its children (parent_id fk).
    const args = queryMock.mock.calls.slice(3).map((c) => c[1] as unknown[]);
    expect(args[0]![0]).toBe('ota');
    expect(args[0]![2]).toBeNull();
    expect(args[1]![0]).toBe('ota-1');
    expect(args[1]![2]).toBe('ota');
    expect(args[1]![5]).toBe(true);
    expect(args[2]![0]).toBe('ota-2');
    expect(args[2]![3]).toBe(1);
  });
});
