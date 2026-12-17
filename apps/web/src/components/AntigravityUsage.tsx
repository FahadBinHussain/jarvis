import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  fetchAntigravityUsage,
  RequestError,
  type AntigravityUsageBucket,
  type AntigravityUsageModel,
  type AntigravityUsagePayload,
} from '../api';
import { cx } from '../cx';
import { readPosition, writePosition } from '../persist';
import { RefreshIcon } from './icons';
import { LastUpdatedBadge } from './LastUpdatedBadge';

/**
 * Antigravity's quota card: the shared limits, and every model with what is
 * left of them and when they refill.
 *
 * This is the same reading the IDE takes of itself. The card the IDE draws --
 * "Gemini Models" / "Claude and GPT models", "0% left", "Weekly limit",
 * "Resets in 3d 21h" -- is NOT a rest call: the IDE asks its own language
 * server over a local gRPC-web endpoint and the server answers with the
 * quota summary. The helper does that read (antigravity.google\
 * antigravity-account.ps1 `usage`); this panel only draws what came back.
 *
 * Three facts the panel has to say out loud:
 *  - the quota can ONLY be read while Antigravity is RUNNING. With the IDE
 *    closed there is no language server, so the helper refuses, and the
 *    refusal is shown verbatim. There is no made-up "0% left" standing in
 *    for a reading that was never taken.
 *  - a model the server puts under no shared limit has no percentage and no
 *    reset time, and its row says exactly that rather than borrowing the
 *    number of another lane.
 *  - a spent limit (0% left) is a normal reading, not a fault. The card says
 *    so in plain words instead of turning it into an error.
 */

type State =
  | { phase: 'idle' }
  | { phase: 'loading' }
  | { phase: 'error'; message: string; hint: string; stale: AntigravityUsagePayload | null }
  | { phase: 'ready'; data: AntigravityUsagePayload };

const USAGE_SORT_COLUMNS = [
  { key: 'model', label: 'model', title: 'sort by the name the IDE shows' },
  { key: 'lane', label: 'lane', title: 'sort by the shared limit the model draws from' },
  { key: 'left', label: 'left', title: 'sort by how much of the limit is left, least first' },
  { key: 'resets', label: 'resets', title: 'sort by when the limit refills' },
] as const;

type UsageSortKey = (typeof USAGE_SORT_COLUMNS)[number]['key'];
type UsageSort = { key: UsageSortKey; dir: 'asc' | 'desc' };

const USAGE_SORT_DEFAULT: UsageSort = { key: 'lane', dir: 'asc' };
const USAGE_SORT_STORAGE_KEY = 'monitor:antigravity:usage:sort';

function readSort(): UsageSort {
  const raw = readPosition(USAGE_SORT_STORAGE_KEY);
  if (!raw) return USAGE_SORT_DEFAULT;
  const [key, dir] = raw.split(':');
  const column = USAGE_SORT_COLUMNS.find((c) => c.key === key);
  if (!column || (dir !== 'asc' && dir !== 'desc')) return USAGE_SORT_DEFAULT;
  return { key: column.key, dir };
}

/** how much of a limit is left decides the colour. 0% left is the limit spent
 *  and it says so in red; a nearly-spent one is amber. */
function tone(percentLeft: number): 'ok' | 'warn' | 'bad' {
  if (percentLeft <= 0) return 'bad';
  if (percentLeft <= 25) return 'warn';
  return 'ok';
}

/** the limit's refill as a plain DATE, in the operator's own clock. a date, not
 *  a countdown: the reset instant is a fact, it does not need to tick, and the
 *  exact instant plus the distance to it stay in the tooltip. */
