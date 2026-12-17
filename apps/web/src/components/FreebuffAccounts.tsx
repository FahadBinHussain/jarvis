import { useCallback, useEffect, useState, type ReactNode } from 'react';
import {
  fetchFreebuffStatus,
  switchFreebuffAccount,
  refreshFreebuffAccount,
  harvestFreebuffAccount,
  openFreebuffApp,
  RequestError,
  type FreebuffPayload,
  type FreebuffProfileRow,
  type FreebuffAllowance,
} from '../api';
import { cx } from '../cx';
import { readPosition, writePosition } from '../persist';
import Notice from './Notice';
import { RefreshIcon } from './icons';
import { LastUpdatedBadge } from './LastUpdatedBadge';

/**
 * Freebuff multi-account.
 *
 * the helper owns every rule -- freebuff.com\freebuff-account.ps1 knows where
 * Freebuff keeps its sign-in (the secure store: the chromium os_crypt blob
 * under auth/sha256("https://www.codebuff.com") in state.json.auth-secrets.json),
 * how to decrypt it, how to write another account into it and where the day's
 * allowance comes from. this panel only asks it what is true and presses the
 * verbs it exposes.
 *
 * the rule the UI has to state out loud: the WHOLE signed-in session is ONE
 * sign-in, and the app caches it and rewrites it whenever it refreshes, so
 * swapping it under a running app changes nothing. "switch" therefore closes
 * Freebuff, installs the target's sign-in (the secure store AND the cli's
 * credentials) and reopens the app. that restart IS the switch, not a caveat
 * after it. the hosted workspace follows: its web session is minted from the
 * sign-in that is installed, so the whole desktop becomes the other account.
 *
 * the second rule, because it is a real hazard: if you are reading this panel
 * INSIDE Freebuff, pressing switch closes the app this window lives in.
 *
 * and the third one, which is the good news: every account's allowance is read
 * with that account's OWN token, so the panel can say how many hours are left
 * on every banked account with the app closed. the pool reads in HOURS: one
 * hour of a session costs 5 freebucks.
 */

const REFRESH_MS = 10_000;

/** an Electron webview (Freebuff / VS Code) is hosting this page -- the loud
 *  case, because the switch verb closes the host itself. */
const INSIDE_ELECTRON = typeof navigator !== 'undefined' && /Electron/i.test(navigator.userAgent);

type State =
  | { phase: 'loading' }
  | { phase: 'error'; message: string; hint: string }
  | { phase: 'ready'; data: FreebuffPayload };

type Banner = { tone: 'sent' | 'bad'; title: string; body: string };

const STATE_TONE: Record<string, string> = {
  live: 'is-live',
  stored: 'is-stored',
};

const SORT_KEY = 'monitor:freebuff:sort';

type SortKey = 'email' | 'hours' | 'wallet' | 'updated';
type Sort = { key: SortKey; dir: 'asc' | 'desc' };

/** the columns, in the order the row renders them. a sortable column carries
 *  its sort key; the others are read-only and get a plain header. the list and
 *  the row have to stay in step -- a header that does not line up with its
 *  cell is a table that lies about its own data.
 *
 *  the sort key of a read-only column is null and NEVER undefined: a column
 *  with no sort key would otherwise match a persisted sort of "no key at
 *  all", and the header would claim the table is sorted by a column that
 *  cannot be sorted. */
const COLUMNS: { label: string; sortKey: SortKey | null }[] = [
  { label: 'account', sortKey: 'email' },
  { label: 'state', sortKey: null },
  { label: 'hours left', sortKey: 'hours' },
  { label: 'wallet', sortKey: 'wallet' },
  { label: 'tier + country', sortKey: null },
  { label: 'updated', sortKey: 'updated' },
  { label: 'token', sortKey: null },
];

/** the keys a sort may name -- the columns that can actually be sorted. */
const SORT_KEYS: SortKey[] = ['email', 'hours', 'wallet', 'updated'];

function readSort(): Sort {
  const raw = readPosition(SORT_KEY);
  const parsed = raw ? (JSON.parse(raw) as Partial<Sort>) : null;
  const key = parsed?.key && SORT_KEYS.includes(parsed.key) ? parsed.key : 'email';
  return { key, dir: parsed?.dir === 'desc' ? 'desc' : 'asc' };
}

function hoursOf(row: FreebuffProfileRow): number | null {
  return row.usage?.hoursLeft ?? null;
}

