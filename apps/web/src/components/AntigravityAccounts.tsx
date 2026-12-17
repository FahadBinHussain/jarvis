import { useCallback, useEffect, useState, type ReactNode } from 'react';
import {
  fetchAntigravityStatus,
  switchAntigravityAccount,
  refreshAntigravityAccount,
  harvestAntigravityAccount,
  openAntigravityApp,
  RequestError,
  type AntigravityPayload,
  type AntigravityProfileRow,
  type AntigravityRecordedUsage,
} from '../api';
import { cx } from '../cx';
import { readPosition, writePosition } from '../persist';
import Notice from './Notice';
import AntigravityUsage from './AntigravityUsage';
import { RefreshIcon } from './icons';
import { LastUpdatedBadge } from './LastUpdatedBadge';

/**
 * Antigravity multi-account.
 *
 * the helper owns every rule -- antigravity.google\antigravity-account.ps1
 * knows which credential entry the IDE keeps (the windows credential manager,
 * target `gemini:antigravity`), which files travel with a sign-in, how a token
 * is renewed and why a sign-in that names no account is refused. this panel
 * only asks it what is true and presses the verbs it exposes.
 *
 * the rule the UI has to state out loud: the WHOLE signed-in session is ONE
 * credential in the credential manager, which the language server reads ONCE
 * per launch and rewrites whenever it refreshes. swapping it under a running
 * IDE changes nothing -- the running app would also put its own credential
 * back -- so "switch" closes Antigravity, installs the target's credential and
 * reopens the IDE. that restart IS the switch, not a caveat after it.
 *
 * and the second rule, because it is a real hazard: if you are reading this
 * panel INSIDE Antigravity, pressing switch closes the app this window lives
 * in.
 *
 * a third rule this pool has and the others do not: a SPENT ACCESS TOKEN IS
 * NOT A DEAD CREDENTIAL. the access token lives one hour; the refresh token
 * behind it lives for months, and Antigravity mints a fresh access token by
 * itself the moment it starts on that account. so an expired row here is a
 * yellow state, not a dead end -- unlike adcode or trae, where the token
 * itself is the session and a spent one really is spent.
 */

const REFRESH_MS = 10_000;

/** an Electron webview (Antigravity / VS Code) is hosting this page -- the loud
 *  case, because the switch verb closes the host itself. */
const INSIDE_ELECTRON = typeof navigator !== 'undefined' && /Electron/i.test(navigator.userAgent);

type State =
  | { phase: 'loading' }
  | { phase: 'error'; message: string; hint: string }
  | { phase: 'ready'; data: AntigravityPayload };

type Banner = { tone: 'sent' | 'bad'; title: string; body: string };

const STATE_TONE: Record<string, string> = {
  live: 'is-live',
  active: 'is-active',
  stored: 'is-stored',
  'stored-expired': 'is-warn',
  'missing-credential': 'is-dead',
  unreadable: 'is-dead',
  'no-refresh-token': 'is-dead',
};

const SOURCE_LABEL: Record<string, string> = {
  credential: 'the credential itself named it',
  profile: 'matched a stored profile',
};

const SORT_COLUMNS = [
  { key: 'account', label: 'account', title: 'sort by the address the profile is keyed by' },
  { key: 'state', label: 'state', title: 'sort by state: live and active first, then stored, then spent' },
  {
    key: 'quota',
    label: 'quota',
    title: 'sort by when the recorded limit refills -- the accounts you can come back to first',
  },
  { key: 'updated', label: 'updated', title: 'sort by when the profile was last written: oldest first' },
  { key: 'key', label: 'key', title: 'sort by the token fingerprint' },
] as const;

type SortKey = (typeof SORT_COLUMNS)[number]['key'];
type SortDir = 'asc' | 'desc';
type Sort = { key: SortKey; dir: SortDir };

const SORT_DEFAULT: Sort = { key: 'account', dir: 'asc' };
const SORT_STORAGE_KEY = 'monitor:antigravity:sort';

