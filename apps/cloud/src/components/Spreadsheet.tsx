'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  accountSheetCounts,
  addColumn,
  addRow,
  addSheetToWorkbook,
  deleteColumn,
  deleteRow,
  deleteSheet,
  filterRows,
  moveColumn,
  moveRow,
  moveSheet,
  refreshEnrolledCells,
  renameColumn,
  renameSheet,
  sortRows,
  updateCell,
  validateWorkbook,
  type Sheet,
  type Workbook,
} from '@/lib/sheets';

/**
 * the spreadsheet: a real editable grid, not a read-only table.
 * click a cell to edit it, add/delete rows and columns, rename
 * columns, sort by clicking a header, search across the sheet, and
 * keep several sheets in tabs. basic features only -- no formulas,
 * no sharing, no comments.
 *
 * saving: edits debounce into PUT /api/sheets (the cloud database).
 * whenever the cloud is unreachable, edits go to a local draft in
 * this browser and the status pill says so in words, never pretending
 * a local save is a cloud one. there is no bundled copy: the cloud
 * workbook is the only truth -- once it answers, it wins, and until
 * then the grid starts empty.
 *
 * the accounts sheet (columns email + enrolled) also carries the old
 * Accounts tab's features, in grid form: a counts line (total /
 * enrolled / recovery / deleted / banned / unverified) and
 * provider / status / enrolled filters in the toolbar. enrolled is
 * live from the mail engine (the api overlays it), never a stored
 * value -- a filter for it always reads the current state. a 30s poll
 * re-fetches the cloud copy while the page is open, so a new
 * enrollment shows up without a reload; the poll only ever moves
 * enrolled cells, never an edit.
 */

const DRAFT_KEY = 'mchk-sheets-draft-v1';
const SAVE_DEBOUNCE_MS = 900;
// enrolled re-checks on this cadence while the page stays open --
// the api overlays the live enrollment on every read, so a poll is
// all it takes for a new enrollment to show up without a reload.
const ENROLLED_REFRESH_MS = 30_000;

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

