'use client';

import { useEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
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
} from '@/lib/checklists';

/**
 * the checklists: one generalized checklist per project, each a
 * tree of checkable entries with sub-entries. click a checkbox to
 * check it, click a label to edit it, add / delete / reorder nodes
 * at any level, duplicate a whole checklist to reuse it for another
 * project. progress shows per checklist and per entry (x/y done).
 *
 * saving: edits debounce into PUT /api/checklists (the cloud
 * database). whenever the cloud is unreachable, edits go to a local
 * draft in this browser and the status pill says so in words, never
 * pretending a local save is a cloud one. the bundled seed is only
 * the starting point: once the cloud answers, it wins over the seed.
 */

const DRAFT_KEY = 'mchk-checklists-draft-v1';
const SAVE_DEBOUNCE_MS = 900;

type SaveStatus = 'loading' | 'saved' | 'saving' | 'local';

const controlClass =
  'min-h-11 rounded-full border border-[var(--color-line)] bg-[var(--color-panel)] px-3 py-2 text-sm text-[var(--color-ink)]';

const smallBtnClass =
  'rounded-full border border-[var(--color-line)] bg-[var(--color-panel)] px-3 py-1.5 text-xs font-medium text-[var(--color-ink)] hover:bg-[var(--color-panel-hi)]';

function statusPill(status: SaveStatus): { text: string; cls: string } {
  if (status === 'saved') {
    return { text: 'saved to cloud', cls: 'border-[var(--color-success)] text-[var(--color-success)]' };
  }
  if (status === 'saving') {
    return { text: 'saving…', cls: 'border-[var(--color-warning)] text-[var(--color-warning)]' };
  }
  if (status === 'loading') {
    return { text: 'loading…', cls: 'border-[var(--color-line)] text-[var(--color-ink-dim)]' };
  }
  return {
    text: 'saved in this browser only',
    cls: 'border-[var(--color-warning)] text-[var(--color-warning)]',
  };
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
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 px-4"
      role="presentation"
      onClick={onCancel}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-label={title}
        className="w-full max-w-sm rounded-2xl border border-[var(--color-line)] bg-[var(--color-panel)] p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="text-base font-semibold text-[var(--color-ink)]">{title}</h2>
        <p className="mt-2 text-sm leading-relaxed text-[var(--color-ink-dim)]">{detail}</p>
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" ref={cancelRef} className={smallBtnClass} onClick={onCancel}>
            Cancel
          </button>
          <button
            type="button"
            className="rounded-full border border-[var(--color-error)] bg-[var(--color-error)] px-3 py-1.5 text-xs font-medium text-white"
            onClick={onConfirm}
          >
            Delete
          </button>
        </div>
      </div>
    </div>
  );
}

/** a checkbox that draws its tick -- the check state is the
 *  feature here, so it animates instead of snapping. */
