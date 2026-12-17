import { Fragment, useCallback, useEffect, useState, type ReactNode } from 'react';
import {
  fetchAdcodeStatus,
  fetchAdcodeUsage,
  switchAdcodeAccount,
  refreshAdcodeAccount,
  harvestAdcodeAccount,
  openAdcodeApp,
  RequestError,
  type AdcodePayload,
  type AdcodeProfileRow,
  type AdcodeUsagePayload,
  type AdcodeUsageWindow,
} from '../api';
import { cx } from '../cx';
import { readPosition, writePosition } from '../persist';
import AdcodeUsage, { UsageBars, tone } from './AdcodeUsage';
import Notice from './Notice';
import { RefreshIcon } from './icons';
import { LastUpdatedBadge } from './LastUpdatedBadge';

/**
 * ADCode multi-account.
 *
 * the helper owns every rule -- adcode.bluethenics.com\adcode-account.ps1 (the
 * private repo) knows which files belong to an account, how the Firebase
 * identity is resolved and why an anonymous sign-in is refused. this panel only
 * asks it what is true and presses the verbs it exposes.
 *
 * the rule the UI has to state out loud: ADCode reads identity.json ONCE per
 * launch. swapping it under a running app changes nothing, so "switch" closes
 * the IDE, swaps the account files and reopens it. that restart is the switch,
 * not a caveat after it.
 *
 * the second rule: profiles are keyed by email, and the email lives only in
 * Firebase. a Firebase account with no Google/GitHub/email linked has no
 * address at all -- it is shown as anonymous, never banked under a guess, and
 * the panel says to link it inside ADCode first.
 */

const REFRESH_MS = 10_000;

type State =
  | { phase: 'loading' }
  | { phase: 'error'; message: string; hint: string }
  | { phase: 'ready'; data: AdcodePayload };

type Banner = { tone: 'sent' | 'bad'; title: string; body: string };

/** one account's allowance, as this table tracks it. Deliberately per-row: the
 *  read costs a Firebase refresh for that profile, so the table never batches
 *  the pool -- see readUsage. */
type UsageEntry =
  | { phase: 'loading' }
  | { phase: 'error'; message: string; hint: string }
  | { phase: 'ready'; data: AdcodeUsagePayload };

/** the reads live outside the component so closing the panel, or moving to
 *  another tab, does not throw away an allowance the operator already paid a
 *  Firebase refresh for. keyed by email -- one entry per account. */
const usageLoads = new Map<string, UsageEntry>();

/** in-flight reads, so a second press on the same row coalesces into the one
 *  request already on the wire instead of firing another. */
const usageRequests = new Map<string, Promise<void>>();

const STATE_TONE: Record<string, string> = {
  live: 'is-live',
  active: 'is-active',
  stored: 'is-stored',
  'grant-dead': 'is-dead',
  'missing-identity': 'is-dead',
};

const SOURCE_LABEL: Record<string, string> = {
  firebase: 'firebase named it',
  profile: 'matched a stored profile',
};

const SORT_COLUMNS = [
  { key: 'account', label: 'account', title: 'sort by the address the profile is keyed by' },
  { key: 'state', label: 'state', title: 'sort by state: active and live first, then stored, grant-dead' },
  { key: 'updated', label: 'updated', title: 'sort by when the profile was last written: oldest first' },
  { key: 'key', label: 'key', title: 'sort by the token fingerprint' },
  {
    key: 'usage',
    label: 'usage',
    title: 'sort by AI usage: accounts not read yet sort last, then by the fullest window (pressing a row is what reads it)',
  },
] as const;

type SortKey = (typeof SORT_COLUMNS)[number]['key'];
type SortDir = 'asc' | 'desc';
type Sort = { key: SortKey; dir: SortDir };

const SORT_DEFAULT: Sort = { key: 'account', dir: 'asc' };
const SORT_STORAGE_KEY = 'monitor:adcode:sort';

function readSort(): Sort {
  const raw = readPosition(SORT_STORAGE_KEY);
  if (!raw) return SORT_DEFAULT;
  const [key, dir] = raw.split(':');
  const column = SORT_COLUMNS.find((c) => c.key === key);
  if (!column || (dir !== 'asc' && dir !== 'desc')) return SORT_DEFAULT;
  return { key: column.key, dir };
}