function resetStamp(iso: string | null): string {
  if (!iso) return 'no reset time reported';
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return 'no reset time reported';
  return at.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/** the same instant with the distance to it, for the tooltip. */
function resetTitle(iso: string | null): string | undefined {
  if (!iso) return undefined;
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return iso;
  const seconds = Math.round((at - Date.now()) / 1000);
  const distance =
    seconds <= 0
      ? 'already passed'
      : `${Math.floor(seconds / 86_400)}d ${Math.floor((seconds % 86_400) / 3600)}h from now`;
  return `${iso} (${distance})`;
}

function percentText(percentLeft: number | null): string {
  if (percentLeft === null) return 'not metered';
  return `${percentLeft}% left`;
}

/** the model's place in the order. a model under no lane sorts LAST, so the
 *  lanes the server actually meters stay together at the top -- that one is
 *  decided explicitly, because localeCompare sorts a leading "~" before the
 *  letters and would put the unmetered models on top. */
function compareRows(a: AntigravityUsageModel, b: AntigravityUsageModel, key: UsageSortKey): number {
  switch (key) {
    case 'model':
      return a.displayName.localeCompare(b.displayName);
    case 'lane':
      if (a.lane === null && b.lane === null) return 0;
      if (a.lane === null) return 1;
      if (b.lane === null) return -1;
      return a.lane.localeCompare(b.lane);
    case 'left': {
      const left = a.percentLeft ?? Number.POSITIVE_INFINITY;
      const right = b.percentLeft ?? Number.POSITIVE_INFINITY;
      return left - right;
    }
    case 'resets': {
      const left = a.resetTime ? Date.parse(a.resetTime) : Number.POSITIVE_INFINITY;
      const right = b.resetTime ? Date.parse(b.resetTime) : Number.POSITIVE_INFINITY;
      return left - right;
    }
  }
}

function sortRows(rows: AntigravityUsageModel[], sort: UsageSort): AntigravityUsageModel[] {
  const factor = sort.dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const cmp = compareRows(a, b, sort.key);
    // the model name breaks every tie, so the order cannot reshuffle itself
    return cmp === 0 ? a.displayName.localeCompare(b.displayName) : cmp * factor;
  });
}

function SortHeader({
  column,
  sort,
  onPress,
}: {
  column: (typeof USAGE_SORT_COLUMNS)[number];
  sort: UsageSort;
  onPress: (key: UsageSortKey) => void;
}): ReactNode {
  const active = sort.key === column.key;
  return (
    <th
      aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
      className={cx(active && 'is-sorted')}
    >
      <button
        type="button"
        className="accounts-sort"
        onClick={() => onPress(column.key)}
        title={
          active
            ? `${column.title} -- sorted ${sort.dir === 'asc' ? 'a→z / lowest first' : 'z→a / highest first'}, press to reverse`
            : `${column.title} (press to sort by this column)`
        }
      >
        {column.label}
        <span className={cx('accounts-caret', active && `is-${sort.dir}`)} aria-hidden="true">
          {active ? (sort.dir === 'asc' ? '▲' : '▼') : '↕'}
        </span>
      </button>
    </th>
  );
}

/** one shared limit, drawn the way the IDE's own card draws it: the name of
 *  the window, how much is left, and when it refills.
 *
 *  a window that has NOT been drawn from yet has no refill date to draw: the
 *  ide answers 100% and a date that is really "whenever it last computed it,
 *  plus the window length", so it moves with every read. `unstarted` says so
 *  in place of the number and the date. */
function LaneBar({ bucket, unstarted }: { bucket: AntigravityUsageBucket; unstarted: boolean }): ReactNode {
  const percent = bucket.percentLeft ?? 0;
  const kind = tone(percent);
  return (
    <div className="usage-bar">
      <div className="usage-bar-head">
        <span className="usage-bar-label" title={bucket.bucketId}>
          {bucket.displayName || bucket.window || 'limit'}
        </span>
        <span className="usage-bar-value">{bucket.window || 'limit'}</span>
        <span className={cx('usage-bar-percent', unstarted ? '' : `is-${kind}`)}>
          {unstarted ? 'nothing spent' : percentText(bucket.percentLeft)}
        </span>
      </div>
      <div
        className="usage-track"
        role="img"
        aria-label={
          unstarted
            ? `${bucket.displayName}: nothing has been spent from this limit yet`
            : `${bucket.displayName}: ${percent} percent left`
        }
      >
        <span className={cx('usage-fill', `is-${kind}`)} style={{ width: `${Math.max(0, Math.min(100, percent))}%` }} />
      </div>
      <div className="usage-bar-foot">
        <span title={bucket.description || undefined}>{bucket.description || 'no note from the server'}</span>
        <span title={unstarted ? undefined : resetTitle(bucket.resetTime)}>
          {unstarted ? 'no refill date yet' : resetStamp(bucket.resetTime)}
        </span>
      </div>
    </div>
  );
}

