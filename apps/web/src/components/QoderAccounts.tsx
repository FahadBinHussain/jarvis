import { useCallback, useEffect, useState, type ReactNode } from 'react';
import {
  fetchQoderStatus,
  fetchQoderCheckin,
  switchQoderAccount,
  refreshQoderAccount,
  harvestQoderAccount,
  openQoderApp,
  claimQoderCheckin,
  RequestError,
  type QoderPayload,
  type QoderProfileRow,
  type QoderAccountRow,
  type QoderCheckinPayload,
  type QoderCheckinRow,
} from '../api';
import { cx } from '../cx';
import { readPosition, writePosition } from '../persist';
import Notice from './Notice';
import QoderDailyCredits from './QoderDailyCredits';
import { useLiveSync } from '../hooks/useLiveSync';
import { LastUpdatedBadge } from './LastUpdatedBadge';

/**
 * Qoder multi-account.
 *
 * the helper owns every rule -- qoder.com\qoder-account.ps1 knows where Qoder
 * keeps its sign-in (the vs code secret store: the chromium os_crypt blob under
 * secret://aicoding.auth.userInfo in state.vscdb, with the key wrapped by DPAPI
 * in Local State), how to decrypt it, how to write another account into it and
 * where the credits come from. this panel only asks it what is true and
 * presses the verbs it exposes.
 *
 * the rule the UI has to state out loud: the WHOLE signed-in session is ONE
 * sign-in, and the ide holds the state database open while it runs, so
 * swapping it under a running ide changes nothing. "switch" therefore closes
 * Qoder, writes the target's three secret rows and reopens the ide. that
 * restart IS the switch, not a caveat after it.
 *
 * the second rule, because it is a real hazard: if you are reading this panel
 * INSIDE Qoder, pressing switch closes the app this window lives in.
 *
 * and the third one, which is the honest limit: the credits on screen are read
 * LIVE from the quota api, asked with the device token the pool banks, so a
 * banked account gets a real reading too. the ide's own stored row is only a
 * snapshot it writes when it runs -- it goes stale, and a stale row says zero
 * for an account that holds credits.
 */

const REFRESH_MS = 10_000;

/** an Electron webview (Qoder / VS Code) is hosting this page -- the loud
 *  case, because the switch verb closes the host itself. */
const INSIDE_ELECTRON = typeof navigator !== 'undefined' && /Electron/i.test(navigator.userAgent);

type State =
  | { phase: 'loading' }
  | { phase: 'error'; message: string; hint: string }
  | { phase: 'ready'; data: QoderPayload };

type Banner = { tone: 'sent' | 'bad'; title: string; body: string };

const STATE_TONE: Record<string, string> = {
  live: 'is-live',
  stored: 'is-stored',
};

const SORT_KEY = 'monitor:qoder:sort';

type SortKey = 'email' | 'credits' | 'updated';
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
  { label: 'check-in', sortKey: null },
  { label: 'credits left', sortKey: 'credits' },
  { label: 'tier', sortKey: null },
  { label: 'quota', sortKey: null },
  { label: 'updated', sortKey: 'updated' },
  { label: 'token', sortKey: null },
];

/** the keys a sort may name -- the columns that can actually be sorted. */
const SORT_KEYS: SortKey[] = ['email', 'credits', 'updated'];

function readSort(): Sort {
  const raw = readPosition(SORT_KEY);
  const parsed = raw ? (JSON.parse(raw) as Partial<Sort>) : null;
  const key = parsed?.key && SORT_KEYS.includes(parsed.key) ? parsed.key : 'email';
  return { key, dir: parsed?.dir === 'desc' ? 'desc' : 'asc' };
}

function creditsOf(row: QoderAccountRow): number | null {
  return row.credits?.remaining ?? null;
}

