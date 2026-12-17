import { useEffect, useRef, useState, type ReactNode } from 'react';
import { fetchChecklists, RequestError, saveChecklists } from '../api';
import { cx } from '../cx';
import Notice from './Notice';
import {
  addChecklist,
  checklistProgress,
  countNodes,
  createNode,
  deleteChecklist,
  deleteNode,
  duplicateChecklist,
  insertNode,
  moveChecklist,
  moveNode,
  nodeProgress,
  renameChecklist,
  renameNode,
  toggleNode,
  validateCollection,
  type Checklist,
  type ChecklistCollection,
  type ChecklistNode,
} from '../checklists';
import { CHECKLISTS_SEED } from '../data/checklists-seed';

/**
 * The checklists: one generalized checklist per project, each a
 * tree of checkable entries with sub-entries. Click a checkbox to
 * check it, click a label to edit it, add / delete / reorder nodes
 * at any level, duplicate a whole checklist to reuse it for another
 * project. Progress shows per checklist and per entry (x/y done).
 *
 * Port of Wopr's Checklists.tsx (696 lines). Two adaptations: the
 * shell has no animation lib (the checkbox tick draws instead of
 * animating, decision D5) and no Tailwind, so the list uses the
 * shell's own theme vars via the ck-* classes in styles.css.
 *
 * Saving: edits debounce into PUT /api/checklists (the cloud
 * database). Whenever the cloud is unreachable, edits go to a
 * local draft in this browser and the status pill says so in
 * words, never pretending a local save is a cloud one.
 *
 * The bundled seed is only the starting point -- and it is STALE
 * (his Dec 4 edits live in the DB only). Once the cloud answers,
 * it wins over the seed, and the seed is never PUT back: the save
 * never fires until the cloud has answered once (cloudReady), so
 * edits made on the stale seed while the cloud is down stay in
 * the browser draft until the user reloads the live copy. The
 * retry button says so before it drops those edits.
 */

const DRAFT_KEY = 'monitor-checklists-draft-v1';
const SAVE_DEBOUNCE_MS = 900;

type SaveStatus = 'loading' | 'saved' | 'saving' | 'local';

function statusPill(status: SaveStatus): { text: string; tone: string } {
  if (status === 'saved') return { text: 'saved to cloud', tone: 'is-good' };
  if (status === 'saving') return { text: 'saving…', tone: 'is-warn' };
  if (status === 'loading') return { text: 'loading…', tone: '' };
  return { text: 'saved in this browser only', tone: 'is-warn' };
}

type PendingDelete =
  | { kind: 'node'; listId: string; nodeId: string; label: string; subCount: number }
  | { kind: 'checklist'; id: string; name: string; itemCount: number };

/** every delete asks first, in the page, not a native popup: a
 *  native confirm is one careless Enter away from a deleted
 *  checklist, and a leaf entry used to delete with no confirm at
 *  all (that is how a sub-entry vanished by one stray click).
 *  Cancel is focused, Escape cancels, only an explicit click on
 *  Delete deletes. */
function DeleteConfirmDialog({
  pending,
  onCancel,
  onConfirm,
}: {
  pending: PendingDelete;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    cancelRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onCancel]);
  const title = pending.kind === 'node' ? 'Delete this entry?' : 'Delete this checklist?';
  const detail =
    pending.kind === 'node'
      ? pending.subCount > 0
        ? `"${pending.label}" and its ${pending.subCount} sub-entries will be gone.`
        : `"${pending.label}" will be gone.`
      : `"${pending.name}" and its ${pending.itemCount} items will be gone.`;
  return (
    <div className="ck-dialog-backdrop" role="presentation" onClick={onCancel}>
      <div
        role="alertdialog"
        aria-modal="true"
        aria-label={title}
        className="ck-dialog"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="ck-dialog-title">{title}</h2>
        <p className="ck-dialog-body">{detail}</p>
        <div className="ck-dialog-actions">
          <button type="button" ref={cancelRef} className="ck-btn-sm" onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className="ck-btn-sm is-danger-solid" onClick={onConfirm}>
            Delete
          </button>
        </div>
      </div>
    </div>
  );
}