export default function AntigravityUsage({ open }: { open: boolean }): ReactNode {
  const [state, setState] = useState<State>({ phase: 'idle' });
  const [busy, setBusy] = useState(false);
  const [sort, setSort] = useState<UsageSort>(readSort);

  useEffect(() => {
    writePosition(USAGE_SORT_STORAGE_KEY, `${sort.key}:${sort.dir}`);
  }, [sort]);

  const pressSort = useCallback((key: UsageSortKey): void => {
    setSort((current) =>
      current.key === key ? { key, dir: current.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' },
    );
  }, []);

  const load = useCallback(async (fresh = false): Promise<void> => {
    setBusy(true);
    // a read in flight with nothing on screen yet has to say "reading…".
    // without this the card sat on "no limits reported" until the read came
    // back, which reads like the ide reported no limits at all. a card that
    // already has a reading keeps it (and its error banner) while it re-reads.
    setState((current) => {
      const hasData = current.phase === 'ready' || (current.phase === 'error' && current.stale);
      return hasData ? current : { phase: 'loading' };
    });
    try {
      setState({ phase: 'ready', data: await fetchAntigravityUsage(fresh) });
    } catch (err) {
      const e = err as RequestError;
      // a failed re-read keeps the last good card on screen rather than
      // blanking it -- but the failure is printed beside it, never swallowed.
      setState((current) => ({
        phase: 'error',
        message: e.message,
        hint: e.hint,
        stale: current.phase === 'ready' ? current.data : null,
      }));
    } finally {
      setBusy(false);
    }
  }, []);

  // the card is read when it is opened, not on the panel's poll: the read
  // costs three rpcs into the running IDE, and nobody asked for it until
  // the button was pressed. opening it again re-reads, so what is on screen
  // is never a reading the operator did not ask for.
  useEffect(() => {
    if (!open) return;
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const data = state.phase === 'ready' ? state.data : state.phase === 'error' ? state.stale : null;
  const laneName = useMemo(() => {
    const map = new Map<string, string>();
    for (const lane of data?.lanes ?? []) map.set(lane.id, lane.displayName);
    return map;
  }, [data]);

  // a reading taken before the account's first request is not a quota: the
  // ide answers 100% and a refill date that moves with every read. so the
  // card says the state instead of showing a number to trust.
  const unstarted = data !== null && data.state !== 'spent';

  if (!open) return null;

  const lefts = (data?.lanes ?? []).flatMap((lane) => lane.buckets.map((b) => b.percentLeft ?? 100));
  const worst = lefts.length ? Math.min(...lefts) : null;
  const chipTone = unstarted
    ? 'is-warn'
    : worst === null
      ? 'is-ok'
      : worst <= 0
        ? 'is-bad'
        : worst <= 25
          ? 'is-warn'
          : 'is-ok';
  const rows = data ? sortRows(data.models, sort) : [];
  const sortColumn = USAGE_SORT_COLUMNS.find((c) => c.key === sort.key) ?? USAGE_SORT_COLUMNS[0];

  return (
    <div className="usage-panel">
      <div className="usage-head">
        <span className="usage-title">usage</span>
        <span className={cx('usage-chip', chipTone)} title={data?.checkedAt ?? undefined}>
          {state.phase === 'loading' && !data
            ? 'reading…'
            : unstarted
              ? data?.state === 'not-started'
                ? 'limit not started'
                : 'nothing spent yet'
              : worst === null
                ? 'no limits reported'
                : percentText(worst)}
        </span>
        {data?.account.email && (
          <span className="usage-profile">
            {data.account.email}
            {data.account.plan ? ` · ${data.account.plan}` : ''}
            {data.account.promptCredits !== null ? ` · ${data.account.promptCredits} prompt credits` : ''}
          </span>
        )}
        <span className="grow" />
        <LastUpdatedBadge checkedAt={data?.checkedAt} loading={busy} />
        <button
          type="button"
          className="icon-btn"
          onClick={() => void load(true)}
          disabled={busy}
          title="ask the helper to re-read the quota now (skips the api's short cache)"
        >
          <RefreshIcon spinning={busy} />
          <span className="sr-only">refresh antigravity usage</span>
        </button>
      </div>

      {state.phase === 'error' && (
        <div className="accounts-banner is-bad" role="status">
          <strong>{state.message}</strong> — {state.hint}
          {state.stale ? ' showing the last reading it did get.' : ''}
        </div>
      )}

      {unstarted && data && (
        <div className="accounts-banner is-warn" role="status">
          <strong>
            {data.state === 'not-started'
              ? 'this account’s limit has not started'
              : 'this account’s limit has not started counting'}
          </strong>{' '}
          — {data.note ?? 'the IDE answers 100%, and the refill date it reports moves with every read.'} the reading was{' '}
          {data.recorded ? `written into ${data.recordedFor}'s profile` : 'not written into the pool'} so it is not lost
          if this account leaves the IDE.
          {data.recordError ? ` (${data.recordError})` : ''}
        </div>
      )}

      {state.phase === 'loading' && !data && (
        <p className="dim accounts-note">asking the antigravity helper for the quota…</p>
      )}

      {data && (
        <>
          {data.lanes.map((lane) => (
            <div className="usage-lane" key={lane.id}>
              <div className="usage-lane-head">
                <span className="usage-lane-name">{lane.displayName}</span>
                <span className="usage-lane-sub">{lane.description}</span>
              </div>
              <div className="usage-bars">
                {lane.buckets.map((bucket) => (
                  <LaneBar key={bucket.bucketId} bucket={bucket} unstarted={unstarted} />
                ))}
              </div>
            </div>
          ))}

          <div className="accounts-history-head">
            <span className="accounts-history-title">every model</span>
            <span className="accounts-history-sub">
              {data.counts.models} model(s) · {data.counts.metered} on a shared limit
              {data.counts.unmetered > 0 ? ` · ${data.counts.unmetered} not metered` : ''} · sorted by{' '}
              {sortColumn.label} {sort.dir === 'asc' ? '↑' : '↓'}
            </span>
          </div>

          <table className="accounts-table">
            <thead>
              <tr>
                {USAGE_SORT_COLUMNS.map((column) => (
                  <SortHeader key={column.key} column={column} sort={sort} onPress={pressSort} />
                ))}
                <th aria-label="the id the server knows this model by">id</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id} className="accounts-row" title={row.note ?? undefined}>
                  <td>
                    <span className="accounts-email">{row.displayName}</span>
                    {row.inPicker && (
                      <span className="accounts-flag" title="the IDE offers this model in its own picker">
                        in the picker
                      </span>
                    )}
                  </td>
                  <td className="dim">
                    {row.lane ? (laneName.get(row.lane) ?? row.lane) : unstarted ? 'the limit has not started' : 'no shared limit'}
                  </td>
                  <td>
                    <span
                      className={cx(
                        'usage-bar-percent',
                        unstarted ? '' : row.percentLeft === null ? '' : `is-${tone(row.percentLeft)}`,
                      )}
                    >
                      {unstarted ? 'nothing spent' : percentText(row.percentLeft)}
                    </span>
                  </td>
                  <td className="dim">{row.window ?? '--'}</td>
                  <td title={unstarted ? undefined : resetTitle(row.resetTime)}>
                    {unstarted ? 'no refill date yet' : resetStamp(row.resetTime)}
                  </td>
                  <td className="dim accounts-mono" title={row.model}>
                    {row.model}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          <p className="accounts-note dim">
            read out of the <strong>running</strong> Antigravity: the helper asks the IDE&apos;s own language server
            over its local endpoint, which is the only way in -- the public cloud-code endpoint answers 403 to the same
            token. so the quota can only be read while the IDE is open, and a closed IDE is a refusal with the reason
            shown, never a made-up number. a model with no shared limit carries no percentage and no reset time, because
            the server reports no quota for it.
          </p>
        </>
      )}
    </div>
  );
}
