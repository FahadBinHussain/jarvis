import { useCallback, useEffect, useState, type ReactNode } from 'react';
import {
  fetchTraeStatus,
  switchTraeAccount,
  refreshTraeAccount,
  harvestTraeAccount,
  openTraeApp,
  RequestError,
  type TraePayload,
  type TraeProfileRow,
} from '../api';
import { cx } from '../cx';
import { readPosition, writePosition } from '../persist';
import Notice from './Notice';
import { RefreshIcon } from './icons';
import { LastUpdatedBadge } from './LastUpdatedBadge';

/**
 * Trae multi-account.
 *
 * the helper owns every rule -- trae.ai\trae-account.ps1 knows which file
 * carries the session, how the offline uid is decoded and why a sign-in the
 * auth service cannot name is refused. this panel only asks it what is true and
 * presses the verbs it exposes.
 *
 * the rule the UI has to state out loud: the WHOLE signed-in session is ONE
 * file, %USERPROFILE%\.trae\trae-jwt-token, which Trae itself rewrites on its
 * own schedule and reads ONCE per launch. swapping it under a running app
 * changes nothing, so "switch" closes Trae, installs the target's token and
 * reopens the IDE. that restart IS the switch, not a caveat after it.
 *
 * and the second rule, because it is a real hazard: if you are reading this
 * panel INSIDE Trae, pressing switch closes the app this window lives in.
 *
 * what this is NOT: the hub authenticates a request by the signed-in
 * credential, not by the uid a request claims. moving the token makes the IDE
 * *be* the other account; it does not make one account's existing chat sessions
 * drivable from the other. trae.ai/AGENTS.md says the same thing.
 */

const REFRESH_MS = 10_000;

/** an Electron webview (Trae / VS Code) is hosting this page -- the loud case,
 *  because the switch verb closes the host itself. */
const INSIDE_TRAE = typeof navigator !== 'undefined' && /Electron/i.test(navigator.userAgent);

type State =
  | { phase: 'loading' }
  | { phase: 'error'; message: string; hint: string }
  | { phase: 'ready'; data: TraePayload };

type Banner = { tone: 'sent' | 'bad'; title: string; body: string };

const STATE_TONE: Record<string, string> = {
  live: 'is-live',
  active: 'is-active',
  stored: 'is-stored',
  expired: 'is-warn',
  'token-dead': 'is-dead',
  'missing-token': 'is-dead',
};

const SOURCE_LABEL: Record<string, string> = {
  auth: 'the auth service named it',
  profile: 'matched a stored profile',
};

const SORT_COLUMNS = [
  { key: 'account', label: 'account', title: 'sort by the address the profile is keyed by' },
  { key: 'state', label: 'state', title: 'sort by state: active and live first, then stored, expired, token-dead' },
  { key: 'updated', label: 'updated', title: 'sort by when the profile was last written: oldest first' },
  { key: 'key', label: 'key', title: 'sort by the token fingerprint' },
] as const;

type SortKey = (typeof SORT_COLUMNS)[number]['key'];
type SortDir = 'asc' | 'desc';
type Sort = { key: SortKey; dir: SortDir };

const SORT_DEFAULT: Sort = { key: 'account', dir: 'asc' };
const SORT_STORAGE_KEY = 'monitor:trae:sort';

function readSort(): Sort {
  const raw = readPosition(SORT_STORAGE_KEY);
  if (!raw) return SORT_DEFAULT;
  const [key, dir] = raw.split(':');
  const column = SORT_COLUMNS.find((c) => c.key === key);
  if (!column || (dir !== 'asc' && dir !== 'desc')) return SORT_DEFAULT;
  return { key: column.key, dir };
}

function sortValue(row: TraeProfileRow, key: SortKey): number | string {
  switch (key) {
    case 'account':
      return row.email.toLowerCase();
    case 'state':
      return row.state;
    case 'updated':
      return row.updatedAt ? Date.parse(row.updatedAt) : Number.POSITIVE_INFINITY;
    case 'key':
      return row.tokenFingerprint ?? '';
  }
}