function compareRows(a: FreebuffProfileRow, b: FreebuffProfileRow, sort: Sort): number {
  const factor = sort.dir === 'asc' ? 1 : -1;
  let cmp = 0;
  switch (sort.key) {
    case 'hours': {
      const left = hoursOf(a);
      const right = hoursOf(b);
      if (left === null && right === null) cmp = 0;
      else if (left === null) cmp = 1;
      else if (right === null) cmp = -1;
      else cmp = left - right;
      break;
    }
    case 'wallet': {
      const left = a.usage?.wallet.balance ?? null;
      const right = b.usage?.wallet.balance ?? null;
      if (left === null && right === null) cmp = 0;
      else if (left === null) cmp = 1;
      else if (right === null) cmp = -1;
      else cmp = left - right;
      break;
    }
    case 'updated': {
      const left = Date.parse(a.updatedAt ?? a.savedAt ?? '') || 0;
      const right = Date.parse(b.updatedAt ?? b.savedAt ?? '') || 0;
      cmp = left - right;
      break;
    }
    default:
      cmp = a.email.localeCompare(b.email);
  }
  // the email breaks every tie, so the 10s poll cannot reshuffle equal rows
  return cmp === 0 ? a.email.localeCompare(b.email) : cmp * factor;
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
  if (!iso) return 'never read';
  return ago(Math.round((Date.now() - Date.parse(iso)) / 1000));
}

/** the day's pool resets at a fixed instant, so it is drawn as a DATE and not
 *  as a ticking countdown: "resets Nov 6, 06:00 PM" answers "when can I come
 *  back to this account" without the reader having to watch it. */
function resetText(iso: string | null): string {
  if (!iso) return 'no reset time reported';
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return 'no reset time reported';
  const stamp = at.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  return at.getTime() <= Date.now() ? `reset ${stamp}` : `resets ${stamp}`;
}

function resetTitle(iso: string | null): string | undefined {
  if (!iso) return undefined;
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return iso;
  const seconds = Math.round((at - Date.now()) / 1000);
  const distance =
    seconds <= 0
      ? 'already past'
      : seconds < 90
        ? `in ${seconds}s`
        : seconds < 90 * 60
          ? `in ${Math.round(seconds / 60)}m`
          : `in ${Math.round(seconds / 3600)}h`;
  return `${iso} (${distance})`;
}

/** the day's pool of one account, as the server last reported it. */
function AllowanceCell({ usage }: { usage: FreebuffAllowance | null }): ReactNode {
  if (!usage) {
    return (
      <span className="dim" title="this account has never been read: its allowance is read with its own token, so press re-read">
        not read
      </span>
    );
  }

  const hours = usage.hoursLeft;
  const tone = hours === null ? '' : hours <= 0 ? 'is-bad' : hours <= 1 ? 'is-warn' : 'is-ok';
  const title = [
    `read ${usage.recordedAt}`,
    hours === null ? 'no hours reported' : `${hours} hours left today`,
    usage.daily.limit === null ? null : `the day's pool is ${usage.hoursLimit ?? '?'} hours`,
    usage.daily.spent === null ? null : `${usage.daily.spent} freebucks spent`,
    resetTitle(usage.daily.resetAt),
    usage.daily.resetTimeZone ? `the server's day ends in ${usage.daily.resetTimeZone}` : null,
  ]
    .filter((line): line is string => Boolean(line))
    .join('\n');

  return (
    <span className="accounts-quota" title={title}>
      <span className={cx('usage-bar-percent', tone)}>{hours === null ? 'no hours' : `${hours} h left`}</span>
      <span className="dim">{resetText(usage.daily.resetAt)}</span>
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
  column: { key: SortKey; label: string };
  sort: Sort;
  onPress: (key: SortKey) => void;
}): ReactNode {
  const active = sort.key === column.key;
  return (
    <th aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
      <button type="button" className="accounts-sort" onClick={() => onPress(column.key)}>
        {column.label}
        <span className={cx('accounts-caret', active && `is-${sort.dir}`)} aria-hidden="true">
          {active ? (sort.dir === 'asc' ? '▲' : '▼') : '↕'}
        </span>
      </button>
    </th>
  );
}

