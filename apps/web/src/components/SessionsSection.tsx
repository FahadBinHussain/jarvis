import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  deleteSession,
  fetchSessions,
  resumeSession,
  startSession,
  RequestError,
  type SessionRow,
  type SessionsPayload,
} from '../api';
import { cx } from '../cx';
import Notice from './Notice';
import { RefreshIcon } from './icons';

/**
 * free-pi sessions: every coding-agent session log on this machine, newest
 * first, with resume/delete and a manual order you set by dragging.
 *
 * Why this lives in the monitor: free-pi ships no session list at all --
 * `--session <id>` is the only way back into one and the id is a uuid nobody
 * remembers. A session IS a jsonl file under ~/.free-pi/agent/sessions, so
 * listing them is a directory read.
 *
 * Layout is one dense row per session, not a card: this is a picker, and a
 * picker that needs 90px per entry is a picker you scroll instead of reading.
 */

const REFRESH_MS = 15_000;
/** custom row order, as a list of session ids. kept in localStorage so it
 *  survives a reload -- the api knows nothing about it, and a session that is
 *  not in the list keeps its date position after the pinned ones. */
const ORDER_KEY = 'monitor:sessions:order';

type State =
  | { phase: 'loading' }
  | { phase: 'error'; message: string; hint: string }
  | { phase: 'ready'; data: SessionsPayload };