function CheckBox({ done, label, onToggle }: { done: boolean; label: string; onToggle: () => void }) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={done}
      aria-label={label}
      onClick={onToggle}
      className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md border transition-colors ${
        done
          ? 'border-[var(--color-accent)] bg-[var(--color-accent)]'
          : 'border-[var(--color-line)] bg-[var(--color-panel)] hover:border-[var(--color-accent)]'
      }`}
    >
      <motion.svg
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="var(--color-panel)"
        strokeWidth="3"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden
      >
        <motion.path
          d="M4.5 12.5l5 5L19.5 7"
          initial={false}
          animate={{ pathLength: done ? 1 : 0, opacity: done ? 1 : 0 }}
          transition={{ duration: 0.25 }}
        />
      </motion.svg>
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
        className={`flex items-start gap-2 rounded-lg px-2 py-2 ${
          node.done ? 'opacity-70' : ''
        } hover:bg-[var(--color-panel)]`}
        style={{ marginLeft: depth === 0 ? 0 : 20 }}
      >
        {hasChildren ? (
          <button
            type="button"
            aria-label={isCollapsed ? `expand ${node.label}` : `collapse ${node.label}`}
            onClick={() => onToggleCollapse(node.id)}
            className="mt-0.5 w-5 shrink-0 text-center text-xs text-[var(--color-ink-dim)] hover:text-[var(--color-ink)]"
          >
            {isCollapsed ? '▸' : '▾'}
          </button>
        ) : (
          <span className="w-5 shrink-0" aria-hidden />
        )}
        <CheckBox
          done={node.done}
          label={`check ${node.label}`}
          onToggle={() => onMutate(toggleNode(list, node.id))}
        />
        <div className="min-w-0 flex-1">
          {isEditing ? (
            <input
              autoFocus
              value={draft}
              aria-label="edit entry"
              className="w-full rounded-md border border-[var(--color-accent)] bg-[var(--color-panel)] px-2 py-1 text-sm"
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
              className={`block w-full text-left text-sm leading-relaxed ${
                node.done ? 'text-[var(--color-ink-dim)] line-through' : 'text-[var(--color-ink)]'
              }`}
            >
              {node.label === '' ? '—' : node.label}
            </button>
          )}
          {progress && (
            <span className="text-xs text-[var(--color-ink-dim)]">
              {progress.done}/{progress.total} done
            </span>
          )}
        </div>
        <span className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            aria-label={`add sub-entry under ${node.label}`}
            title="add sub-entry"
            className="rounded-full px-1.5 py-0.5 text-xs text-[var(--color-ink-dim)] hover:bg-[var(--color-panel-hi)] hover:text-[var(--color-ink)]"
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
            className="rounded px-0.5 text-xs text-[var(--color-ink-dim)] hover:text-[var(--color-ink)]"
            onClick={() => onMutate(moveNode(list, node.id, -1))}
          >
            ↑
          </button>
          <button
            type="button"
            aria-label={`move ${node.label} down`}
            className="rounded px-0.5 text-xs text-[var(--color-ink-dim)] hover:text-[var(--color-ink)]"
            onClick={() => onMutate(moveNode(list, node.id, 1))}
          >
            ↓
          </button>
          <button
            type="button"
            aria-label={`delete ${node.label}`}
            className="rounded px-0.5 text-xs text-[var(--color-ink-dim)] hover:text-[var(--color-error)]"
            onClick={() => onRequestDelete(node)}
          >
            ×
          </button>
        </span>
      </div>
      {hasChildren && !isCollapsed && (
        <ul>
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

export function Checklists({ initial }: { initial: ChecklistCollection }) {
  const [collection, setCollection] = useState<ChecklistCollection>(initial);
  const [activeId, setActiveId] = useState<string>(initial.checklists[0]?.id ?? '');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('loading');
  const [cloudNote, setCloudNote] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null);
  const loadedRef = useRef(false);

  const list: Checklist | undefined =
    collection.checklists.find((l) => l.id === activeId) ?? collection.checklists[0];

  // load: cloud first, then a local draft, then the bundled seed.
  useEffect(() => {
    if (loadedRef.current) return;
    loadedRef.current = true;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/checklists', { cache: 'no-store' });
        if (res.ok) {
          const data: unknown = await res.json();
          const checked = validateCollection((data as { collection?: unknown }).collection);
          if (checked.ok && checked.collection.checklists.length > 0) {
            if (cancelled) return;
            setCollection(checked.collection);
            setActiveId(checked.collection.checklists[0]?.id ?? '');
            setSaveStatus('saved');
            try {
              window.localStorage.removeItem(DRAFT_KEY);
            } catch {
              // storage unavailable -- the cloud copy is the truth anyway.
            }
            return;
          }
        }
        throw new Error('cloud checklists did not answer');
      } catch (e) {
        if (cancelled) return;
        setCloudNote(
          e instanceof Error && e.message.includes('cloud checklists')
            ? 'cloud save is off -- edits stay in this browser for now.'
            : 'cloud checklists did not answer -- edits stay in this browser for now.',
        );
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
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // save: debounce the whole collection to the cloud; on failure keep
  // a local draft instead of dropping the edit.
  useEffect(() => {
    if (!dirty || saveStatus === 'loading') return;
    setSaveStatus('saving');
    const t = window.setTimeout(() => {
      (async () => {
        try {
          const res = await fetch('/api/checklists', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(collection),
          });
          if (!res.ok) throw new Error(`save failed: ${res.status}`);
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
  }, [collection, dirty, saveStatus]);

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

  return (
    <div>
      {/* checklist tabs */}
      <div className="mb-3 flex flex-wrap items-center gap-1.5" role="tablist" aria-label="checklists">
        {collection.checklists.map((l) => {
          const active = list?.id === l.id;
          const p = checklistProgress(l);
          return (
            <span key={l.id} className="flex items-center">
              {renamingId === l.id ? (
                <input
                  autoFocus
                  defaultValue={l.name}
                  aria-label="checklist name"
                  className={`${controlClass} w-40 py-1.5`}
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
                    aria-selected={active}
                    onClick={() => {
                      setActiveId(l.id);
                      setEditingId(null);
                    }}
                    onDoubleClick={() => setRenamingId(l.id)}
                    className={`flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-sm font-medium ${
                      active
                        ? 'border-[var(--color-accent)] text-[var(--color-accent)]'
                        : 'border-[var(--color-line)] text-[var(--color-ink-dim)] hover:text-[var(--color-ink)]'
                    }`}
                  >
                    {l.name}
                    <span className="text-xs opacity-80">
                      {p.done}/{p.total}
                    </span>
                  </button>
                  {active && (
                    <>
                      <button
                        type="button"
                        aria-label={`duplicate checklist ${l.name}`}
                        title="duplicate this checklist"
                        className="ml-0.5 rounded-full px-1.5 text-xs text-[var(--color-ink-dim)] hover:text-[var(--color-ink)]"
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
                        className="rounded-full px-1 text-xs text-[var(--color-ink-dim)]"
                        onClick={() => mutate(moveChecklist(collection, l.id, -1))}
                      >
                        ‹
                      </button>
                      <button
                        type="button"
                        aria-label={`move checklist ${l.name} right`}
                        className="rounded-full px-1 text-xs text-[var(--color-ink-dim)]"
                        onClick={() => mutate(moveChecklist(collection, l.id, 1))}
                      >
                        ›
                      </button>
                      {collection.checklists.length > 1 && (
                        <button
                          type="button"
                          aria-label={`delete checklist ${l.name}`}
                          className="rounded-full px-1.5 text-xs text-[var(--color-ink-dim)] hover:text-[var(--color-error)]"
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
          className={smallBtnClass}
          onClick={() => {
            const next = addChecklist(collection, `Checklist ${collection.checklists.length + 1}`);
            mutate(next, next.checklists[next.checklists.length - 1]!.id);
            setRenamingId(next.checklists[next.checklists.length - 1]!.id);
          }}
        >
          + checklist
        </button>
        <span
          className={`ml-auto inline-block rounded-full border px-2 py-0.5 text-xs font-medium ${pill.cls}`}
        >
          {pill.text}
        </span>
      </div>

      {cloudNote && (
        <p className="mb-3 rounded-xl border border-[var(--color-line)] bg-[var(--color-panel)] px-4 py-3 text-sm leading-relaxed text-[var(--color-ink-dim)]">
          {cloudNote}
        </p>
      )}

      {!list ? (
        <div className="rounded-xl border border-[var(--color-line)] bg-[var(--color-panel)] px-4 py-8 text-center">
          <p className="text-sm text-[var(--color-ink-dim)]">
            no checklists yet — add one above, or duplicate the Android app checklist once it
            loads.
          </p>
        </div>
      ) : (
        <>
          <p className="mono mb-3 text-xs text-[var(--color-ink-dim)] sm:text-sm">
            {progress.done} of {progress.total} done
            {progress.total > 0 && ` · ${Math.round((progress.done / progress.total) * 100)}%`}
          </p>

          <div className="rounded-xl border border-[var(--color-line)] bg-[var(--color-panel)] px-2 py-2">
            {list.nodes.length === 0 ? (
              <p className="px-3 py-6 text-center text-sm text-[var(--color-ink-dim)]">
                no entries yet — add one below.
              </p>
            ) : (
              <ul>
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
            <div className="mt-2 px-2 pb-1">
              <button
                type="button"
                className={smallBtnClass}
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

          <p className="mt-3 text-xs text-[var(--color-ink-dim)]">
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