export default function FreebuffAccounts({ active }: { active: boolean }): ReactNode {
  const [state, setState] = useState<State>({ phase: 'loading' });
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [banner, setBanner] = useState<Banner | null>(null);
  const [sort, setSort] = useState<Sort>(readSort);

  const load = useCallback(async (): Promise<void> => {
    setBusy(true);
    try {
      setState({ phase: 'ready', data: await fetchFreebuffStatus() });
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
    const timer = setInterval(() => {
      if (active && pending === null) void load();
    }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [active, load, pending]);

  const pressSort = useCallback((key: SortKey) => {
    setSort((current) => {
      const next = { key, dir: current.key === key && current.dir === 'asc' ? 'desc' : 'asc' } as Sort;
      writePosition(SORT_KEY, JSON.stringify(next));
      return next;
    });
  }, []);

  const run = useCallback(
    async (label: string, action: () => Promise<{ ok: boolean; message: string }>): Promise<void> => {
      setPending(label);
      setBanner(null);
      try {
        const result = await action();
        setBanner({ tone: result.ok ? 'sent' : 'bad', title: label, body: result.message });
        await load();
      } catch (err) {
        const e = err as RequestError;
        setBanner({ tone: 'bad', title: label, body: `${e.message} — ${e.hint}` });
      } finally {
        setPending(null);
      }
    },
    [load],
  );

  const onSwitch = useCallback(
    (row: FreebuffProfileRow): Promise<void> =>
      run(`switch to ${row.email}`, async () => {
        const result = await switchFreebuffAccount(row.email);
        // a switch that installed the sign-in but could not reopen the app is
        // not a silent success: the next launch starts on the new account, but
        // the user is looking at nothing right now.
        if (!result.restarted && result.liveUpdated) {
          return {
            ...result,
            ok: false,
            message: `${result.message} the sign-in was switched; reopen Freebuff by hand.`,
          };
        }
        return result;
      }),
    [run],
  );

  const onRefresh = useCallback(
    (row: FreebuffProfileRow): Promise<void> =>
      run(`re-read ${row.email}`, () => refreshFreebuffAccount(row.email)),
    [run],
  );

  const onBank = useCallback(
    (): Promise<void> => run('banked this sign-in', () => harvestFreebuffAccount()),
    [run],
  );

  const onOpen = useCallback(
    (): Promise<void> => run('opened Freebuff', () => openFreebuffApp()),
    [run],
  );

  if (state.phase === 'loading') return <p className="dim accounts-note">asking the freebuff helper…</p>;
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
    ? { label: 'signed in', tone: 'is-live' }
    : { label: 'signed out', tone: 'is-dead' };
  const unbanked = live.signedIn && !data.profiles.some((p) => p.email === live.email);
  const sortColumn = COLUMNS.find((c) => c.sortKey === sort.key) ?? { label: 'account' };
  const rows = [...data.profiles].sort((a, b) => compareRows(a, b, sort));

  return (
    <div className="accounts-wrap">
      <div className="accounts-head">
        <span className={cx('accounts-chip', chip.tone)}>{chip.label}</span>
        <span className="accounts-title">freebuff accounts</span>
        <span className="accounts-sub">
          {data.counts.profiles} profile(s) ·{' '}
          {data.app.running ? `app running (${data.app.processes ?? '?'} process(es))` : 'app not running'}
          {data.app.version ? ` · v${data.app.version}` : ''}
        </span>
        <span className="grow" />
        {!data.app.running && (
          <button
            type="button"
            className="accounts-action"
            onClick={() => void onOpen()}
            disabled={pending !== null}
            title="start Freebuff. sign in inside it with the account you want in the pool, then press bank this sign-in"
          >
            {pending === 'opened Freebuff' ? 'opening…' : 'open Freebuff'}
          </button>
        )}
        {live.signedIn && (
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
          title="re-run status-all now"
        >
          <RefreshIcon spinning={busy} />
          <span className="sr-only">refresh freebuff accounts</span>
        </button>
      </div>

      {/* the loud one: this page is inside an Electron host, so a switch closes
          the app the operator is reading it in. */}
      {INSIDE_ELECTRON && (
        <div className="accounts-banner is-warn" role="status">
          <strong>you are reading this inside an electron app</strong> — switching an account closes Freebuff and reopens
          it on the other account, which closes <em>this window</em> with it. banking a sign-in and re-reading an
          allowance are safe here; switch from a browser instead.
        </div>
      )}

      {banner && (
        <div className={cx('accounts-banner', banner.tone === 'sent' ? 'is-sent' : 'is-bad')} role="status">
          <strong>{banner.title}</strong> — {banner.body}
        </div>
      )}

      {unbanked && (
        <div className="accounts-banner is-warn" role="status">
          <strong>{live.email} is signed in but not banked</strong> — press <em>bank this sign-in</em> and the panel can
          switch back to it later.
        </div>
      )}

      <dl className="accounts-facts">
        <div>
          <dt>live account</dt>
          <dd>{live.email ?? '--'}</dd>
        </div>
        <div>
          <dt>the sign-in lives in</dt>
          <dd title={data.secureStore ?? undefined}>{data.secureStore ?? '--'}</dd>
        </div>
        <div>
          <dt>the cli copy</dt>
          <dd title={data.cliPath ?? undefined}>{data.cliPath ?? '--'}</dd>
        </div>
        <div>
          <dt>profiles live in</dt>
          <dd title={data.helper}>{data.accountRoot ?? '--'}</dd>
        </div>
      </dl>

      <div className="accounts-history-head">
        <span className="accounts-history-title">banked accounts</span>
        <span className="accounts-history-sub">
          {data.profiles.length === 0
            ? data.app.running
              ? 'nothing banked yet — sign in inside the running Freebuff, then "bank this sign-in"'
              : 'nothing banked yet — press "open Freebuff", sign in inside it, then "bank this sign-in"'
            : `${data.profiles.length} account(s) · press a row to switch · sorted by ${sortColumn.label} ${
                sort.dir === 'asc' ? '↑' : '↓'
              }`}
        </span>
      </div>

      {data.profiles.length > 0 && (
        <table className="accounts-table">
          <thead>
            <tr>
              {COLUMNS.map((column) =>
                column.sortKey ? (
                  <SortHeader
                    key={column.label}
                    column={{ key: column.sortKey, label: column.label }}
                    sort={sort}
                    onPress={pressSort}
                  />
                ) : (
                  <th key={column.label}>{column.label}</th>
                ),
              )}
              <th aria-label="actions" />
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.email} className={cx('accounts-row', STATE_TONE[row.state] ?? 'is-stored')}>
                <td className="accounts-account">
                  <span className="accounts-email">{row.email}</span>
                  {row.name && <span className="accounts-flag">{row.name}</span>}
                  {/* the state column next to this cell already says which
                      account is live -- a second "live" badge beside it would
                      say the same thing twice. */}
                </td>
                <td>
                  <span className={cx('accounts-state', STATE_TONE[row.state] ?? 'is-stored')}>{row.state}</span>
                </td>
                <td>
                  <AllowanceCell usage={row.usage} />
                </td>
                <td className="dim">{row.usage?.wallet.balance ?? '--'}</td>
                <td className="dim">
                  {row.usage?.accessTier ?? '--'}
                  {row.usage?.countryCode ? ` · ${row.usage.countryCode}` : ''}
                </td>
                <td className="dim">{savedAgo(row.updatedAt ?? row.savedAt)}</td>
                <td className="accounts-mono">{row.tokenFingerprint ?? '--'}</td>
                <td className="accounts-verbs">
                  <button
                    type="button"
                    className="accounts-verb"
                    onClick={() => void onSwitch(row)}
                    disabled={pending !== null || row.state === 'live'}
                    title="close Freebuff, install this sign-in in the secure store and in the cli, and reopen the app — the restart is the switch"
                  >
                    {pending === `switch to ${row.email}` ? 'switching…' : row.state === 'live' ? 'this one' : 'switch'}
                  </button>
                  <button
                    type="button"
                    className="accounts-verb"
                    onClick={() => void onRefresh(row)}
                    disabled={pending !== null}
                    title="re-read this account's own allowance — its token travels with it, so the app does not have to be running"
                  >
                    {pending === `re-read ${row.email}` ? 'reading…' : 're-read'}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <p className="accounts-note">
        <strong>the whole signed-in session is ONE sign-in</strong> and Freebuff keeps it in its own secure store
        (the chromium os_crypt blob under <code>auth/sha256(&quot;https://www.codebuff.com&quot;)</code> in{' '}
        <code>state.json.auth-secrets.json</code>, with the key wrapped by DPAPI in <code>Local State</code>). the app
        caches that sign-in and rewrites it whenever it refreshes, so swapping it under a running app changes nothing —
        which is why a switch closes Freebuff, installs the target's sign-in (the secure store AND the cli&apos;s copy at{' '}
        <code>~/.config/manicode/credentials.json</code>) and reopens the app. the hosted workspace follows: its web
        session is minted from the sign-in that is installed, so the whole desktop becomes the other account.
        <br />
        <strong>every account&apos;s allowance is read with its own token</strong> —{' '}
        <code>GET https://www.codebuff.com/api/v1/freebuff/session</code> with that account&apos;s bearer token — so the
        panel knows how many hours are left on every banked account even with the app closed. the pool reads in{' '}
        <strong>hours</strong>: one hour of a session costs 5 freebucks, and the day&apos;s pool (
        <code>freebucks.daily</code>) is the server&apos;s own limit, plus the streak bonus.
        <br />
        <strong>what a switch does not do:</strong> the sign-in is the account. moving it makes the app{' '}
        <em>be</em> the other account; it does not move one account&apos;s chats to the other.
      </p>
    </div>
  );
}