export function Spreadsheet({ initial }: { initial: Workbook }) {
  const [workbook, setWorkbook] = useState<Workbook>(initial);
  const [activeId, setActiveId] = useState<string>(initial.sheets[0]?.id ?? '');
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<{ colId: string; dir: 'asc' | 'desc' } | null>(null);
  // accounts-sheet filters (old Accounts tab, in grid form). 'all'
  // means no filter; they only render when the active sheet has the
  // matching column, and reset on every sheet switch.
  const [providerFilter, setProviderFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [enrolledFilter, setEnrolledFilter] = useState('all');
  const [editing, setEditing] = useState<{ rowId: string; colId: string } | null>(null);
  const [draft, setDraft] = useState('');
  const [renamingCol, setRenamingCol] = useState<string | null>(null);
  const [renamingSheet, setRenamingSheet] = useState<string | null>(null);
  const [colMenu, setColMenu] = useState<string | null>(null);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('loading');
  const [cloudNote, setCloudNote] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const loadedRef = useRef(false);
  // the poll reads these inside its timer, so they live in refs --
  // reading the state values directly would freeze the first render's
  // values into the closure.
  const dirtyRef = useRef(false);
  const saveStatusRef = useRef<SaveStatus>('loading');

  useEffect(() => {
    dirtyRef.current = dirty;
  }, [dirty]);

  useEffect(() => {
    saveStatusRef.current = saveStatus;
  }, [saveStatus]);

  const sheet: Sheet | undefined = workbook.sheets.find((s) => s.id === activeId) ?? workbook.sheets[0];

  // load: cloud first, then a local draft, then empty.
  useEffect(() => {
    if (loadedRef.current) return;
    loadedRef.current = true;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/sheets', { cache: 'no-store' });
        if (res.ok) {
          const data: unknown = await res.json();
          const checked = validateWorkbook((data as { workbook?: unknown }).workbook);
          if (checked.ok && checked.workbook.sheets.length > 0) {
            if (cancelled) return;
            setWorkbook(checked.workbook);
            setActiveId(checked.workbook.sheets[0]!.id);
            setSaveStatus('saved');
            try {
              window.localStorage.removeItem(DRAFT_KEY);
            } catch {
              // storage unavailable -- the cloud copy is the truth anyway.
            }
            return;
          }
        }
        throw new Error('cloud sheets did not answer');
      } catch (e) {
        if (cancelled) return;
        setCloudNote(
          e instanceof Error && e.message.includes('cloud sheets')
            ? 'cloud save is off -- edits stay in this browser for now.'
            : 'cloud sheets did not answer -- edits stay in this browser for now.',
        );
        try {
          const raw = window.localStorage.getItem(DRAFT_KEY);
          if (raw) {
            const checked = validateWorkbook(JSON.parse(raw) as unknown);
            if (checked.ok && checked.workbook.sheets.length > 0) {
              setWorkbook(checked.workbook);
              setActiveId(checked.workbook.sheets[0]!.id);
              setSaveStatus('local');
              return;
            }
          }
        } catch {
          // a corrupt draft is ignored -- the grid starts empty.
        }
        setSaveStatus('local');
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // enrolled auto-refresh: the api overlays the live enrollment on
  // every read, so re-fetching on a timer keeps the column current
  // while the page stays open -- a new enrollment shows up without a
  // reload. only enrolled cells move, and only when nothing is being
  // saved: a poll while the workbook is dirty, a save is in flight,
  // or the first load has not landed yet is skipped outright, so it
  // can never clobber an edit or race the debounced save. the timer
  // pauses while the tab is hidden and fires once immediately when
  // it becomes visible again; a failed poll is silent -- the grid
  // keeps the last-known enrollment and the next tick retries.
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    async function pollOnce(): Promise<void> {
      if (cancelled) return;
      if (document.hidden) return;
      if (dirtyRef.current) return;
      const status = saveStatusRef.current;
      if (status === 'loading' || status === 'saving') return;
      try {
        const res = await fetch('/api/sheets', { cache: 'no-store' });
        if (!res.ok) return;
        const data: unknown = await res.json();
        const checked = validateWorkbook((data as { workbook?: unknown }).workbook);
        if (!checked.ok || cancelled) return;
        setWorkbook((prev) => refreshEnrolledCells(prev, checked.workbook));
      } catch {
        // a failed poll is silent -- the next tick retries.
      }
    }

    function schedule(): void {
      if (cancelled) return;
      timer = setTimeout(async () => {
        await pollOnce();
        schedule();
      }, ENROLLED_REFRESH_MS);
    }

    function onVisible(): void {
      if (!document.hidden) void pollOnce();
    }

    schedule();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // save: debounce the whole workbook to the cloud; on failure keep
  // a local draft instead of dropping the edit.
  useEffect(() => {
    if (!dirty || saveStatus === 'loading') return;
    setSaveStatus('saving');
    const t = window.setTimeout(() => {
      (async () => {
        try {
          const res = await fetch('/api/sheets', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(workbook),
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
            window.localStorage.setItem(DRAFT_KEY, JSON.stringify(workbook));
          } catch {
            // storage full or unavailable -- the in-memory edit stays.
          }
          setSaveStatus('local');
        }
      })();
    }, SAVE_DEBOUNCE_MS);
    return () => window.clearTimeout(t);
  }, [workbook, dirty, saveStatus]);

  function mutate(next: Workbook, nextActiveId?: string) {
    setWorkbook(next);
    if (nextActiveId !== undefined) setActiveId(nextActiveId);
    setDirty(true);
  }

  function commitCell() {
    if (!editing || !sheet) return;
    const next: Workbook = {
      sheets: workbook.sheets.map((s) =>
        s.id === sheet.id ? updateCell(s, editing.rowId, editing.colId, draft) : s,
      ),
    };
    mutate(next);
    setEditing(null);
  }

  const visibleRows = useMemo(() => {
    if (!sheet) return [];
    let rows = filterRows(sheet.rows, sheet.columns, query);
    // accounts-sheet filters: exact match on the column value, only
    // when the sheet actually has the column.
    const colByName = (name: string) =>
      sheet.columns.find((c) => c.name.toLowerCase() === name);
    const providerCol = colByName('provider');
    const statusCol = colByName('status');
    const enrolledCol = colByName('enrolled');
    if (providerCol && providerFilter !== 'all') {
      rows = rows.filter((r) => (r.cells[providerCol.id] ?? '') === providerFilter);
    }
    if (statusCol && statusFilter !== 'all') {
      rows = rows.filter((r) => (r.cells[statusCol.id] ?? '') === statusFilter);
    }
    if (enrolledCol && enrolledFilter !== 'all') {
      rows = rows.filter((r) => (r.cells[enrolledCol.id] ?? '') === enrolledFilter);
    }
    if (!sort) return rows;
    return sortRows(rows, sort.colId, sort.dir);
  }, [sheet, query, sort, providerFilter, statusFilter, enrolledFilter]);

  // the old Accounts tab's header line, from the active sheet itself.
  // null for every other sheet -- they show no counts line.
  const counts = useMemo(() => (sheet ? accountSheetCounts(sheet) : null), [sheet]);

  // which accounts filters the active sheet supports (column by name).
  const filterCols = useMemo(() => {
    if (!sheet) return { provider: false, status: false, enrolled: false };
    const names = new Set(sheet.columns.map((c) => c.name.toLowerCase()));
    return {
      provider: names.has('provider'),
      status: names.has('status'),
      enrolled: names.has('enrolled'),
    };
  }, [sheet]);

  function toggleSort(colId: string) {
    setSort((cur) => {
      if (cur?.colId === colId) {
        return cur.dir === 'asc' ? { colId, dir: 'desc' } : null;
      }
      return { colId, dir: 'asc' };
    });
  }

  const pill = statusPill(saveStatus);

  if (!sheet) {
    return (
      <div>
        {cloudNote && (
          <p className="mb-3 rounded-xl border border-[var(--color-line)] bg-[var(--color-panel)] px-4 py-3 text-sm leading-relaxed text-[var(--color-ink-dim)]">
            {cloudNote}
          </p>
        )}
        <p className="text-sm text-[var(--color-ink-dim)]">
          {saveStatus === 'loading'
            ? 'loading…'
            : 'no sheets yet — the cloud copy did not load, so there is nothing to show.'}
        </p>
      </div>
    );
  }

  return (
    <div>
      {/* sheet tabs */}
      <div className="mb-3 flex flex-wrap items-center gap-1.5" role="tablist" aria-label="sheets">
        {workbook.sheets.map((s) => {
          const active = s.id === sheet.id;
          return (
            <span key={s.id} className="flex items-center">
              {renamingSheet === s.id ? (
                <input
                  autoFocus
                  defaultValue={s.name}
                  aria-label="sheet name"
                  className={`${controlClass} w-32 py-1.5`}
                  onBlur={(e) => {
                    mutate(renameSheet(workbook, s.id, e.target.value));
                    setRenamingSheet(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                    if (e.key === 'Escape') setRenamingSheet(null);
                  }}
                />
              ) : (
                <>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => {
                      setActiveId(s.id);
                      setEditing(null);
                      setSort(null);
                      setProviderFilter('all');
                      setStatusFilter('all');
                      setEnrolledFilter('all');
                    }}
                    onDoubleClick={() => setRenamingSheet(s.id)}
                    className={`flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-sm font-medium ${
                      active
                        ? 'border-[var(--color-accent)] text-[var(--color-accent)]'
                        : 'border-[var(--color-line)] text-[var(--color-ink-dim)] hover:text-[var(--color-ink)]'
                    }`}
                  >
                    {s.name}
                  </button>
                  {workbook.sheets.length > 1 && active && (
                    <button
                      type="button"
                      aria-label={`delete sheet ${s.name}`}
                      className="ml-0.5 rounded-full px-1.5 text-xs text-[var(--color-ink-dim)] hover:text-[var(--color-error)]"
                      onClick={() => {
                        if (s.rows.length > 0 && !window.confirm(`delete sheet "${s.name}" (${s.rows.length} rows)?`)) {
                          return;
                        }
                        const next = deleteSheet(workbook, s.id);
                        const idx = workbook.sheets.findIndex((x) => x.id === s.id);
                        mutate(next, next.sheets[Math.max(0, idx - 1)]?.id);
                      }}
                    >
                      ×
                    </button>
                  )}
                </>
              )}
              {s.id !== sheet.id && workbook.sheets.length > 1 && (
                <button
                  type="button"
                  aria-label={`move sheet ${s.name} left`}
                  className="ml-0.5 rounded-full px-1 text-xs text-[var(--color-ink-dim)]"
                  onClick={() => mutate(moveSheet(workbook, s.id, -1))}
                >
                  ‹
                </button>
              )}
            </span>
          );
        })}
        <button
          type="button"
          aria-label="add sheet"
          className={smallBtnClass}
          onClick={() => {
            const next = addSheetToWorkbook(workbook, `Sheet ${workbook.sheets.length + 1}`);
            mutate(next, next.sheets[next.sheets.length - 1]!.id);
            setRenamingSheet(next.sheets[next.sheets.length - 1]!.id);
          }}
        >
          + sheet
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

      {/* toolbar */}
      <div className="mb-3 flex flex-wrap gap-2">
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          type="search"
          placeholder="search this sheet"
          aria-label="search this sheet"
          className={`${controlClass} min-w-0 flex-1`}
        />
        {filterCols.provider && (
          <select
            value={providerFilter}
            onChange={(e) => setProviderFilter(e.target.value)}
            aria-label="filter by provider"
            className={controlClass}
          >
            <option value="all">all providers</option>
            <option value="gmail">gmail</option>
            <option value="outlook">outlook</option>
            <option value="yahoo">yahoo</option>
            <option value="proton">proton</option>
          </select>
        )}
        {filterCols.status && (
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            aria-label="filter by status"
            className={controlClass}
          >
            <option value="all">all statuses</option>
            <option value="active">active</option>
            <option value="deleted">deleted</option>
            <option value="banned">banned</option>
          </select>
        )}
        {filterCols.enrolled && (
          <select
            value={enrolledFilter}
            onChange={(e) => setEnrolledFilter(e.target.value)}
            aria-label="filter by enrollment"
            className={controlClass}
          >
            <option value="all">enrolled: all</option>
            <option value="yes">enrolled ✓</option>
            <option value="no">not enrolled ✗</option>
            <option value="unknown">unverified ?</option>
          </select>
        )}
        <button
          type="button"
          className={smallBtnClass}
          onClick={() => mutate({ sheets: workbook.sheets.map((s) => (s.id === sheet.id ? addRow(s) : s)) })}
        >
          + row
        </button>
        <button
          type="button"
          className={smallBtnClass}
          onClick={() => {
            const next: Workbook = {
              sheets: workbook.sheets.map((s) => (s.id === sheet.id ? addColumn(s, '') : s)),
            };
            mutate(next);
            const added = next.sheets.find((s) => s.id === sheet.id)!.columns;
            setRenamingCol(added[added.length - 1]!.id);
          }}
        >
          + column
        </button>
        <span className="self-center text-xs text-[var(--color-ink-dim)]">
          {visibleRows.length} of {sheet.rows.length} rows
        </span>
      </div>

      {counts && (
        <p className="mono mb-3 text-xs text-[var(--color-ink-dim)] sm:text-sm">
          total {counts.total} · enrolled {counts.enrolled} · recovery {counts.withRecovery}/
          {counts.total} · deleted {counts.deleted} · banned {counts.banned}
          {counts.unverified > 0 && (
            <> · {counts.unverified} recovery unverified — confirm before trusting it</>
          )}
        </p>
      )}

      {/* grid: horizontal scroll on narrow screens with a sticky
          actions column, like a real sheet -- cards cannot edit cells. */}
      <div className="overflow-x-auto rounded-xl border border-[var(--color-line)]">
        <table className="w-full border-collapse text-sm">
          <thead>
            <tr className="bg-[var(--color-panel)]">
              <th className="sticky left-0 z-10 w-16 bg-[var(--color-panel)] px-2 py-2 text-left text-xs font-medium text-[var(--color-ink-dim)]">
                row
              </th>
              {sheet.columns.map((c) => (
                <th key={c.id} className="min-w-36 border-l border-[var(--color-line)] px-2 py-2 text-left">
                  <span className="flex items-center gap-1">
                    {renamingCol === c.id ? (
                      <input
                        autoFocus
                        defaultValue={c.name}
                        aria-label="column name"
                        className="min-w-0 flex-1 rounded-md border border-[var(--color-line)] bg-[var(--color-panel)] px-2 py-1 text-sm"
                        onBlur={(e) => {
                          mutate({
                            sheets: workbook.sheets.map((s) =>
                              s.id === sheet.id ? renameColumn(s, c.id, e.target.value) : s,
                            ),
                          });
                          setRenamingCol(null);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                          if (e.key === 'Escape') setRenamingCol(null);
                        }}
                      />
                    ) : (
                      <button
                        type="button"
                        onClick={() => toggleSort(c.id)}
                        className="min-w-0 flex-1 truncate text-left text-xs font-medium text-[var(--color-ink-dim)] hover:text-[var(--color-ink)]"
                        aria-label={`sort by ${c.name}`}
                      >
                        {c.name}
                        {sort?.colId === c.id ? (sort.dir === 'asc' ? ' ▲' : ' ▼') : ''}
                      </button>
                    )}
                    <button
                      type="button"
                      aria-label={`column options for ${c.name}`}
                      className="shrink-0 rounded-full px-1.5 text-xs text-[var(--color-ink-dim)] hover:bg-[var(--color-panel-hi)]"
                      onClick={() => setColMenu(colMenu === c.id ? null : c.id)}
                    >
                      ⋯
                    </button>
                  </span>
                  {colMenu === c.id && (
                    <span className="mt-1 flex flex-wrap gap-1">
                      <button
                        type="button"
                        className={smallBtnClass}
                        onClick={() => {
                          setRenamingCol(c.id);
                          setColMenu(null);
                        }}
                      >
                        rename
                      </button>
                      <button
                        type="button"
                        className={smallBtnClass}
                        onClick={() => {
                          mutate({
                            sheets: workbook.sheets.map((s) =>
                              s.id === sheet.id ? moveColumn(s, c.id, -1) : s,
                            ),
                          });
                          setColMenu(null);
                        }}
                      >
                        ←
                      </button>
                      <button
                        type="button"
                        className={smallBtnClass}
                        onClick={() => {
                          mutate({
                            sheets: workbook.sheets.map((s) =>
                              s.id === sheet.id ? moveColumn(s, c.id, 1) : s,
                            ),
                          });
                          setColMenu(null);
                        }}
                      >
                        →
                      </button>
                      <button
                        type="button"
                        className={smallBtnClass}
                        onClick={() => {
                          if (sheet.columns.length <= 1) return;
                          if (
                            sheet.rows.some((r) => (r.cells[c.id] ?? '').trim() !== '') &&
                            !window.confirm(`delete column "${c.name}"?`)
                          ) {
                            return;
                          }
                          mutate({
                            sheets: workbook.sheets.map((s) =>
                              s.id === sheet.id ? deleteColumn(s, c.id) : s,
                            ),
                          });
                          setColMenu(null);
                        }}
                      >
                        delete
                      </button>
                    </span>
                  )}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visibleRows.map((r, ri) => {
              // a banned account reads as a whole red row, whatever the
              // status column is called -- the rule lives here, not in
              // the data, so a status change re-colors the row itself.
              const statusCol = sheet.columns.find(
                (c) => c.id === 'status' || c.name.toLowerCase() === 'status',
              );
              const isBanned =
                !!statusCol && (r.cells[statusCol.id] ?? '').trim().toLowerCase() === 'banned';
              return (
              <tr
                key={r.id}
                className={`border-t border-[var(--color-line)]${isBanned ? ' bg-[var(--color-danger-soft)]' : ''}`}
              >
                <td
                  className={`sticky left-0 z-10 px-2 py-1.5 ${isBanned ? 'bg-[var(--color-danger-soft)]' : 'bg-[var(--color-panel)]'}`}
                >
                  <span className="flex items-center gap-0.5">
                    <span className="w-5 text-center text-xs text-[var(--color-ink-dim)]">{ri + 1}</span>
                    <button
                      type="button"
                      aria-label={`move row ${ri + 1} up`}
                      className="rounded px-0.5 text-xs text-[var(--color-ink-dim)] hover:text-[var(--color-ink)]"
                      onClick={() =>
                        mutate({
                          sheets: workbook.sheets.map((s) =>
                            s.id === sheet.id ? moveRow(s, r.id, -1) : s,
                          ),
                        })
                      }
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      aria-label={`move row ${ri + 1} down`}
                      className="rounded px-0.5 text-xs text-[var(--color-ink-dim)] hover:text-[var(--color-ink)]"
                      onClick={() =>
                        mutate({
                          sheets: workbook.sheets.map((s) =>
                            s.id === sheet.id ? moveRow(s, r.id, 1) : s,
                          ),
                        })
                      }
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      aria-label={`delete row ${ri + 1}`}
                      className="rounded px-0.5 text-xs text-[var(--color-ink-dim)] hover:text-[var(--color-error)]"
                      onClick={() =>
                        mutate({
                          sheets: workbook.sheets.map((s) =>
                            s.id === sheet.id ? deleteRow(s, r.id) : s,
                          ),
                        })
                      }
                    >
                      ×
                    </button>
                  </span>
                </td>
                {sheet.columns.map((c) => {
                  const isEditing = editing?.rowId === r.id && editing?.colId === c.id;
                  const value = r.cells[c.id] ?? '';
                  return (
                    <td
                      key={c.id}
                      className="min-w-36 border-l border-[var(--color-line)] px-2 py-1.5"
                      onClick={() => {
                        if (!isEditing) {
                          setEditing({ rowId: r.id, colId: c.id });
                          setDraft(value);
                        }
                      }}
                    >
                      {isEditing ? (
                        <input
                          autoFocus
                          value={draft}
                          aria-label={`edit ${c.name} row ${ri + 1}`}
                          className="w-full rounded-md border border-[var(--color-accent)] bg-[var(--color-panel)] px-2 py-1 text-sm"
                          onChange={(e) => setDraft(e.target.value)}
                          onBlur={commitCell}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') commitCell();
                            if (e.key === 'Escape') setEditing(null);
                          }}
                        />
                      ) : (
                        <span className="block break-all text-sm">{value === '' ? '—' : value}</span>
                      )}
                    </td>
                  );
                })}
              </tr>
              );
            })}
            {visibleRows.length === 0 && (
              <tr className="border-t border-[var(--color-line)]">
                <td
                  colSpan={sheet.columns.length + 1}
                  className="px-3 py-6 text-center text-sm text-[var(--color-ink-dim)]"
                >
                  {sheet.rows.length === 0 ? 'no rows yet — add one above.' : 'nothing matches the search.'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <p className="mt-3 text-xs text-[var(--color-ink-dim)]">
        click a cell to edit it · click a column name to sort · double-click a sheet tab to rename it.
      </p>
    </div>
  );
}