function readSort(): Sort {
  const raw = readPosition(SORT_STORAGE_KEY);
  if (!raw) return SORT_DEFAULT;
  const [key, dir] = raw.split(':');
  const column = SORT_COLUMNS.find((c) => c.key === key);
  if (!column || (dir !== 'asc' && dir !== 'desc')) return SORT_DEFAULT;
  return { key: column.key, dir };
}

function getWeeklyUsage(usage: AntigravityRecordedUsage): { resetTime: string | null; percentLeft: number | null } {
  const weeklyLanes = usage.lanes.filter((l) => l.window === 'weekly' && l.resetTime);
  if (weeklyLanes.length === 0) {
    return { resetTime: usage.resetTime, percentLeft: usage.percentLeft };
  }
  const depleted = weeklyLanes.filter((l) => l.percentLeft !== null && l.percentLeft <= 0);
  const candidates = depleted.length > 0 ? depleted : weeklyLanes;
  let bestReset: string | null = null;
  for (const c of candidates) {
    if (!bestReset || (c.resetTime && c.resetTime < bestReset)) {
      bestReset = c.resetTime;
    }
  }
  let lowestPercent: number | null = null;
  for (const c of weeklyLanes) {
    if (c.percentLeft !== null && (lowestPercent === null || c.percentLeft < lowestPercent)) {
      lowestPercent = c.percentLeft;
    }
  }
  return {
    resetTime: bestReset ?? usage.resetTime,
    percentLeft: lowestPercent ?? usage.percentLeft,
  };
}

function sortValue(row: AntigravityProfileRow, key: SortKey): number | string {
  switch (key) {
    case 'account':
      return row.email.toLowerCase();
    case 'state':
      return row.state;
    case 'quota': {
      // an account with no recording yet has no reset time to sort by, so it
      // goes last: the ones you can come back to come first.
      if (!row.usage) return Number.POSITIVE_INFINITY;
      const weekly = getWeeklyUsage(row.usage);
      return weekly.resetTime ? Date.parse(weekly.resetTime) : Number.POSITIVE_INFINITY;
    }
    case 'updated':
      return row.updatedAt ? Date.parse(row.updatedAt) : Number.POSITIVE_INFINITY;
    case 'key':
      return row.tokenFingerprint ?? '';
  }
}