function ago(iso: string): string {
  const ms = Date.now() - Date.parse(iso);
  if (Number.isNaN(ms)) return '--';
  const min = Math.round(ms / 60_000);
  if (min < 1) return 'now';
  if (min < 60) return `${min}m`;
  const hours = Math.round(min / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

function when(iso: string): string {
  return new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function size(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))}kb`;
  return `${(bytes / 1024 / 1024).toFixed(1)}mb`;
}

/** the cwd is long and its tail identifies it, so elide from the left. */
function folder(cwd: string): string {
  if (!cwd) return '(no cwd)';
  if (cwd.length <= 40) return cwd;
  return `…${cwd.slice(-39)}`;
}

function readOrder(): string[] {
  try {
    const raw = window.localStorage.getItem(ORDER_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function writeOrder(ids: string[]): void {
  try {
    window.localStorage.setItem(ORDER_KEY, JSON.stringify(ids));
  } catch {
    // a denied localStorage only costs the order, never the list itself
  }
}

/** pinned ids first (in saved order), then everything else in date order. */
function applyOrder(rows: SessionRow[], order: string[]): SessionRow[] {
  if (order.length === 0) return rows;
  const byId = new Map(rows.map((r) => [r.id, r]));
  const out: SessionRow[] = [];
  const seen = new Set<string>();
  for (const id of order) {
    const row = byId.get(id);
    if (row && !seen.has(id)) {
      out.push(row);
      seen.add(id);
    }
  }
  for (const row of rows) if (!seen.has(row.id)) out.push(row);
  return out;
}

export default function SessionsSection({ active }: { active: boolean }): ReactNode {
  const [state, setState] = useState<State>({ phase: 'loading' });
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState('');
  const [filterHarness, setFilterHarness] = useState<'all' | 'free-pi' | 'pi'>('all');
  const [launching, setLaunching] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  // the folder the new session starts in. empty means "home folder", which the
  // api fills in -- sent explicitly so the button never depends on the server
  // guessing.
  const [newCwd, setNewCwd] = useState('');
  const [note, setNote] = useState<{ text: string; bad: boolean } | null>(null);
  const [order, setOrder] = useState<string[]>(() => readOrder());
  // the drag source lives in a REF, not state: react batches the setState from
  // dragstart, so a drop in the same tick would close over a stale null and
  // the whole gesture would silently do nothing. dragOverIndex stays state
  // because it only drives the drop-line styling.
  const dragFromRef = useRef<number | null>(null);
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  const [dragOver, setDragOver] = useState<number | null>(null);

  const load = useCallback(async (): Promise<void> => {
    setBusy(true);
    try {
      setState({ phase: 'ready', data: await fetchSessions() });
    } catch (err) {
      const e = err as RequestError;
      // keep the last good list: a failed scan must not read as "no sessions"
      setState((prev) => (prev.phase === 'ready' ? prev : { phase: 'error', message: e.message, hint: e.hint }));
      setNote({ text: `re-scan failed: ${e.message}`, bad: true });
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void load();
    const timer = window.setInterval(() => void load(), REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [active, load]);

  const onResume = useCallback(async (row: SessionRow): Promise<void> => {
    setLaunching(row.id);
    setNote(null);
    try {
      const result = await resumeSession(row.id);
      setNote({ text: result.detail, bad: false });
    } catch (err) {
      const e = err as RequestError;
      setNote({ text: `${e.message} — ${e.hint}`, bad: true });
    } finally {
      setLaunching(null);
    }
  }, []);

  const onDelete = useCallback(
    async (row: SessionRow): Promise<void> => {
      const label = row.name ?? row.title ?? row.id.slice(0, 8);
      const ok = window.confirm(
        `Move this session to the recycle bin?\n\n${label}\n${row.cwd || '(no cwd)'}\n\n` +
          'It is recoverable from the recycle bin, but the agent will not see it again.',
      );
      if (!ok) return;
      setDeleting(row.id);
      setNote(null);
      try {
        await deleteSession(row.id);
        setNote({ text: `deleted ${label} (recycle bin)`, bad: false });
        await load();
      } catch (err) {
        const e = err as RequestError;
        setNote({ text: `${e.message} — ${e.hint}`, bad: true });
      } finally {
        setDeleting(null);
      }
    },
    [load],
  );

  const onNewSession = useCallback(async (): Promise<void> => {
    setOpening(true);
    setNote(null);
    try {
      const result = await startSession(newCwd.trim() || undefined);
      setNote({ text: result.detail, bad: false });
    } catch (err) {
      const e = err as RequestError;
      setNote({ text: `${e.message} — ${e.hint}`, bad: true });
    } finally {
      setOpening(false);
    }
  }, [newCwd]);

  const rows = useMemo((): SessionRow[] => {
    if (state.phase !== 'ready') return [];
    const q = query.trim().toLowerCase();
    const filtered = state.data.sessions.filter((s) => {
      if (filterHarness !== 'all' && s.harness !== filterHarness) return false;
      if (!q) return true;
      return (
        (s.name ?? '').toLowerCase().includes(q) ||
        (s.title ?? '').toLowerCase().includes(q) ||
        s.cwd.toLowerCase().includes(q) ||
        (s.model ?? '').toLowerCase().includes(q) ||
        s.id.toLowerCase().includes(q)
      );
    });
    return applyOrder(filtered, order);
  }, [state, query, filterHarness, order]);

  /** commit a drag: move the dragged id to the drop index and persist the whole
   *  visible list, then append ids that are not visible so a filtered view can
   *  never drop a row out of the saved order. */
  const commitDrag = useCallback(
    (from: number, to: number): void => {
      if (from === to || from < 0 || to < 0) return;
      const ids = rows.map((r) => r.id);
      const moved = ids[from];
      if (!moved) return;
      const next = ids.filter((_, i) => i !== from);
      next.splice(to, 0, moved);
      const allIds = (state.phase === 'ready' ? state.data.sessions : []).map((s) => s.id);
      const full = [...next, ...allIds.filter((id) => !next.includes(id))];
      setOrder(full);
      writeOrder(full);
    },
    [rows, state],
  );

  if (state.phase === 'loading') {
    return <p className="dim sessions-empty">reading the session logs on this machine…</p>;
  }
  if (state.phase === 'error') {
    return (
      <div className="sessions-wrap">
        <Notice kind="bad" title={state.message} body={state.hint} />
        <button type="button" className="retry" onClick={() => void load()}>
          try again
        </button>
      </div>
    );
  }

  const { data } = state;
  const broken = data.sessions.filter((s) => s.error).length;
  // folders you have already run sessions in are the only ones worth offering:
  // this is a datalist, not a filesystem browser, so it must not pretend to
  // know about folders free-pi has never touched.
  const knownFolders = [...new Set(data.sessions.map((s) => s.cwd).filter(Boolean))].sort();

  return (
    <div className="sessions-wrap">
      <div className="sessions-head">
        <span className="sessions-chip is-live" title={`scanned ${data.scanRoot}`}>
          {data.total}
        </span>
        {broken > 0 && (
          <span className="sessions-chip is-gone" title="these logs could not be fully read; the row says why">
            {broken} bad
          </span>
        )}
        <input
          className="sessions-search"
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="filter"
          aria-label="filter sessions"
        />
        {data.harnesses.length > 1 && (
          <div className="sessions-seg" role="group" aria-label="harness filter">
            {(['all', 'free-pi', 'pi'] as const).map((h) => (
              <button
                key={h}
                type="button"
                className={cx('sessions-seg-btn', filterHarness === h && 'is-on')}
                onClick={() => setFilterHarness(h)}
                aria-pressed={filterHarness === h}
              >
                {h}
              </button>
            ))}
          </div>
        )}
        <span className="grow" />
        <form
          className="sessions-new"
          onSubmit={(e) => {
            e.preventDefault();
            void onNewSession();
          }}
        >
          <input
            className="sessions-search sessions-cwd"
            type="text"
            list="sessions-known-folders"
            value={newCwd}
            onChange={(e) => setNewCwd(e.target.value)}
            placeholder="new session folder (blank = home)"
            aria-label="folder for the new session"
          />
          <datalist id="sessions-known-folders">
            {knownFolders.map((f) => (
              <option key={f} value={f} />
            ))}
          </datalist>
          <button type="submit" className="sessions-start" disabled={opening} title="open a terminal and start a brand-new free-pi session">
            {opening ? '…' : '+ new session'}
          </button>
        </form>
        <button
          type="button"
          className="icon-btn"
          onClick={() => void load()}
          disabled={busy}
          title="re-scan the session folders now"
        >
          <RefreshIcon spinning={busy} />
          <span className="sr-only">refresh sessions</span>
        </button>
        <button
          type="button"
          className="sessions-reset"
          onClick={() => {
            setOrder([]);
            writeOrder([]);
            setNote({ text: 'order reset to newest first', bad: false });
          }}
          disabled={order.length === 0}
          title="drop the custom order and go back to newest-first"
        >
          reset order
        </button>
      </div>

      {note && (
        <p className={cx('sessions-result', note.bad && 'is-bad')} role="status">
          {note.text}
        </p>
      )}

      {rows.length === 0 ? (
        <p className="sessions-empty dim">
          {data.total === 0
            ? `no session logs under ${data.scanRoot} yet — they appear the first time you run the agent`
            : 'nothing matches that filter'}
        </p>
      ) : (
        <div className="sessions-list" role="list">
          <div className="sessions-row sessions-row-head" aria-hidden="true">
            <span />
            <span>name</span>
            <span>first message</span>
            <span>folder</span>
            <span className="sessions-r">model</span>
            <span className="sessions-r">size</span>
            <span className="sessions-r">used</span>
            <span />
          </div>
          {rows.map((row, index) => (
            <div
              key={row.id}
              role="listitem"
              className={cx(
                'sessions-row',
                row.error && 'is-broken',
                dragFrom === index && 'is-dragging',
                dragOver === index && dragFrom !== null && dragFrom !== index && 'is-over',
              )}
              draggable
              onDragStart={(e) => {
                dragFromRef.current = index;
                setDragFrom(index);
                e.dataTransfer.effectAllowed = 'move';
                // firefox needs data set or the drag never starts
                e.dataTransfer.setData('text/plain', row.id);
              }}
              onDragOver={(e) => {
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                if (dragOver !== index) setDragOver(index);
              }}
              onDragLeave={() => setDragOver((v) => (v === index ? null : v))}
              onDrop={(e) => {
                e.preventDefault();
                const from = dragFromRef.current;
                dragFromRef.current = null;
                if (from !== null) commitDrag(from, index);
                setDragFrom(null);
                setDragOver(null);
              }}
              onDragEnd={() => {
                dragFromRef.current = null;
                setDragFrom(null);
                setDragOver(null);
              }}
            >
              <span className="sessions-grip" title="drag to reorder" aria-hidden="true">
                ⋮⋮
              </span>
              <span className="sessions-name" title={row.name ?? 'never named'}>
                {row.name ? row.name : <span className="sessions-unnamed">unnamed</span>}
              </span>
              <span className="sessions-quote" title={row.title ?? ''}>
                {row.title ?? <span className="sessions-dim">—</span>}
              </span>
              <span className="sessions-folder" title={row.cwd || 'no cwd in the log header'}>
                {folder(row.cwd)}
              </span>
              <span className="sessions-model sessions-r" title={row.model ?? 'no model recorded'}>
                {row.model ?? '—'}
              </span>
              <span className="sessions-size sessions-r" title={`${row.events} events, ${row.sizeBytes} bytes`}>
                {size(row.sizeBytes)}
              </span>
              <span className="sessions-when sessions-r" title={when(row.lastUsed)}>
                {ago(row.lastUsed)}
              </span>
              <span className="sessions-actions">
                <button
                  type="button"
                  className="sessions-resume"
                  onClick={() => void onResume(row)}
                  disabled={launching === row.id || Boolean(row.error)}
                  title={
                    row.error
                      ? 'this log cannot be parsed, so the agent cannot resume it either'
                      : `open ${row.cwd || '(no folder)'} and resume ${row.id}`
                  }
                >
                  {launching === row.id ? '…' : 'resume'}
                </button>
                <button
                  type="button"
                  className="sessions-delete"
                  onClick={() => void onDelete(row)}
                  disabled={deleting === row.id}
                  title="move this session log to the recycle bin"
                  aria-label={`delete ${row.name ?? row.id.slice(0, 8)}`}
                >
                  {deleting === row.id ? '…' : '×'}
                </button>
              </span>
              {row.error && <span className="sessions-error">{row.error}</span>}
            </div>
          ))}
        </div>
      )}

      <p className="sessions-empty dim">
        {rows.length} of {data.total} shown · drag a row by its grip to set your own order · resume opens a terminal in
        the session&apos;s own folder · delete sends the log to the recycle bin
      </p>
    </div>
  );
}