/** a checkbox that draws its tick -- the check state is the
 *  feature here, so the tick is the affordance, not an animation. */
function CheckBox({ done, label, onToggle }: { done: boolean; label: string; onToggle: () => void }) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={done}
      aria-label={label}
      onClick={onToggle}
      className={cx('ck-check', done && 'is-done')}
    >
      {done ? '✓' : ''}
    </button>
  );
}

interface NodeRowProps {
  node: ChecklistNode;
  list: Checklist;
  depth: number;
  editingId: string | null;
  draft: string;
  collapsed: ReadonlySet<string>;
  onMutate: (next: Checklist) => void;
  onRequestDelete: (node: ChecklistNode) => void;
  onEdit: (nodeId: string, label: string) => void;
  onEditDraft: (value: string) => void;
  onCommitEdit: () => void;
  onCancelEdit: () => void;
  onToggleCollapse: (nodeId: string) => void;
}

function NodeRow({
  node,
  list,
  depth,
  editingId,
  draft,
  collapsed,
  onMutate,
  onRequestDelete,
  onEdit,
  onEditDraft,
  onCommitEdit,
  onCancelEdit,
  onToggleCollapse,
}: NodeRowProps) {
  const hasChildren = node.children.length > 0;
  const isCollapsed = collapsed.has(node.id);
  const progress = hasChildren ? nodeProgress(node) : null;
  const isEditing = editingId === node.id;
  return (
    <li>
      <div
        className={cx('ck-row', node.done && 'is-done')}
        style={{ marginLeft: depth === 0 ? 0 : 20 }}
      >
        {hasChildren ? (
          <button
            type="button"
            aria-label={isCollapsed ? `expand ${node.label}` : `collapse ${node.label}`}
            onClick={() => onToggleCollapse(node.id)}
            className="ck-collapse"
          >
            {isCollapsed ? '▸' : '▾'}
          </button>
        ) : (
          <span className="ck-collapse-spacer" aria-hidden />
        )}
        <CheckBox
          done={node.done}
          label={`check ${node.label}`}
          onToggle={() => onMutate(toggleNode(list, node.id))}
        />
        <div className="ck-label-wrap">
          {isEditing ? (
            <input
              autoFocus
              value={draft}
              aria-label="edit entry"
              className="ck-input"
              onChange={(e) => onEditDraft(e.target.value)}
              onBlur={onCommitEdit}
              onKeyDown={(e) => {
                if (e.key === 'Enter') onCommitEdit();
                if (e.key === 'Escape') onCancelEdit();
              }}
            />
          ) : (
            <button
              type="button"
              onClick={() => onEdit(node.id, node.label)}
              className={cx('ck-label', node.done && 'is-done')}
            >
              {node.label === '' ? '—' : node.label}
            </button>
          )}
          {progress && (
            <span className="dim ck-progress-sub">
              {progress.done}/{progress.total} done
            </span>
          )}
        </div>
        <span className="ck-row-actions">
          <button
            type="button"
            aria-label={`add sub-entry under ${node.label}`}
            title="add sub-entry"
            className="ck-mini-btn"
            onClick={() => {
              const child = createNode('New item');
              if (isCollapsed) onToggleCollapse(node.id);
              onMutate(insertNode(list, node.id, child));
              onEdit(child.id, child.label);
            }}
          >
            +
          </button>
          <button
            type="button"
            aria-label={`move ${node.label} up`}
            className="ck-mini-btn"
            onClick={() => onMutate(moveNode(list, node.id, -1))}
          >
            ↑
          </button>
          <button
            type="button"
            aria-label={`move ${node.label} down`}
            className="ck-mini-btn"
            onClick={() => onMutate(moveNode(list, node.id, 1))}
          >
            ↓
          </button>
          <button
            type="button"
            aria-label={`delete ${node.label}`}
            className="ck-mini-btn is-danger"
            onClick={() => onRequestDelete(node)}
          >
            ×
          </button>
        </span>
      </div>
      {hasChildren && !isCollapsed && (
        <ul className="ck-children">
          {node.children.map((child) => (
            <NodeRow
              key={child.id}
              node={child}
              list={list}
              depth={depth + 1}
              editingId={editingId}
              draft={draft}
              collapsed={collapsed}
              onMutate={onMutate}
              onRequestDelete={onRequestDelete}
              onEdit={onEdit}
              onEditDraft={onEditDraft}
              onCommitEdit={onCommitEdit}
              onCancelEdit={onCancelEdit}
              onToggleCollapse={onToggleCollapse}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

export default function ChecklistsSection({ active }: { active: boolean }): ReactNode {
  const [collection, setCollection] = useState<ChecklistCollection>(CHECKLISTS_SEED);
  const [activeId, setActiveId] = useState<string>(CHECKLISTS_SEED.checklists[0]?.id ?? '');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('loading');
  const [cloudNote, setCloudNote] = useState<string | null>(null);
  const [cloudReady, setCloudReady] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [loadError, setLoadError] = useState<{ message: string; hint: string } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null);
  const loadedRef = useRef(false);

  const list: Checklist | undefined =
    collection.checklists.find((l) => l.id === activeId) ?? collection.checklists[0];

  // load: cloud first, then a local draft, then the bundled seed.
  useEffect(() => {
    if (loadedRef.current) return;
    loadedRef.current = true;
    void loadFromCloud();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function loadFromCloud(): Promise<void> {
    try {
      const payload = await fetchChecklists();
      const checked = validateCollection(payload.collection);
      if (!checked.ok || checked.collection.checklists.length === 0) {
        throw new RequestError('cloud checklists did not answer', 'the api answered but the collection was empty or invalid.');
      }
      setCollection(checked.collection);
      setActiveId(checked.collection.checklists[0]?.id ?? '');
      setSaveStatus('saved');
      setCloudReady(true);
      setCloudNote(null);
      setLoadError(null);
      setDirty(false);
      try {
        window.localStorage.removeItem(DRAFT_KEY);
      } catch {
        // storage unavailable -- the cloud copy is the truth anyway.
      }
    } catch (err) {
      const e = err as RequestError;
      setCloudNote(
        'cloud checklists did not answer -- showing the bundled copy (stale: his Dec 4 edits live in the cloud only). edits stay in this browser for now.',
      );
      setLoadError({ message: e.message, hint: e.hint });
      try {
        const raw = window.localStorage.getItem(DRAFT_KEY);
        if (raw) {
          const checked = validateCollection(JSON.parse(raw) as unknown);
          if (checked.ok && checked.collection.checklists.length > 0) {
            setCollection(checked.collection);
            setActiveId(checked.collection.checklists[0]?.id ?? '');
            setSaveStatus('local');
            return;
          }
        }
      } catch {
        // a corrupt draft is ignored -- the seed is the fallback.
      }
      setSaveStatus('local');
    }
  }

  // save: debounce the whole collection to the cloud; on failure keep
  // a local draft instead of dropping the edit. never fires before
  // the cloud has answered once -- a PUT of the stale bundled seed
  // would clobber the live Dec 4 edits.
  useEffect(() => {
    if (!dirty || saveStatus === 'loading') return;
    if (!cloudReady) {
      try {
        window.localStorage.setItem(DRAFT_KEY, JSON.stringify(collection));
      } catch {
        // storage full or unavailable -- the in-memory edit stays.
      }
      setSaveStatus('local');
      return;
    }
    setSaveStatus('saving');
    const t = window.setTimeout(() => {
      (async () => {
        try {
          await saveChecklists(collection);
          setDirty(false);
          setSaveStatus('saved');
          try {
            window.localStorage.removeItem(DRAFT_KEY);
          } catch {
            // ignore -- the cloud copy landed.
          }
        } catch {
          try {
            window.localStorage.setItem(DRAFT_KEY, JSON.stringify(collection));
          } catch {
            // storage full or unavailable -- the in-memory edit stays.
          }
          setSaveStatus('local');
        }
      })();
    }, SAVE_DEBOUNCE_MS);
    return () => window.clearTimeout(t);
  }, [collection, dirty, saveStatus, cloudReady]);

  function mutate(next: ChecklistCollection, nextActiveId?: string) {
    setCollection(next);
    if (nextActiveId !== undefined) setActiveId(nextActiveId);
    setDirty(true);
  }

  function mutateList(next: Checklist) {
    mutate({
      checklists: collection.checklists.map((l) => (l.id === next.id ? next : l)),
    });
  }

  function commitEdit() {
    if (!editingId || !list) return;
    // an empty label deletes nothing -- it falls back to the old one.
    if (draft.trim() !== '') {
      mutateList(renameNode(list, editingId, draft));
    }
    setEditingId(null);
  }

  // the delete itself only runs from the dialog's Delete button.
  function confirmDelete() {
    if (!pendingDelete) return;
    if (pendingDelete.kind === 'node') {
      const target = collection.checklists.find((l) => l.id === pendingDelete.listId);
      if (target) mutateList(deleteNode(target, pendingDelete.nodeId));
    } else {
      const idx = collection.checklists.findIndex((x) => x.id === pendingDelete.id);
      const next = deleteChecklist(collection, pendingDelete.id);
      mutate(
        next,
        next.checklists[Math.max(0, idx - 1)]?.id ?? next.checklists[0]?.id,
      );
    }
    setPendingDelete(null);
  }

  const pill = statusPill(saveStatus);
  const progress = list ? checklistProgress(list) : { done: 0, total: 0 };

  // the seed is the initial state, so the tab never renders blank
  // while the cloud is being asked -- but it is only ever a
  // fallback; `active` only gates nothing here because the list
  // does not poll.
  void active;

  return (
    <div className="ck-wrap">
      {/* checklist tabs */}
      <div className="ck-tabs" role="tablist" aria-label="checklists">
        {collection.checklists.map((l) => {
          const isActive = list?.id === l.id;
          const p = checklistProgress(l);
          return (
            <span key={l.id} className="ck-tab-group">
              {renamingId === l.id ? (
                <input
                  autoFocus
                  defaultValue={l.name}
                  aria-label="checklist name"
                  className="ck-input ck-tab-input"
                  onBlur={(e) => {
                    mutate(renameChecklist(collection, l.id, e.target.value));
                    setRenamingId(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                    if (e.key === 'Escape') setRenamingId(null);
                  }}
                />
              ) : (
                <>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    onClick={() => {
                      setActiveId(l.id);
                      setEditingId(null);
                    }}
                    onDoubleClick={() => setRenamingId(l.id)}
                    className={cx('ck-tab', isActive && 'is-active')}
                    title="double-click to rename"
                  >
                    {l.name}
                    <span className="ck-tab-count">
                      {p.done}/{p.total}
                    </span>
                  </button>
                  {isActive && (
                    <>
                      <button
                        type="button"
                        aria-label={`duplicate checklist ${l.name}`}
                        title="duplicate this checklist"
                        className="ck-mini-btn"
                        onClick={() => {
                          const next = duplicateChecklist(collection, l.id);
                          const copy = next.checklists[
                            next.checklists.findIndex((x) => x.id === l.id) + 1
                          ]!;
                          mutate(next, copy.id);
                          setRenamingId(copy.id);
                        }}
                      >
                        ⧉
                      </button>
                      <button
                        type="button"
                        aria-label={`move checklist ${l.name} left`}
                        className="ck-mini-btn"
                        onClick={() => mutate(moveChecklist(collection, l.id, -1))}
                      >
                        ‹
                      </button>
                      <button
                        type="button"
                        aria-label={`move checklist ${l.name} right`}
                        className="ck-mini-btn"
                        onClick={() => mutate(moveChecklist(collection, l.id, 1))}
                      >
                        ›
                      </button>
                      {collection.checklists.length > 1 && (
                        <button
                          type="button"
                          aria-label={`delete checklist ${l.name}`}
                          className="ck-mini-btn is-danger"
                          onClick={() =>
                            setPendingDelete({
                              kind: 'checklist',
                              id: l.id,
                              name: l.name,
                              itemCount: countNodes(l.nodes),
                            })
                          }
                        >
                          ×
                        </button>
                      )}
                    </>
                  )}
                </>
              )}
            </span>
          );
        })}
        <button
          type="button"
          aria-label="add checklist"
          className="ck-btn-sm"
          onClick={() => {
            const next = addChecklist(collection, `Checklist ${collection.checklists.length + 1}`);
            mutate(next, next.checklists[next.checklists.length - 1]!.id);
            setRenamingId(next.checklists[next.checklists.length - 1]!.id);
          }}
        >
          + checklist
        </button>
        <span className={cx('ck-pill', pill.tone)}>{pill.text}</span>
      </div>

      {cloudNote && (
        <p className="ck-note" role="status">
          {cloudNote}{' '}
          {!cloudReady && (
            <button
              type="button"
              className="ck-link-btn"
              onClick={() => {
                if (dirty && !window.confirm('the cloud answered. reload the live copy? edits you made while it was down will be dropped.')) {
                  return;
                }
                void loadFromCloud();
              }}
            >
              retry loading from cloud
            </button>
          )}
        </p>
      )}
      {loadError && !cloudReady && (
        <Notice kind="bad" title={loadError.message} body={loadError.hint} />
      )}

      {!list ? (
        <div className="ck-empty">
          <p className="dim">
            no checklists yet — add one above, or duplicate the Android app checklist once it
            loads.
          </p>
        </div>
      ) : (
        <>
          <p className="ck-progress">
            {progress.done} of {progress.total} done
            {progress.total > 0 && ` · ${Math.round((progress.done / progress.total) * 100)}%`}
          </p>

          <div className="ck-list-box">
            {list.nodes.length === 0 ? (
              <p className="ck-empty">no entries yet — add one below.</p>
            ) : (
              <ul className="ck-list">
                {list.nodes.map((node) => (
                  <NodeRow
                    key={node.id}
                    node={node}
                    list={list}
                    depth={0}
                    editingId={editingId}
                    draft={draft}
                    collapsed={collapsed}
                    onMutate={mutateList}
                    onRequestDelete={(node) =>
                      setPendingDelete({
                        kind: 'node',
                        listId: list.id,
                        nodeId: node.id,
                        label: node.label,
                        subCount: countNodes(node.children),
                      })
                    }
                    onEdit={(nodeId, label) => {
                      setEditingId(nodeId);
                      setDraft(label);
                    }}
                    onEditDraft={setDraft}
                    onCommitEdit={commitEdit}
                    onCancelEdit={() => setEditingId(null)}
                    onToggleCollapse={(nodeId) => {
                      setCollapsed((cur) => {
                        const next = new Set(cur);
                        if (next.has(nodeId)) next.delete(nodeId);
                        else next.add(nodeId);
                        return next;
                      });
                    }}
                  />
                ))}
              </ul>
            )}
            <div className="ck-add-row">
              <button
                type="button"
                className="ck-btn-sm"
                onClick={() => {
                  const node = createNode('New entry');
                  mutateList(insertNode(list, null, node));
                  setEditingId(node.id);
                  setDraft(node.label);
                }}
              >
                + entry
              </button>
            </div>
          </div>

          <p className="dim ck-hint">
            click a checkbox to check it · click a label to edit it · double-click a checklist
            tab to rename it · ⧉ duplicates a checklist for another project · × always asks
            before deleting.
          </p>
        </>
      )}
      {pendingDelete && (
        <DeleteConfirmDialog
          pending={pendingDelete}
          onCancel={() => setPendingDelete(null)}
          onConfirm={confirmDelete}
        />
      )}
    </div>
  );
}