function sortRows(rows: TraeProfileRow[], sort: Sort): TraeProfileRow[] {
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

export default function TraeAccounts({ active }: { active: boolean }): ReactNode {
  const [state, setState] = useState<State>({ phase: 'loading' });
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [banner, setBanner] = useState<Banner | null>(null);
  const [sort, setSort] = useState<Sort>(readSort);

  useEffect(() => {
    writePosition(SORT_STORAGE_KEY, `${sort.key}:${sort.dir}`);
  }, [sort]);

  const pressSort = useCallback((key: SortKey): void => {
    setSort((current) =>
      current.key === key ? { key, dir: current.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' },
    );
  }, []);

  const load = useCallback(async (): Promise<void> => {
    setBusy(true);
    try {
      setState({ phase: 'ready', data: await fetchTraeStatus() });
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
  // leaves the live token untouched, and a successful one re-banks a token.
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
    (row: TraeProfileRow): Promise<void> =>
      run(`switch to ${row.email}`, async () => {
        const result = await switchTraeAccount(row.email);
        // a switch that installed the token but could not reopen the IDE is not a
        // silent success: the next launch starts on the new account, but the user
        // is looking at nothing right now.
        if (result.launchError) {
          return {
            ...result,
            ok: false,
            message: `${result.message} the token was switched; reopen Trae by hand.`,
          };
        }
        return result;
      }),
    [run],
  );

  const onRenew = useCallback(
    (row: TraeProfileRow): Promise<void> =>
      run(`renew ${row.email}`, () => refreshTraeAccount(row.email)),
    [run],
  );

  // a dead token has one honest way back: sign in again inside Trae. this opens
  // the IDE; the human does the sign-in and then banks it with the button above.
  const onSignInAgain = useCallback(
    (row: TraeProfileRow): Promise<void> =>
      run(`open Trae for ${row.email}`, async () => {
        const result = await openTraeApp();
        return {
          ...result,
          message: `${result.message} sign out and sign back in as ${row.email} inside Trae, then press "bank this sign-in" here.`,
        };
      }),
    [run],
  );

  const onBank = useCallback(
    (): Promise<void> => run('banked this sign-in', () => harvestTraeAccount()),
    [run],
  );

  const onOpen = useCallback(
    (): Promise<void> => run('opened Trae', () => openTraeApp()),
    [run],
  );

  if (state.phase === 'loading') return <p className="dim accounts-note">asking the trae helper…</p>;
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
      ? { label: 'unnamed sign-in', tone: 'is-warn' }
      : { label: 'signed in', tone: 'is-live' }
    : { label: 'signed out', tone: 'is-dead' };
  // a named sign-in no profile owns yet: the only missing step is banking it.
  const unbanked = live.signedIn && live.profile === null && !live.anonymous;
  const anonymous = live.signedIn && live.anonymous;
  const unnamed = live.signedIn && live.profile === null && live.email === null && live.identityError !== null;
  const dead = data.profiles.filter((p) => p.tokenDead).length;
  const sortColumn = SORT_COLUMNS.find((c) => c.key === sort.key) ?? SORT_COLUMNS[0];
  const rows = sortRows(data.profiles, sort);

  return (
    <div className="accounts-wrap">
      <div className="accounts-head">
        <span className={cx('accounts-chip', chip.tone)}>{chip.label}</span>
        <span className="accounts-title">trae accounts</span>
        <span className="accounts-sub">
          {data.counts.profiles} profile(s)
          {dead > 0 ? ` · ${dead} needing a new sign-in` : ''} ·{' '}
          {data.app.running ? `ide running (${data.app.windows ?? '?'} window(s))` : 'ide not running'}
          {data.ideVersion ? ` · ${data.ideVersion}` : ''}
        </span>
        <span className="grow" />
        {!data.app.running && (
          <button
            type="button"
            className="accounts-action"
            onClick={() => void onOpen()}
            disabled={pending !== null}
            title="start Trae. sign in inside it with the account you want in the pool, then press bank this sign-in"
          >
            {pending === 'opened Trae' ? 'opening…' : 'open Trae'}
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
          title="re-run status-all now (this also re-banks a token Trae rotated)"
        >
          <RefreshIcon spinning={busy} />
          <span className="sr-only">refresh trae accounts</span>
        </button>
      </div>

      {/* the loud one: this page is inside an Electron host, so a switch closes
          the window the operator is reading it in. */}
      {INSIDE_TRAE && (
        <div className="accounts-banner is-warn" role="status">
          <strong>you are reading this inside Trae</strong> — switching an account closes Trae and reopens it on the
          other account, which closes <em>this window</em> with it. banking a sign-in and renewing a token are safe
          here; switch from a browser instead.
        </div>
      )}

      {/* an unnamed token has no address, and the helper refuses to invent one. */}
      {anonymous && (
        <div className="accounts-banner is-warn" role="status">
          <strong>the auth service cannot name this sign-in</strong> — Trae is holding a token the auth service will
          not put an address on, so there is no key to file a profile under, and this panel never invents one. open
          Trae's account menu and sign in with a Google/GitHub/email account; once the auth service names it, this
          panel offers "bank this sign-in".{' '}
          <em>
            switching away from it is refused as well — the helper will not discard a sign-in it cannot save.
            {live.identityError ? ` the lookup said: ${live.identityError}` : ''}
          </em>
        </div>
      )}

      {unnamed && !anonymous && (
        <div className="accounts-banner is-warn" role="status">
          <strong>this sign-in has no name on it</strong> — the auth service could not name it, so it cannot join the
          pool yet. {live.identityError} sign in with a Google/GitHub/email account inside Trae; once the service
          names it, this panel offers "bank this sign-in".
        </div>
      )}

      {unbanked && (
        <div className="accounts-banner is-warn" role="status">
          <strong>this sign-in is not banked yet</strong> — the auth service says it is <code>{live.email}</code>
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
              ? (live.email ?? (live.profile ? live.profile : 'a sign-in the auth service cannot name'))
              : 'nobody signed in'}
          </dd>
        </div>
        <div>
          <dt>trae</dt>
          <dd className={cx(!data.app.running && 'is-warn')}>
            {data.app.running ? `running (${data.app.windows ?? '?'} window(s))` : 'not running'}
            {data.ideVersion ? ` · v${data.ideVersion}` : ''}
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
          <dd title="token fingerprint of the live trae-jwt-token">
            {live.tokenFingerprint ?? '--'}
            {live.uidFingerprint ? ` · uid ${live.uidFingerprint}` : ''}
            {live.expiresAt ? ` · expires ${new Date(live.expiresAt).toLocaleString()}` : ''}
          </dd>
        </div>
        <div>
          <dt>token file</dt>
          <dd title={live.tokenFile ?? undefined}>{live.tokenFile ?? '--'}</dd>
        </div>
        <div>
          <dt>profiles live in</dt>
          <dd title={data.helper}>{data.accountRoot ?? '--'}</dd>
        </div>
      </dl>

      <div className="accounts-history-head">
        <span className="accounts-history-title">stored accounts</span>
        <span className="accounts-history-sub">
          {data.profiles.length === 0
            ? data.app.running
              ? 'nothing banked yet — sign in inside the running Trae, then "bank this sign-in"'
              : 'nothing banked yet — press "open Trae", sign in inside it, then "bank this sign-in"'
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
                title={row.isActive ? 'the account you are switched into' : switchedRow(row) ? 'switched to today' : undefined}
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
                    title={row.tokenDeadReason ?? row.identityError ?? undefined}
                  >
                    {row.state}
                  </span>
                </td>
                <td className="dim">{savedAgo(row.updatedAt ?? row.savedAt)}</td>
                <td className="accounts-mono" title={row.folder ?? '(no folder)'}>
                  {row.tokenFingerprint ?? '--'}
                </td>
                <td className="accounts-verbs">
                  {row.tokenDead || row.state === 'missing-token' ? (
                    <button
                      type="button"
                      className="accounts-verb is-again"
                      onClick={() => void onSignInAgain(row)}
                      disabled={pending !== null}
                      title="this token cannot be renewed from itself: sign in again inside Trae, then bank it"
                    >
                      {pending === `open Trae for ${row.email}` ? 'opening…' : 'sign in again'}
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="accounts-verb"
                        onClick={() => void onSwitch(row)}
                        disabled={pending !== null || row.isLive}
                        title="close Trae, bank the token it is holding, install this profile's token, reopen the IDE"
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
                            ? 'Trae owns this token while it runs and rewrites it on its own schedule. close it first to renew from here'
                            : 'ask the auth service to mint a fresh token from this profile (no sign-in needed)'
                        }
                      >
                        {pending === `renew ${row.email}` ? 'renewing…' : 'renew'}
                      </button>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <p className="accounts-note dim">
        Trae keeps the whole signed-in session in <em>one token file</em> it rewrites itself and reads{' '}
        <em>once per launch</em>, so switching closes the IDE, installs the target's token and reopens it — the
        restart is the switch. when Trae rotates that token itself, the next status read re-banks the new head into
        its profile. profiles are keyed by the email the auth service reports; a token it cannot name stays unnamed
        and cannot be banked.
        <br />
        <strong>to add another account:</strong> open Trae → sign out of the current account → sign in with the next
        Google/GitHub/email account → come back here; this panel offers "bank this sign-in" within one poll. repeat
        for every account, then switch by pressing a row.
        <br />
        <strong>what a switch does not do:</strong> the hub authenticates by the signed-in credential, not by the
        uid a request claims, so moving the token makes the IDE <em>be</em> the other account — it does not make one
        account's existing chat sessions drivable from the other.
      </p>
    </div>
  );
}