function sortValue(row: AdcodeProfileRow, key: SortKey): number | string {
  switch (key) {
    case 'account':
      return row.email.toLowerCase();
    case 'state':
      return row.state;
    case 'updated':
      return row.updatedAt ? Date.parse(row.updatedAt) : Number.POSITIVE_INFINITY;
    case 'key':
      return row.tokenFingerprint ?? '';
    case 'usage': {
      // an account nobody has pressed has no reading; it sorts last rather than
      // pretending to be empty. an uncapped plan is 0 spent, so it sorts as the
      // freest. everything else is as full as its fuller window.
      const entry = usageLoads.get(row.email);
      if (!entry || entry.phase !== 'ready') return Number.POSITIVE_INFINITY;
      if (entry.data.unlimited) return 0;
      return Math.max(entry.data.session.percent, entry.data.weekly.percent);
    }
  }
}

function sortRows(rows: AdcodeProfileRow[], sort: Sort): AdcodeProfileRow[] {
  const factor = sort.dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const left = sortValue(a, sort.key);
    const right = sortValue(b, sort.key);
    const cmp =
      typeof left === 'number' && typeof right === 'number' ? left - right : String(left).localeCompare(String(right));
    // the email breaks every tie, so the 10s poll cannot reshuffle equal rows
    return cmp === 0 ? a.email.localeCompare(b.email) : cmp * factor;
  });
}