function sortRows(rows: AntigravityProfileRow[], sort: Sort): AntigravityProfileRow[] {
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

/** how long the access token has left, in the short form the facts strip can
 *  show without clipping. the access token is an hour of life; the refresh
 *  token behind it is what really matters, so "spent" is not a fault. */
function renewsIn(iso: string | null): string {
  if (!iso) return 'unknown';
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return 'unknown';
  const left = Math.round((at - Date.now()) / 1000);
  if (left <= 0) return 'spent';
  if (left < 90) return `renews in ${left}s`;
  const min = Math.round(left / 60);
  if (min < 60) return `renews in ${min}m`;
  return `renews in ${Math.round(min / 60)}h`;
}

function sameLocalDay(iso: string | null | undefined): boolean {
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

/** a row is tinted red when it is the account you are switched into right now,
 *  switched to today, or had live IDE usage recorded today -- so the pool shows
 *  at a glance which accounts have already had a turn. "today" compares
 *  calendar dates in LOCAL time -- "today" is the operator's today, not UTC's. */
function switchedRow(row: {
  isActive: boolean;
  switchedAt: string | null;
  usage: AntigravityRecordedUsage | null;
}): boolean {
  if (row.isActive) return true;
  return sameLocalDay(row.switchedAt) || sameLocalDay(row.usage?.recordedAt);
}

/** the recorded limit's refill as a plain DATE, in the operator's own clock.
 *
 * a date, not a countdown: the reset instant is a fact, it does not need to
 * tick, and "resets Nov 6, 08:59" answers the question it is asked (when can
 * I come back to this account) without the reader having to watch it. the
 * exact instant and the distance to it stay in the cell's tooltip.
 */
function quotaResetText(iso: string | null): string {
  if (!iso) return 'no reset time recorded';
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return 'no reset time recorded';
  const stamp = at.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  return at.getTime() <= Date.now() ? `reset ${stamp}` : `resets ${stamp}`;
}

/** the same instant with the distance to it, for the tooltip. */
function quotaResetTitle(iso: string | null): string | undefined {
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

/**
 * The quota that is known for this account: what was left of it, and when it
 * refills.
 *
 * The reading is taken at the moment the account leaves the ide, because the
 * quota lives in the RUNNING ide and nowhere else -- after the switch the
 * account is out of the ide and its quota cannot be read without signing back
 * in. so this column is the answer to "when can I come back to this account",
 * with no ide and no sign-in needed. a reading taken while the account is the
 * one signed in is kept too, because an account that leaves by a sign-out
 * inside the ide would otherwise lose its quota for good.
 *
 * and a limit that has NOT been drawn from yet has no quota to report: the
 * ide answers 100% and a refill date that moves with every read. so such a
 * reading is stored as the fact that it has not started, and the cell says
 * that instead of a number that would be wrong later.
 */
function RecordedQuota({ usage }: { usage: AntigravityRecordedUsage | null }): ReactNode {
  if (!usage) {
    return (
      <span
        className="dim"
        title="nothing has ever been read for this account: it has never been switched away from, and its quota was never read while it was live"
      >
        not recorded
      </span>
    );
  }

  const state = usage.state || 'spent';

  if (state !== 'spent') {
    const label = state === 'not-started' ? 'limit not started' : 'nothing spent yet';
    return (
      <span className="accounts-quota" title={[`read ${usage.recordedAt}`, usage.note ?? label].join('\n')}>
        <span className="dim">{label}</span>
        <span className="dim" title={usage.recordedAt}>
          read {savedAgo(usage.recordedAt)}
        </span>
      </span>
    );
  }

  const weekly = getWeeklyUsage(usage);
  const percent = weekly.percentLeft;
  const resetTime = weekly.resetTime;
  const kind = percent === null ? '' : percent <= 0 ? 'is-bad' : percent <= 25 ? 'is-warn' : 'is-ok';
  const title = [
    `recorded ${usage.recordedAt}`,
    usage.kind === 'live'
      ? 'read while this account was the one signed in'
      : 'read at the switch, before the ide was closed',
    percent === null ? 'no percentage reported' : `${percent}% left`,
    resetTime ? `the limit refills ${quotaResetTitle(resetTime)}` : 'no reset time reported',
    ...usage.lanes.map(
      (lane) =>
        `${lane.displayName}${lane.window ? ` [${lane.window}]` : ''}: ${lane.percentLeft === null ? 'no percentage' : `${lane.percentLeft}% left`}, resets ${
          lane.resetTime ?? 'no reset time reported'
        }`,
    ),
  ].join('\n');

  return (
    <span className="accounts-quota" title={title}>
      <span className={cx('usage-bar-percent', kind)}>
        {percent === null ? 'no percentage' : `${percent}% left`}
      </span>
      <span className="dim">{quotaResetText(resetTime)}</span>
      <span className="dim" title={usage.recordedAt}>
        read {savedAgo(usage.recordedAt)}
      </span>
    </span>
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

export default function AntigravityAccounts({ active }: { active: boolean }): ReactNode {
  const [state, setState] = useState<State>({ phase: 'loading' });
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [banner, setBanner] = useState<Banner | null>(null);
  const [sort, setSort] = useState<Sort>(readSort);
  // the quota card is behind a button on purpose: it can only be read out of
  // the RUNNING ide, so it is not part of the poll.
  const [usageOpen, setUsageOpen] = useState(false);

  useEffect(() => {
    writePosition(SORT_STORAGE_KEY, `${sort.key}:${sort.dir}`);
  }, [sort]);

  const pressSort = useCallback((key: SortKey): void => {
    setSort((current) =>
      current.key === key ? { key, dir: current.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' },
    );
  }, []);

  const load = useCallback(async (fresh = false): Promise<void> => {
    setBusy(true);
    try {
      setState({ phase: 'ready', data: await fetchAntigravityStatus(fresh) });
    } catch (err) {
      const e = err as RequestError;
      setState({ phase: 'error', message: e.message, hint: e.hint });
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void load(false);
    const timer = window.setInterval(() => void load(false), REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [active, load]);

  // every verb goes through the same shape: the helper's message is the
  // verdict, and the status is re-read afterwards whatever happened -- a
  // refused switch leaves the live credential untouched, and a successful one
  // re-banks whatever the app rewrote.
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
        void load(true);
      }
    },
    [load],
  );

  const onSwitch = useCallback(
    (row: AntigravityProfileRow): Promise<void> =>
      run(`switch to ${row.email}`, async () => {
        const result = await switchAntigravityAccount(row.email);
        // a switch that installed the credential but could not reopen the IDE is
        // not a silent success: the next launch starts on the new account, but
        // the user is looking at nothing right now.
        if (result.launchError) {
          return {
            ...result,
            ok: false,
            message: `${result.message} the credential was switched; reopen Antigravity by hand.`,
          };
        }
        return result;
      }),
    [run],
  );

  const onRenew = useCallback(
    (row: AntigravityProfileRow): Promise<void> =>
      run(`renew ${row.email}`, () => refreshAntigravityAccount(row.email)),
    [run],
  );

  const onBank = useCallback(
    (): Promise<void> => run('banked this sign-in', () => harvestAntigravityAccount()),
    [run],
  );

  const onOpen = useCallback(
    (): Promise<void> => run('opened Antigravity', () => openAntigravityApp()),
    [run],
  );

  if (state.phase === 'loading') return <p className="dim accounts-note">asking the antigravity helper…</p>;
  if (state.phase === 'error') {
    return (
      <div className="accounts-wrap">
        <Notice kind="bad" title={state.message} body={state.hint} />
        <button type="button" className="retry" onClick={() => void load(true)}>
          try again
        </button>
      </div>
    );
  }

  const { data } = state;
  const live = data.live;
  const chip = live.signedIn
    ? live.anonymous
      ? { label: 'unnamed sign-in', tone: 'is-warn' }
      : { label: 'signed in', tone: 'is-live' }
    : { label: 'signed out', tone: 'is-dead' };
  // a named sign-in no stored profile owns: the only missing step is banking
  // it (the helper re-banks it on its own the next time it reads the state).
  const unbanked = live.signedIn && !live.anonymous && !data.profiles.some((p) => p.email === live.email);
  const anonymous = live.signedIn && live.anonymous;
  const spent = data.profiles.filter((p) => p.expired).length;
  const sortColumn = SORT_COLUMNS.find((c) => c.key === sort.key) ?? SORT_COLUMNS[0];
  const rows = sortRows(data.profiles, sort);

  return (
    <div className="accounts-wrap">
      <div className="accounts-head">
        <span className={cx('accounts-chip', chip.tone)}>{chip.label}</span>
        <span className="accounts-title">antigravity accounts</span>
        <span className="accounts-sub">
          {data.counts.profiles} profile(s)
          {spent > 0 ? ` · ${spent} with a spent access token` : ''} ·{' '}
          {data.app.running ? `ide running (${data.app.ideProcesses ?? '?'} process(es))` : 'ide not running'}
          {data.app.version ? ` · ${data.app.version}` : ''}
        </span>
        <span className="grow" />
        {!data.app.running && (
          <button
            type="button"
            className="accounts-action"
            onClick={() => void onOpen()}
            disabled={pending !== null}
            title="start Antigravity. sign in inside it with the account you want in the pool, then press bank this sign-in"
          >
            {pending === 'opened Antigravity' ? 'opening…' : 'open Antigravity'}
          </button>
        )}
        {live.signedIn && !live.anonymous && (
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
        <button
          type="button"
          className="accounts-action"
          onClick={() => setUsageOpen((open) => !open)}
          disabled={pending !== null}
          title="read the quota the running Antigravity shows in its own Usage card: the shared limits, and every model with what is left of them and when they refill"
        >
          {usageOpen ? 'hide usage' : 'show usage'}
        </button>
        <LastUpdatedBadge checkedAt={data.checkedAt} loading={busy} />
        <button
          type="button"
          className="icon-btn"
          onClick={() => void load(true)}
          disabled={busy}
          title="re-run status-all now (this also re-banks a credential Antigravity rewrote)"
        >
          <RefreshIcon spinning={busy} />
          <span className="sr-only">refresh antigravity accounts</span>
        </button>
      </div>

      {/* the loud one: this page is inside an Electron host, so a switch closes
          the app the operator is reading it in. */}
      {INSIDE_ELECTRON && (
        <div className="accounts-banner is-warn" role="status">
          <strong>you are reading this inside an electron app</strong> — switching an account closes Antigravity and
          reopens it on the other account, which closes <em>this window</em> with it. banking a sign-in and renewing a
          token are safe here; switch from a browser instead.
        </div>
      )}

      {/* a credential that names no account has no key, and the helper refuses
          to invent one. */}
      {anonymous && (
        <div className="accounts-banner is-warn" role="status">
          <strong>this credential names no account</strong> — Antigravity is holding a credential with no address on it,
          so there is no key to file a profile under, and this panel never invents one. open Antigravity and sign in with
          a google account; once the credential names it, this panel offers &quot;bank this sign-in&quot;.
        </div>
      )}

      {unbanked && (
        <div className="accounts-banner is-warn" role="status">
          <strong>this sign-in is not banked yet</strong> — the credential says it is <code>{live.email}</code>, but no
          stored profile owns it, so switching away would lose it. press &quot;bank this sign-in&quot; to save it first.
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
            {live.signedIn ? (live.email ?? 'a credential that names no account') : 'nobody signed in'}
          </dd>
        </div>
        <div>
          <dt>live token</dt>
          <dd
            className={cx(live.expired && 'is-warn')}
            title={live.expiresAt ? `access token expires ${new Date(live.expiresAt).toLocaleString()}` : undefined}
          >
            {live.signedIn ? renewsIn(live.expiresAt) : '--'}
          </dd>
        </div>
        <div>
          <dt>account uid</dt>
          <dd title={live.sub ?? 'google account id, read when the credential was banked'}>
            {live.uidFingerprint ?? '--'}
          </dd>
        </div>
        <div>
          <dt>antigravity</dt>
          <dd className={cx(!data.app.running && 'is-warn')}>
            {data.app.running ? `running (${data.app.ideProcesses ?? '?'} process(es))` : 'not running'}
            {data.app.version ? ` · v${data.app.version}` : ''}
          </dd>
        </div>
        <div>
          <dt>credential</dt>
          <dd title={data.credentialTarget ?? undefined}>{data.credentialTarget ?? '--'}</dd>
        </div>
        <div>
          <dt>the ide thinks it is</dt>
          <dd title={data.appStorageFile ?? undefined}>{live.ideUsername ?? '--'}</dd>
        </div>
        <div>
          <dt>profiles live in</dt>
          <dd title={data.helper}>{data.accountRoot ?? '--'}</dd>
        </div>
      </dl>

      {/* the quota of the account the IDE is signed into right now. behind a
          button because it can only be read out of the running IDE. */}
      <AntigravityUsage open={usageOpen} />

      <div className="accounts-history-head">
        <span className="accounts-history-title">stored accounts</span>
        <span className="accounts-history-sub">
          {data.profiles.length === 0
            ? data.app.running
              ? 'nothing banked yet — sign in inside the running Antigravity, then "bank this sign-in"'
              : 'nothing banked yet — press "open Antigravity", sign in inside it, then "bank this sign-in"'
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
            {rows.map((row) => (
              <tr
                key={row.email}
                className={cx('accounts-row', STATE_TONE[row.state], switchedRow(row) && 'is-switched')}
                title={
                  row.isActive
                    ? 'the account you are switched into'
                    : switchedRow(row)
                      ? sameLocalDay(row.switchedAt)
                        ? 'switched to today'
                        : 'used today'
                      : undefined
                }
              >
                <td className="accounts-account">
                  <span className="accounts-email">{row.email}</span>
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
                    title={
                      row.state === 'stored-expired'
                        ? 'the access token has spent, but the refresh token behind it is still good — switching to this account makes Antigravity mint a fresh one'
                        : undefined
                    }
                  >
                    {row.state}
                  </span>
                </td>
                <td>
                  <RecordedQuota usage={row.usage} />
                </td>
                <td className="dim">{savedAgo(row.updatedAt ?? row.savedAt)}</td>
                <td className="accounts-mono" title={row.folder ?? '(no folder)'}>
                  {row.tokenFingerprint ?? '--'}
                </td>
                <td className="accounts-verbs">
                  <button
                    type="button"
                    className="accounts-verb"
                    onClick={() => void onSwitch(row)}
                    disabled={pending !== null || row.isLive}
                    title="close Antigravity, renew this credential, install it and reopen the IDE — the restart is the switch"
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
                        ? 'Antigravity owns this credential while it runs and rewrites it on its own schedule. close it first to renew from here'
                        : 'mint a fresh access token for this profile from its own refresh token (no sign-in needed)'
                    }
                  >
                    {pending === `renew ${row.email}` ? 'renewing…' : 'renew'}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <p className="accounts-note dim">
        Antigravity keeps the whole signed-in session in <em>one credential</em> in the windows credential manager
        (target <code>gemini:antigravity</code>) that its language server reads <em>once per launch</em> and rewrites
        whenever it refreshes, so switching closes the IDE, installs the target&apos;s credential and reopens it — the
        restart is the switch. two files travel with it: the scope id next to the credential and the account name the
        IDE shows. profiles are keyed by the address the credential itself carries, so the pool never guesses one.
        <br />
        <strong>a spent access token is not a dead credential:</strong> the access token lives one hour, the refresh
        token behind it lives for months. a yellow row still switches — Antigravity mints a fresh access token by
        itself the moment it starts on that account.
        <br />
        <strong>to add another account:</strong> open Antigravity → sign out of the current account → sign in with the
        next google account → come back here; press &quot;bank this sign-in&quot; within one poll. repeat for every
        account, then switch by pressing a row.
        <br />
        <strong>the quota column is a record, not a live reading:</strong> the quota lives in the{' '}
        <em>running</em> Antigravity and cannot be read for an account that is not signed in. so before a switch the
        helper reads the quota of the account you are leaving — what is left of it and when it refills — and writes that
        into that account&apos;s own profile. after that you know when to come back without opening the IDE or signing
        in again. a reading taken while an account is live is kept too, because an account that leaves by a sign-out
        inside the IDE would otherwise lose its quota for good.
        <br />
        <strong>a limit that has not been drawn from yet has no quota to report:</strong> until the account sends its
        first request the IDE answers 100% and a refill date that is really &quot;whenever it last computed it, plus
        the window length&quot; — so it moves with every read. such a reading is stored as the fact that the limit has
        not started, and the cell says that instead of a number that would be wrong later.
        <br />
        <strong>what a switch does not do:</strong> the google credential IS the account, so moving it makes the IDE{' '}
        <em>be</em> the other account — it does not make one account&apos;s existing conversations drivable from the
        other.
      </p>
    </div>
  );
}