function compareRows(a: QoderProfileRow, b: QoderProfileRow, sort: Sort): number {
  const factor = sort.dir === 'asc' ? 1 : -1;
  let cmp = 0;
  switch (sort.key) {
    case 'credits': {
      const left = creditsOf(a);
      const right = creditsOf(b);
      if (left === null && right === null) cmp = 0;
      else if (left === null) cmp = 1;
      else if (right === null) cmp = -1;
      else cmp = left - right;
      break;
    }
    case 'updated': {
      const left = Date.parse(a.recordedAt ?? a.savedAt ?? '') || 0;
      const right = Date.parse(b.recordedAt ?? b.savedAt ?? '') || 0;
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

function expiresText(iso: string | null): string | undefined {
  if (!iso) return undefined;
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  return at.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/** the credit pool of one account. the numbers are the LIVE ones when the
 *  quota api answered (they are in `creditSource`), and the ide's stored row
 *  otherwise -- which is a snapshot, and says so in the tooltip. */
function CreditsCell({ account }: { account: QoderAccountRow }): ReactNode {
  const remaining = creditsOf(account);
  const unit = account.credits?.unit ?? 'credits';
  const tone = remaining === null ? '' : remaining <= 0 ? 'is-bad' : remaining <= 5 ? 'is-warn' : 'is-ok';
  const title = [
    account.creditSource ?? 'the ide store row (a snapshot -- it can be stale)',
    `read ${account.recordedAt ?? 'never'}`,
    remaining === null ? 'no credits reported' : `${remaining} ${unit} left`,
    account.credits?.total === null || account.credits?.total === undefined
      ? null
      : `the pool is ${account.credits.total} ${unit}`,
    account.credits?.used === null || account.credits?.used === undefined
      ? null
      : `${account.credits.used} ${unit} used`,
    account.totalUsagePercentage === null ? null : `${account.totalUsagePercentage}% of the pool used`,
    account.creditError ? `the live reading failed: ${account.creditError}` : null,
    account.expiresAt ? `the sign-in expires ${expiresText(account.expiresAt)}` : null,
  ]
    .filter((line): line is string => Boolean(line))
    .join('\n');

  return (
    <span className="accounts-quota" title={title}>
      <span className={cx('usage-bar-percent', tone)}>
        {remaining === null ? 'no credits' : `${remaining} ${unit} left`}
      </span>
      {account.credits?.percentage !== null && account.credits?.percentage !== undefined && (
        <span className="dim">{account.credits.percentage}% of the pool</span>
      )}
      <span className="dim" title={account.recordedAt ?? undefined}>
        read {savedAgo(account.recordedAt)}
      </span>
    </span>
  );
}

/**
 * The daily credit of one account.
 *
 * The campaigns api answers the device token the pool banks, so this IS
 * readable for an account that is not the live one -- the one Qoder number
 * that is. 'no daily offer' is a normal state, not an alarm: qoder does not
 * run a daily grant for every account.
 */
function CheckinCell({
  row,
  onClaim,
  pending,
}: {
  row: QoderCheckinRow | undefined;
  onClaim: (email: string) => void;
  pending: string | null;
}): ReactNode {
  if (!row) {
    return <span className="dim">--</span>;
  }
  if (row.error) {
    return (
      <span className="accounts-state is-dead" title={row.error}>
        unreadable
      </span>
    );
  }
  if (row.status === 'claimable') {
    return (
      <span className="accounts-checkin-cell">
        <span className="accounts-state is-live" title={row.detail ?? undefined}>
          ready to claim{row.benefit ? ` · ${row.benefit} credits` : ''}
        </span>
        <button
          type="button"
          className="accounts-verb is-claim"
          onClick={() => onClaim(row.email)}
          disabled={pending !== null}
          title="claim today's credits for this account"
        >
          {pending === `claim ${row.email}` ? 'claiming…' : 'claim'}
        </button>
      </span>
    );
  }
  if (row.status === 'claimed') {
    return (
      <span className="accounts-state is-stored" title={row.detail ?? undefined}>
        claimed today
      </span>
    );
  }
  // "no offer" is not "all done". the account may hold credits and simply have
  // nothing claimable -- and the window says which of the two it is.
  const credits = row.credits;
  const title = [
    row.detail ?? undefined,
    credits?.remaining !== null && credits?.remaining !== undefined
      ? `${credits.remaining} ${credits.unit ?? 'credits'} left`
      : null,
  ]
    .filter((line): line is string => Boolean(line))
    .join('\n');
  return (
    <span className="dim" title={title}>
      {row.dailyWindow && !row.dailyWindow.open ? 'the window is shut' : 'no offer right now'}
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

export default function QoderAccounts({ active }: { active: boolean }): ReactNode {
  const [state, setState] = useState<State>({ phase: 'loading' });
  const [checkin, setCheckin] = useState<QoderCheckinPayload | null>(null);
  const [checkinError, setCheckinError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [banner, setBanner] = useState<Banner | null>(null);
  const [sort, setSort] = useState<Sort>(readSort);

  const load = useCallback(async (): Promise<void> => {
    setBusy(true);
    try {
      setState({ phase: 'ready', data: await fetchQoderStatus() });
    } catch (err) {
      const e = err as RequestError;
      setState({ phase: 'error', message: e.message, hint: e.hint });
    } finally {
      setBusy(false);
    }
    // the daily credit is a second reading. it must not take the whole panel
    // down with it: a refusal here is a row that says "unreadable".
    try {
      setCheckin(await fetchQoderCheckin());
      setCheckinError(null);
    } catch (err) {
      const e = err as RequestError;
      setCheckinError(e.message);
    }
  }, []);

  useLiveSync(
    ['qoder'],
    () => {
      if (active && pending === null) void load();
    },
    0,
  );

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
    (row: QoderProfileRow): Promise<void> =>
      run(`switch to ${row.email}`, () => switchQoderAccount(row.email)),
    [run],
  );

  const onRefresh = useCallback(
    (row: QoderProfileRow): Promise<void> =>
      run(`re-read ${row.email}`, () => refreshQoderAccount(row.email)),
    [run],
  );

  const onBank = useCallback(
    (): Promise<void> => run('banked this sign-in', () => harvestQoderAccount()),
    [run],
  );

  const onOpen = useCallback(
    (): Promise<void> => run('opened Qoder', () => openQoderApp()),
    [run],
  );

  const onClaim = useCallback(
    (email: string): Promise<void> => run(`claim ${email}`, () => claimQoderCheckin(email)),
    [run],
  );

  if (state.phase === 'loading') return <p className="dim accounts-note">asking the qoder helper…</p>;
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

  // the LIVE credit balance wins over the stored snapshot. the quota api
  // answers the device token the pool banks, so every account gets a live
  // reading -- and the stored row is only a snapshot the ide wrote the last
  // time it ran.
  const liveCreditsByEmail = new Map(
    (checkin?.rows ?? [])
      .filter((row) => row.credits)
      .map((row) => [row.email, row.credits as NonNullable<typeof row.credits>]),
  );
  const rows = [...data.profiles]
    .map((profile) => {
      const live = liveCreditsByEmail.get(profile.email);
      if (!live) return profile;
      return {
        ...profile,
        credits: {
          total: live.total,
          used: live.used,
          remaining: live.remaining,
          percentage: live.percentage,
          unit: live.unit,
        },
        creditSource: live.source,
        creditError: null,
        isQuotaExceeded: live.isQuotaExceeded,
        recordedAt: live.readAt ?? profile.recordedAt,
      };
    })
    .sort((a, b) => compareRows(a, b, sort));

  // the credit pool of the whole pool, the way the minimax tab shows it. an
  // account whose credits could not be read is counted out loud instead of
  // being quietly left out of the sum.
  const poolNumbers = rows
    .map((p) => p.credits?.remaining)
    .filter((n): n is number => typeof n === 'number' && Number.isFinite(n));
  const poolUnreadable = rows.length - poolNumbers.length;
  const poolTotal = poolNumbers.length > 0 ? poolNumbers.reduce((a, b) => a + b, 0) : null;
  const liveCount = liveCreditsByEmail.size;
  const poolTitle = `${poolNumbers.length} account(s) read · ${poolUnreadable} unreadable · ${liveCount} read live from the quota api`;

  const checkinByEmail = new Map((checkin?.rows ?? []).map((row) => [row.email, row]));

  // the live credit balance of every account the quota api answered for.
  const liveRemaining = (checkin?.rows ?? [])
    .map((row) => row.credits?.remaining)
    .filter((n): n is number => typeof n === 'number' && Number.isFinite(n));
  const liveCreditsTotal = liveRemaining.length > 0 ? liveRemaining.reduce((a, b) => a + b, 0) : null;
  // the live account's own balance: the number the ide itself shows.
  const liveCreditsRemaining =
    (checkin?.rows ?? []).find((row) => row.email === live.email)?.credits?.remaining ?? null;
  const dailyWindow = (checkin?.rows ?? []).find((row) => row.dailyWindow)?.dailyWindow ?? null;

  return (
    <div className="accounts-wrap">
      <div className="accounts-head">
        <span className={cx('accounts-chip', chip.tone)}>{chip.label}</span>
        <span className="accounts-title">qoder accounts</span>
        <span className="accounts-sub">
          {data.counts.profiles} profile(s) ·{' '}
          {data.app.running ? `ide running (${data.app.processes ?? '?'} process(es))` : 'ide not running'}
        </span>
        <span className="grow" />
        {!data.app.running && (
          <button
            type="button"
            className="accounts-action"
            onClick={() => void onOpen()}
            disabled={pending !== null}
            title="start Qoder. sign in inside it with the account you want in the pool, then press bank this sign-in"
          >
            {pending === 'opened Qoder' ? 'opening…' : 'open Qoder'}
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
      </div>

      {/* the loud one: this page is inside an Electron host, so a switch closes
          the app the operator is reading it in. */}
      {INSIDE_ELECTRON && (
        <div className="accounts-banner is-warn" role="status">
          <strong>you are reading this inside an electron app</strong> — switching an account closes Qoder and reopens
          it on the other account, which closes <em>this window</em> with it. banking a sign-in and re-reading the live
          account are safe here; switch from a browser instead.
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

      <QoderDailyCredits
        checkin={checkin}
        checkinError={checkinError}
        onCheckinChange={(updater) => setCheckin(updater)}
        onAfterClaimAll={() => void load()}
      />

      <dl className="accounts-facts">
        <div>
          <dt>live account</dt>
          <dd title={live.source ?? undefined}>
            {live.email ?? '--'}
            {liveCreditsRemaining !== null ? ` · ${liveCreditsRemaining} credits left` : ''}
          </dd>
        </div>
        <div>
          <dt>the credit pool</dt>
          <dd title={poolTitle}>
            {poolTotal === null ? 'could not be read' : `${poolTotal} credits left`}
            {poolUnreadable > 0 ? ` · ${poolUnreadable} account(s) unreadable` : ''}
          </dd>
        </div>
        <div>
          <dt>today&apos;s daily credit</dt>
          <dd title="the credits the accounts hold, read live from the quota api">
            {checkinError
              ? `unreadable: ${checkinError}`
              : checkin
                ? `${liveCreditsTotal === null ? 'credits unreadable' : `${liveCreditsTotal} credits left`} · ${checkin.counts.claimable} ready to claim · ${checkin.counts.claimed} claimed · ${checkin.counts.none} without an offer`
                : 'reading…'}
          </dd>
        </div>
        <div>
          <dt>the claim window</dt>
          <dd title="qoder opens the daily claim window at 10:00 (UTC+8) and closes it just before 10:00 the next day">
            {!dailyWindow
              ? '--'
              : dailyWindow.open
                ? 'open now'
                : `shut -- it opens at 10:00 (${dailyWindow.zone ?? 'UTC+8'})`}
          </dd>
        </div>
        <div>
          <dt>the sign-in lives in</dt>
          <dd title={data.secureStore ?? undefined}>{data.secureStore ?? '--'}</dd>
        </div>
        <div>
          <dt>its key lives in</dt>
          <dd title={data.localState ?? undefined}>{data.localState ?? '--'}</dd>
        </div>
        <div>
          <dt>profiles live in</dt>
          <dd title={data.helper}>{data.poolRoot ?? '--'}</dd>
        </div>
      </dl>

      <div className="accounts-history-head">
        <span className="accounts-history-title">banked accounts</span>
        <span className="accounts-history-sub">
          {data.profiles.length === 0
            ? data.app.running
              ? 'nothing banked yet — sign in inside the running Qoder, then "bank this sign-in"'
              : 'nothing banked yet — press "open Qoder", sign in inside it, then "bank this sign-in"'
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
                </td>
                <td>
                  <span className={cx('accounts-state', STATE_TONE[row.state] ?? 'is-stored')}>{row.state}</span>
                </td>
                <td>
                  <CheckinCell row={checkinByEmail.get(row.email)} onClaim={onClaim} pending={pending} />
                </td>
                <td>
                  <CreditsCell account={row} />
                </td>
                <td className="dim">{row.tier ?? '--'}</td>
                <td className="dim">
                  {row.isQuotaExceeded
                    ? 'exhausted'
                    : row.credits?.percentage !== null && row.credits?.percentage !== undefined
                      ? `${row.credits.percentage}% used`
                      : `${row.totalUsagePercentage ?? 0}% used`}
                </td>
                <td className="dim">{savedAgo(row.recordedAt ?? row.savedAt)}</td>
                <td className="accounts-mono">{row.tokenFingerprint ?? '--'}</td>
                <td className="accounts-verbs">
                  <button
                    type="button"
                    className="accounts-verb"
                    onClick={() => void onSwitch(row)}
                    disabled={pending !== null || row.state === 'live'}
                    title="close Qoder, write this account's three secret rows into the state database, and reopen the ide — the restart is the switch"
                  >
                    {pending === `switch to ${row.email}` ? 'switching…' : row.state === 'live' ? 'this one' : 'switch'}
                  </button>
                  <button
                    type="button"
                    className="accounts-verb"
                    onClick={() => void onRefresh(row)}
                    disabled={pending !== null}
                    title="re-read this account out of the secure store — the store only holds the account the ide is signed in as, so a re-read needs a switch first"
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
        <strong>the whole signed-in session is ONE sign-in</strong>, and qoder keeps it in one of <em>two</em> layouts:
        the older vs code fork keeps it as three <code>secret://aicoding.auth.*</code> rows in{' '}
        <code>state.vscdb</code> (key wrapped by DPAPI in <code>Local State</code>), while the build that runs today keeps
        the whole thing in one <code>auth.v1.dat</code> os_crypt blob under <code>%APPDATA%\com.qoder.app.stable</code>. the
        running ide names its own data directory, and the helper reads <em>that</em> one — because <strong>the api
        answers per credential</strong>: a token from the other store does not fail, it answers with that account&apos;s
        frozen balance. reading the wrong store is how the panel once showed one account&apos;s credits while the user sat
        in front of another. two more rows ride along in the fork layout — <code>secret://aicoding.auth.userPlan</code>{' '}
        (the tier) and <code>secret://aicoding.auth.creditUsage</code> (the credits). the ide holds its database open
        while it runs, so a switch closes Qoder, writes the target&apos;s sign-in and reopens the ide. the restart IS the
        switch.
        <br />
        <strong>the credits on screen are read LIVE</strong> from the quota api (
        <code>https://openapi.qoder.sh/api/v2/quota/usage</code>), asked with the <em>device token</em> the pool banks —
        so every banked account gets a real reading, not only the one the ide is signed in as. the ide&apos;s own row is
        a snapshot it writes when it runs: it goes stale, and a stale row says zero for an account that holds credits.
        that is why the quota api, and not the store, is the source of the numbers above.
        <br />
        <strong>the daily gift and the balance are two different things.</strong> qoder grants 100 credits a day, claimed
        by hand inside the desktop app, and the reward lands in the account&apos;s add-on credits (the resource
        package). the balance above is that credit pool; the <em>check-in</em> column is the claimable offer — the
        campaigns api lists a <code>CLAIM_BENEFIT</code> campaign while its window is open (10:00 to 10:00, UTC+8).
        no offer in that list is a normal state, not a failure, and it never means the credits are gone.
        <br />
        <strong>what a switch does not do:</strong> the sign-in is the account. moving it makes the ide{' '}
        <em>be</em> the other account; it does not move one account&apos;s chats to the other.
      </p>
    </div>
  );
}