function ago(seconds: number): string {
  const min = Math.round(seconds / 60);
  if (min < 2) return 'just now';
  if (min < 60) return `${min}m ago`;
  const hours = Math.round(min / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function savedAgo(iso: string | null): string {
  if (!iso) return 'never saved';
  return ago(Math.round((Date.now() - Date.parse(iso)) / 1000));
}

/** a row is tinted red when it is the account you are switched into right now,
 *  or one you switched to today -- so the pool shows at a glance which accounts
 *  have already had a turn. the current account keeps its tint after the day
 *  rolls over, because you are still in it. "today" compares calendar dates in
 *  LOCAL time -- "today" is the operator's today, not UTC's. */
function switchedRow(row: { isActive: boolean; switchedAt: string | null }): boolean {
  if (row.isActive) return true;
  const iso = row.switchedAt;
  if (!iso) return false;
  const when = new Date(iso);
  if (Number.isNaN(when.getTime())) return false;
  const now = new Date();
  return (
    when.getFullYear() === now.getFullYear() &&
    when.getMonth() === now.getMonth() &&
    when.getDate() === now.getDate()
  );
}

function SortHeader({
  column,
  sort,
  onPress,
}: {
  column: (typeof SORT_COLUMNS)[number];
  sort: Sort;
  onPress: (key: SortKey) => void;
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

/** the compact pair the table shows: the same two windows the full bars draw,
 *  squeezed into a cell so a whole pool can be compared without a click each. */
function MiniBar({ label, window, blocked }: { label: string; window: AdcodeUsageWindow; blocked: boolean }): ReactNode {
  const kind = tone(window, blocked);
  const width = Math.max(0, Math.min(100, window.percent));
  return (
    <span className="usage-mini-row">
      <span className="usage-mini-label">{label}</span>
      <span className="usage-mini-track">
        <span className={cx('usage-mini-fill', `is-${kind}`)} style={{ width: `${width}%` }} />
      </span>
      <span className={cx('usage-mini-pct', `is-${kind}`)}>{Math.round(window.percent)}%</span>
    </span>
  );
}

/** the usage cell for one row. it is the whole control: pressing it is what
 *  reads THAT account -- one profile, one Firebase refresh, one request -- and
 *  it doubles as the toggle for the full bars underneath. before a read it says
 *  so instead of drawing an empty bar, and a failed read names the failure
 *  rather than showing nothing. */
function UsageCell({
  entry,
  open,
  onPress,
}: {
  entry: UsageEntry | undefined;
  open: boolean;
  onPress: () => void;
}): ReactNode {
  const title =
    entry?.phase === 'ready'
      ? entry.data.unlimited
        ? 'this account is on an uncapped plan — press to read it again and hide the detail'
        : `session ${Math.round(entry.data.session.percent)}% · weekly ${Math.round(
            entry.data.weekly.percent,
          )}% — press to read it again and ${open ? 'hide' : 'show'} the detail`
      : entry?.phase === 'error'
        ? `${entry.message} — ${entry.hint} (press to try this account again)`
        : entry?.phase === 'loading'
          ? 'reading this one account…'
          : "read this account's AI allowance — one request, for this account alone";

  return (
    <button
      type="button"
      className={cx('usage-cell', open && 'is-open', entry?.phase === 'error' && 'is-bad')}
      onClick={onPress}
      title={title}
    >
      {entry?.phase === 'ready' ? (
        entry.data.unlimited ? (
          <span className="usage-state is-uncapped">uncapped</span>
        ) : (
          <>
            <MiniBar label="session" window={entry.data.session} blocked={entry.data.blocked} />
            <MiniBar label="week" window={entry.data.weekly} blocked={entry.data.blocked} />
          </>
        )
      ) : entry?.phase === 'error' ? (
        <span className="usage-state is-bad">
          <span className="usage-dot" aria-hidden="true" />
          unreadable
        </span>
      ) : entry?.phase === 'loading' ? (
        <span className="usage-state is-reading">
          <span className="usage-dot" aria-hidden="true" />
          reading…
        </span>
      ) : (
        <span className="usage-state">
          <span className="usage-dot" aria-hidden="true" />
          read usage
        </span>
      )}
    </button>
  );
}

export default function AdcodeAccounts({ active }: { active: boolean }): ReactNode {
  const [state, setState] = useState<State>({ phase: 'loading' });
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [banner, setBanner] = useState<Banner | null>(null);
  const [sort, setSort] = useState<Sort>(readSort);
  // a snapshot of the module-level cache, re-taken whenever a read lands. the
  // cache outlives the component on purpose (see usageLoads); this mirror is
  // only what React re-renders from.
  const [usage, setUsage] = useState<ReadonlyMap<string, UsageEntry>>(() => new Map(usageLoads));
  const [expanded, setExpanded] = useState<string | null>(null);

  useEffect(() => {
    writePosition(SORT_STORAGE_KEY, `${sort.key}:${sort.dir}`);
  }, [sort]);

  // the whole point of this table's usage column: reading ONE account sends
  // exactly one request, for exactly that profile. nothing here loops the pool,
  // nothing rides the 10s poll -- a second press on the same row joins the
  // request already in flight instead of starting another.
  const readUsage = useCallback((email: string): void => {
    if (usageRequests.has(email)) return;
    usageLoads.set(email, { phase: 'loading' });
    setUsage(new Map(usageLoads));
    const request = (async (): Promise<void> => {
      try {
        usageLoads.set(email, { phase: 'ready', data: await fetchAdcodeUsage(email, true) });
      } catch (err) {
        const e = err as RequestError;
        usageLoads.set(email, { phase: 'error', message: e.message, hint: e.hint });
      } finally {
        usageRequests.delete(email);
        setUsage(new Map(usageLoads));
      }
    })();
    usageRequests.set(email, request);
  }, []);

  const pressUsage = useCallback(
    (email: string): void => {
      setExpanded((current) => (current === email ? null : email));
      readUsage(email);
    },
    [readUsage],
  );

  const pressSort = useCallback((key: SortKey): void => {
    setSort((current) =>
      current.key === key ? { key, dir: current.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' },
    );
  }, []);

  const load = useCallback(async (): Promise<void> => {
    setBusy(true);
    try {
      setState({ phase: 'ready', data: await fetchAdcodeStatus() });
    } catch (err) {
      const e = err as RequestError;
      setState({ phase: 'error', message: e.message, hint: e.hint });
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

  // every verb goes through the same shape: the helper's message is the verdict,
  // and the status is re-read afterwards whatever happened -- a refused switch
  // leaves the live account untouched, and a successful one re-banks a token.
  const run = useCallback(
    async (label: string, call: () => Promise<{ ok: boolean; message: string }>): Promise<void> => {
      setPending(label);
      setBanner(null);
      try {
        const result = await call();
        setBanner({
          tone: result.ok ? 'sent' : 'bad',
          title: result.ok ? label : `${label} refused`,
          body: result.message,
        });
      } catch (err) {
        const e = err as RequestError;
        setBanner({ tone: 'bad', title: e.message, body: e.hint });
      } finally {
        setPending(null);
        void load();
      }
    },
    [load],
  );

  const onSwitch = useCallback(
    (row: AdcodeProfileRow): Promise<void> =>
      run(`switch to ${row.email}`, async () => {
        const result = await switchAdcodeAccount(row.email);
        // a switch that installed the files but could not reopen the IDE is not a
        // silent success: the next launch starts on the new account, but the user
        // is looking at nothing right now.
        if (result.launchError) {
          return {
            ...result,
            ok: false,
            message: `${result.message} the account files were switched; reopen ADCode by hand.`,
          };
        }
        return result;
      }),
    [run],
  );

  const onRenew = useCallback(
    (row: AdcodeProfileRow): Promise<void> =>
      run(`renew ${row.email}`, () => refreshAdcodeAccount(row.email)),
    [run],
  );

  // a spent chain or a broken identity file has one honest way back: sign in
  // again inside ADCode. this opens the IDE; the human does the sign-in and then
  // banks it with the button above.
  const onSignInAgain = useCallback(
    (row: AdcodeProfileRow): Promise<void> =>
      run(`open ADCode for ${row.email}`, async () => {
        const result = await openAdcodeApp();
        return {
          ...result,
          message: `${result.message} sign out and sign back in as ${row.email} inside ADCode, then press "bank this sign-in" here.`,
        };
      }),
    [run],
  );

  const onBank = useCallback(
    (): Promise<void> => run('banked this sign-in', () => harvestAdcodeAccount()),
    [run],
  );

  const onOpen = useCallback(
    (): Promise<void> => run('opened ADCode', () => openAdcodeApp()),
    [run],
  );

  if (state.phase === 'loading') return <p className="dim accounts-note">asking the adcode helper…</p>;
  if (state.phase === 'error') {
    return (
      <div className="accounts-wrap">
        <Notice kind="bad" title={state.message} body={state.hint} />
        <button type="button" className="retry" onClick={() => void load()}>
          try again
        </button>
      </div>
    );
  }

  const { data } = state;
  const live = data.live;
  const chip = live.signedIn
    ? live.anonymous
      ? { label: 'anonymous', tone: 'is-warn' }
      : { label: 'signed in', tone: 'is-live' }
    : { label: 'signed out', tone: 'is-dead' };
  // a named sign-in no profile owns yet: the only missing step is banking it.
  const unbanked = live.signedIn && live.profile === null && !live.anonymous;
  const anonymous = live.signedIn && live.anonymous;
  const unnamed = live.signedIn && live.profile === null && live.email === null && live.identityError !== null;
  const dead = data.profiles.filter((p) => p.grantDead).length;
  const sortColumn = SORT_COLUMNS.find((c) => c.key === sort.key) ?? SORT_COLUMNS[0];
  const rows = sortRows(data.profiles, sort);

  return (
    <div className="accounts-wrap">
      <div className="accounts-head">
        <span className={cx('accounts-chip', chip.tone)}>{chip.label}</span>
        <span className="accounts-title">adcode accounts</span>
        <span className="accounts-sub">
          {data.counts.profiles} profile(s)
          {dead > 0 ? ` · ${dead} needing a new sign-in` : ''} ·{' '}
          {data.app.running ? `app running (${data.app.windows ?? '?'} window(s))` : 'app not running'}
        </span>
        <span className="grow" />
        {!data.app.running && (
          <button
            type="button"
            className="accounts-action"
            onClick={() => void onOpen()}
            disabled={pending !== null}
            title="start ADCode. sign in inside it with the account you want in the pool, then press bank this sign-in"
          >
            {pending === 'opened ADCode' ? 'opening…' : 'open ADCode'}
          </button>
        )}
        {unbanked && (
          <button
            type="button"
            className="accounts-action"
            onClick={() => void onBank()}
            disabled={pending !== null}
            title={`save this sign-in as ${live.email} so the panel can switch back to it later`}
          >
            {pending === 'banked this sign-in' ? 'banking…' : 'bank this sign-in'}
          </button>
        )}
        <LastUpdatedBadge checkedAt={data.checkedAt} loading={busy} />
        <button
          type="button"
          className="icon-btn"
          onClick={() => void load()}
          disabled={busy}
          title="re-run status-all now (this also re-banks a token ADCode rotated)"
        >
          <RefreshIcon spinning={busy} />
          <span className="sr-only">refresh adcode accounts</span>
        </button>
      </div>

      {/* an anonymous identity has no email, and the helper refuses to invent
          one. the only way forward is linking a real sign-in inside ADCode. */}
      {anonymous && (
        <div className="accounts-banner is-warn" role="status">
          <strong>this sign-in is anonymous</strong> — ADCode created a Firebase account with no Google/GitHub/email
          linked to it, so there is no address to key a profile by, and this panel never invents one. open ADCode's
          account menu and sign in with a real account; once Firebase names it, this panel offers "bank this sign-in".{' '}
          <em>
            switching away from it is refused as well — the helper will not discard a sign-in it cannot save.
            {live.identityError ? ` Firebase said: ${live.identityError}` : ''}
          </em>
        </div>
      )}

      {unnamed && !anonymous && (
        <div className="accounts-banner is-warn" role="status">
          <strong>this sign-in has no name on it</strong> — Firebase could not name it, so it cannot join the pool
          yet. {live.identityError} link a Google/GitHub/email sign-in inside ADCode; once Firebase names it, this
          panel offers "bank this sign-in".
        </div>
      )}

      {unbanked && (
        <div className="accounts-banner is-warn" role="status">
          <strong>this sign-in is not banked yet</strong> — Firebase says it is <code>{live.email}</code>
          {live.displayName ? ` (${live.displayName})` : ''}, but no stored profile owns it, so switching away would
          lose it. press "bank this sign-in" to save it first.
        </div>
      )}

      {banner && (
        <div className={cx('accounts-banner', banner.tone === 'sent' ? 'is-sent' : 'is-bad')} role="status">
          <strong>{banner.title}</strong> — {banner.body}
        </div>
      )}

      <dl className="accounts-facts">
        <div>
          <dt>live account</dt>
          <dd className={cx((!live.signedIn || live.anonymous) && 'is-warn')} title={live.detail}>
            {live.signedIn
              ? (live.email ?? (live.profile ? live.profile : 'an anonymous sign-in'))
              : 'nobody signed in'}
          </dd>
        </div>
        <div>
          <dt>app</dt>
          <dd className={cx(!data.app.running && 'is-warn')}>
            {data.app.running ? `running (${data.app.windows ?? '?'} window(s))` : 'not running'}
          </dd>
        </div>
        <div>
          <dt>active profile</dt>
          <dd className={cx(data.rebankedProfile && 'is-live')}>
            {data.active ?? '--'}
            {data.rebankedProfile ? ` · re-banked ${data.rebankedProfile}` : ''}
          </dd>
        </div>
        <div>
          <dt>live key</dt>
          <dd title="token fingerprint of the live identity.json">
            {live.tokenFingerprint ?? '--'}
            {live.uidFingerprint ? ` · uid ${live.uidFingerprint}` : ''}
          </dd>
        </div>
        <div>
          <dt>auth file</dt>
          <dd title={live.identityFile ?? undefined}>{live.identityFile ?? '--'}</dd>
        </div>
        <div>
          <dt>profiles live in</dt>
          <dd title={data.helper}>{data.accountRoot ?? '--'}</dd>
        </div>
      </dl>

      {/* the AI allowance bars for whoever is live, read on demand -- the read
          costs a Firebase refresh, so it does not ride the 10s profile poll. */}
      <AdcodeUsage active={active} profile={live.email ?? live.profile ?? data.active} />

      <div className="accounts-history-head">
        <span className="accounts-history-title">stored accounts</span>
        <span className="accounts-history-sub">
          {data.profiles.length === 0
            ? data.app.running
              ? 'nothing banked yet — sign in inside the running ADCode, then "bank this sign-in"'
              : 'nothing banked yet — press "open ADCode", sign in inside it, then "bank this sign-in"'
            : `${data.profiles.length} account(s) · press a row to switch · sorted by ${sortColumn.label} ${
                sort.dir === 'asc' ? '↑' : '↓'
              }`}
        </span>
      </div>

      {data.profiles.length > 0 && (
        <table className="accounts-table">
          <thead>
            <tr>
              {SORT_COLUMNS.map((column) => (
                <SortHeader key={column.key} column={column} sort={sort} onPress={pressSort} />
              ))}
              <th aria-label="actions" />
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const entry = usage.get(row.email);
              const open = expanded === row.email;
              return (
                <Fragment key={row.email}>
                  <tr
                    className={cx(
                      'accounts-row',
                      STATE_TONE[row.state],
                      switchedRow(row) && 'is-switched',
                      open && 'is-open',
                    )}
                    title={
                      row.isActive ? 'the account you are switched into' : switchedRow(row) ? 'switched to today' : undefined
                    }
                  >
                    <td className="accounts-account">
                      <span className="accounts-email">{row.email}</span>
                      {row.displayName && row.displayName.toLowerCase() !== row.email.toLowerCase() && (
                        <span className="accounts-name">{row.displayName}</span>
                      )}
                      {row.isActive && <span className="accounts-flag">active</span>}
                      {row.emailSource && (
                        <span className="accounts-flag is-source" title={SOURCE_LABEL[row.emailSource] ?? row.emailSource}>
                          {row.emailSource}
                        </span>
                      )}
                    </td>
                    <td>
                      <span
                        className={cx('accounts-state', STATE_TONE[row.state] ?? 'is-stored')}
                        title={row.grantDeadReason ?? row.identityError ?? undefined}
                      >
                        {row.state}
                      </span>
                    </td>
                    <td className="dim">{savedAgo(row.updatedAt ?? row.savedAt)}</td>
                    <td className="accounts-mono" title={row.folder ?? '(no folder)'}>
                      {row.tokenFingerprint ?? '--'}
                    </td>
                    <td className="accounts-usage">
                      <UsageCell entry={entry} open={open} onPress={() => pressUsage(row.email)} />
                    </td>
                    <td className="accounts-verbs">
                      {row.grantDead || row.state === 'missing-identity' ? (
                        <button
                          type="button"
                          className="accounts-verb is-again"
                          onClick={() => void onSignInAgain(row)}
                          disabled={pending !== null}
                          title="this refresh chain or identity file is unusable: sign in again inside ADCode, then bank it"
                        >
                          {pending === `open ADCode for ${row.email}` ? 'opening…' : 'sign in again'}
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="accounts-verb"
                            onClick={() => void onSwitch(row)}
                            disabled={pending !== null || row.isLive}
                            title="close ADCode, bank the account it is holding, install this profile's files, reopen the app"
                          >
                            {pending === `switch to ${row.email}` ? 'switching…' : row.isLive ? 'this one' : 'switch'}
                          </button>
                          <button
                            type="button"
                            className="accounts-verb"
                            onClick={() => void onRenew(row)}
                            disabled={pending !== null || (row.isLive && data.app.running)}
                            title={
                              row.isLive && data.app.running
                                ? 'ADCode owns this chain while it runs; it renews on demand. close it first to renew from here'
                                : "ask Firebase to renew this profile's refresh chain (may rotate it)"
                            }
                          >
                            {pending === `renew ${row.email}` ? 'renewing…' : 'renew'}
                          </button>
                        </>
                      )}
                    </td>
                  </tr>
                  {open && (
                    <tr className="accounts-detail-row">
                      <td className="accounts-detail" colSpan={6}>
                        {entry?.phase === 'ready' ? (
                          <UsageBars data={entry.data} />
                        ) : entry?.phase === 'error' ? (
                          <div className="accounts-banner is-bad" role="status">
                            <strong>{entry.message}</strong> — {entry.hint}
                          </div>
                        ) : (
                          <p className="dim accounts-note">asking the adcode helper for {row.email}'s allowance…</p>
                        )}
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      )}

      <p className="accounts-note dim">
        ADCode reads its Firebase identity <em>once per launch</em>, so switching closes the IDE, swaps the account
        files and reopens it — the restart is the switch. the six account-scoped files (identity, receipts, referrals,
        milestones, activity queue, ai usage) travel with the account; editor state stays shared. when ADCode renews a
        token itself, the next status read re-banks the new head into its profile. profiles are keyed by the email
        Firebase reports, and an anonymous Firebase account has none — link Google/GitHub/email inside ADCode first.
        <br />
        <strong>to add another account:</strong> press the avatar button in ADCode's top-right corner → sign out (your
        earnings stay with that account) → sign in with the next Google/GitHub account → come back here; this panel
        offers "bank this sign-in" within one poll. repeat for every account, then switch by pressing a row.
        <br />
        <strong>the usage column reads one account at a time.</strong> pressing a row's usage cell mints a token for
        that profile alone and asks the backend once; nothing here sweeps the pool in a loop. that is deliberate — one
        address asking the backend for every account's allowance is exactly the multi-account pattern that gets
        noticed, and each read is a Firebase refresh. the reading sticks around after you collapse the row, so
        reopening it costs nothing.
      </p>
    </div>
  );
}
