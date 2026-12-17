import { useCallback, useEffect, useState, type ReactNode } from 'react';
import {
  fetchChatgptStatus,
  switchChatgptAccount,
  refreshChatgptAccount,
  harvestChatgptAccount,
  forgetChatgptAccount,
  RequestError,
  type ChatgptPayload,
  type ChatgptProfileRow,
  type ChatgptAllowance,
} from '../api';
import { cx } from '../cx';
import { readPosition, writePosition } from '../persist';
import Notice from './Notice';
import { RefreshIcon } from './icons';
import { LastUpdatedBadge } from './LastUpdatedBadge';

/**
 * ChatGPT desktop app multi-account.
 *
 * the helper owns every rule -- openai.com\chatgpt-account.ps1 knows that the
 * ChatGPT app (MSIX `OpenAI.Codex`, executable `app/ChatGPT.exe`) keeps ONE
 * sign-in, in plaintext, at ~/.codex/auth.json, how to read the account out of
 * the id_token claim, and where the allowance comes from. this panel only asks
 * it what is true and presses the verbs it exposes.
 *
 * the rule the UI has to state out loud: the app caches auth.json in memory
 * and rewrites it whenever it rotates the refresh token, so swapping the file
 * under a running app changes nothing. "switch" therefore closes the app,
 * installs the target's credential and reopens it. that restart IS the switch,
 * not a caveat after it.
 *
 * the second rule, because it is a real hazard: if you are reading this panel
 * INSIDE the ChatGPT app, pressing switch closes the app this window lives in.
 *
 * and the third one: never sign out in the app's UI to change accounts. a
 * sign-out destroys the very token the pool would have banked -- switch from
 * here instead.
 */

const REFRESH_MS = 10_000;

/** an Electron/webview host is showing this page -- the loud case, because the
 *  switch verb closes the host app itself. */
const INSIDE_ELECTRON = typeof navigator !== 'undefined' && /Electron/i.test(navigator.userAgent);

type State =
  | { phase: 'loading' }
  | { phase: 'error'; message: string; hint: string }
  | { phase: 'ready'; data: ChatgptPayload };

type Banner = { tone: 'sent' | 'bad'; title: string; body: string };

const STATE_TONE: Record<string, string> = {
  live: 'is-live',
  stored: 'is-stored',
  corrupt: 'is-warn',
};

const SORT_KEY = 'monitor:chatgpt:sort';

type SortKey = 'email' | 'used' | 'plan' | 'updated';
type Sort = { key: SortKey; dir: 'asc' | 'desc' };

/** the columns, in the order the row renders them. a sortable column carries
 *  its sort key; the others are read-only and get a plain header. the list and
 *  the row have to stay in step -- a header that does not line up with its
 *  cell is a table that lies about its own data.
 *
 *  the sort key of a read-only column is null and NEVER undefined: a column
 *  with no sort key would otherwise match a persisted sort of "no key at all",
 *  and the header would claim the table is sorted by a column that cannot be
 *  sorted. */
const COLUMNS: { label: string; sortKey: SortKey | null }[] = [
  { label: 'account', sortKey: 'email' },
  { label: 'state', sortKey: null },
  { label: 'window used', sortKey: 'used' },
  { label: 'plan', sortKey: 'plan' },
  { label: 'sign-in', sortKey: null },
  { label: 'updated', sortKey: 'updated' },
  { label: 'token', sortKey: null },
];

/** the keys a sort may name -- the columns that can actually be sorted. */
const SORT_KEYS: SortKey[] = ['email', 'used', 'plan', 'updated'];

function readSort(): Sort {
  const raw = readPosition(SORT_KEY);
  let parsed: Partial<Sort> | null = null;
  try {
    parsed = raw ? (JSON.parse(raw) as Partial<Sort>) : null;
  } catch {
    // a corrupt stored sort falls back to alphabetical, and the header's
    // "sorted by account" line makes that visible rather than silent
    parsed = null;
  }
  const key = parsed?.key && SORT_KEYS.includes(parsed.key) ? parsed.key : 'email';
  return { key, dir: parsed?.dir === 'desc' ? 'desc' : 'asc' };
}

/** the percentage of the account's first live window that is already spent.
 *  higher means less left, so the sort reads "worst first" ascending. */
function usedOf(row: ChatgptProfileRow): number | null {
  const window = row.usage?.windows?.[0];
  return window?.usedPercent ?? null;
}

function compareRows(a: ChatgptProfileRow, b: ChatgptProfileRow, sort: Sort): number {
  const factor = sort.dir === 'asc' ? 1 : -1;
  let cmp = 0;
  switch (sort.key) {
    case 'used': {
      const left = usedOf(a);
      const right = usedOf(b);
      if (left === null && right === null) cmp = 0;
      else if (left === null) cmp = 1;
      else if (right === null) cmp = -1;
      else cmp = left - right;
      break;
    }
    case 'plan': {
      cmp = (a.planType ?? '').localeCompare(b.planType ?? '');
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

/** a window resets at a fixed instant, so it is drawn as a DATE and not as a
 *  ticking countdown: "resets Nov 25, 01:03 PM" answers "when can I come back
 *  to this account" without the reader having to watch it. */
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

/** how much of the account's own rate-limit window is already spent. */
function AllowanceCell({ usage }: { usage: ChatgptAllowance | null }): ReactNode {
  if (!usage) {
    return (
      <span className="dim" title="this account has never been read: its allowance is read with its own token, so press re-read">
        not read
      </span>
    );
  }

  const window = usage.windows?.[0];
  if (!window) {
    return (
      <span className="dim" title={usage.raw ?? 'the server reported no rate-limit window for this account'}>
        {usage.raw ? 'no window reported' : 'no window'}
      </span>
    );
  }

  const used = window.usedPercent;
  const tone = used === null ? '' : used >= 95 ? 'is-bad' : used >= 75 ? 'is-warn' : 'is-ok';
  const title = [
    `read ${usage.readAt}`,
    used === null ? 'no usage reported' : `${used}% of the ${window.name} window is used`,
    window.windowDays === null ? null : `that window is ${window.windowDays} day(s) long`,
    resetTitle(window.resetsAt),
    usage.limited === null ? null : usage.limited ? 'the server says the limit is reached right now' : 'the server says calls are allowed right now',
    usage.planType ? `plan ${usage.planType}` : null,
  ]
    .filter((line): line is string => Boolean(line))
    .join('\n');

  return (
    <span className="accounts-quota" title={title}>
      <span className={cx('usage-bar-percent', tone)}>{used === null ? 'no usage' : `${used}% used`}</span>
      <span className="dim">{resetText(window.resetsAt)}</span>
      <span className="dim" title={usage.readAt}>
        read {savedAgo(usage.readAt)}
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

export default function ChatgptAccounts({ active }: { active: boolean }): ReactNode {
  const [state, setState] = useState<State>({ phase: 'loading' });
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [banner, setBanner] = useState<Banner | null>(null);
  const [sort, setSort] = useState<Sort>(readSort);

  const load = useCallback(async (): Promise<void> => {
    setBusy(true);
    try {
      setState({ phase: 'ready', data: await fetchChatgptStatus() });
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
    (row: ChatgptProfileRow): Promise<void> =>
      run(`switch to ${row.email}`, async () => {
        const result = await switchChatgptAccount(row.email);
        // the helper reports three separate facts and a fault is only when
        // they disagree: the app was NOT running (nothing could pick the file
        // up, but its next launch starts on it), the app WAS running and
        // rewrote auth.json (that IS the pickup), or the live file does not
        // hold the account. anything else is a green answer.
        const pickedUp = result.appPickedUp === true;
        const matches = result.liveMatchesInstall;
        if (result.restarted && !pickedUp && matches === false) {
          return {
            ...result,
            ok: false,
            message: `${result.message} the running app did not take it — reopen ChatGPT by hand and check which account it shows.`,
          };
        }
        if (!result.restarted && result.liveUpdated) {
          return {
            ...result,
            ok: true,
            message: `${result.message} ChatGPT was not running, so reopen it and it will start on that account.`,
          };
        }
        return result;
      }),
    [run],
  );

  const onRefresh = useCallback(
    (row: ChatgptProfileRow): Promise<void> =>
      run(`re-read ${row.email}`, () => refreshChatgptAccount(row.email)),
    [run],
  );

  const onForget = useCallback(
    (row: ChatgptProfileRow): Promise<void> => {
      // a forget only moves the folder aside (the helper keeps it under
      // forgotten\), but it is still a delete-shaped press: ask first, and the
      // prompt names the account so a mis-click cannot hit the wrong one.
      if (!window.confirm(`move ${row.email} out of the pool? it is kept under forgotten\\, so this is recoverable.`)) {
        return Promise.resolve();
      }
      return run(`forget ${row.email}`, () => forgetChatgptAccount(row.email));
    },
    [run],
  );

  const onBank = useCallback(
    (): Promise<void> => run('banked this sign-in', () => harvestChatgptAccount()),
    [run],
  );

  if (state.phase === 'loading') return <p className="dim accounts-note">asking the chatgpt helper…</p>;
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
  const unbanked = live.signedIn && live.email !== null && !data.profiles.some((p) => p.email === live.email);
  const unnamed = live.signedIn && live.email === null;
  const sortColumn = COLUMNS.find((c) => c.sortKey === sort.key) ?? { label: 'account' };
  const rows = [...data.profiles].sort((a, b) => compareRows(a, b, sort));

  return (
    <div className="accounts-wrap">
      <div className="accounts-head">
        <span className={cx('accounts-chip', chip.tone)}>{chip.label}</span>
        <span className="accounts-title">chatgpt accounts</span>
        <span className="accounts-sub">
          {data.counts.profiles} profile(s) ·{' '}
          {data.app.running
            ? `app running (${data.app.processIds.length} process(es))`
            : 'app not running'}
          {data.app.version ? ` · v${data.app.version}` : ''}
        </span>
        <span className="grow" />
        {live.signedIn && (
          <button
            type="button"
            className="accounts-action"
            onClick={() => void onBank()}
            disabled={pending !== null || unnamed}
            title={
              unnamed
                ? 'this sign-in names no account, so it cannot be banked -- see the amber banner'
                : `save this sign-in as ${live.email} so the panel can switch back to it later`
            }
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
          <span className="sr-only">refresh chatgpt accounts</span>
        </button>
      </div>

      {/* the loud one: this page is inside a webview host, so a switch closes
          the app the operator is reading it in. */}
      {INSIDE_ELECTRON && (
        <div className="accounts-banner is-warn" role="status">
          <strong>you are reading this inside an electron app</strong> — switching an account closes ChatGPT and reopens
          it on the other account, which closes <em>this window</em> with it. banking a sign-in and re-reading an
          allowance are safe here; switch from a browser instead.
        </div>
      )}

      {banner && (
        <div className={cx('accounts-banner', banner.tone === 'sent' ? 'is-sent' : 'is-bad')} role="status">
          <strong>{banner.title}</strong> — {banner.body}
        </div>
      )}

      {unnamed && (
        <div className="accounts-banner is-warn" role="status">
          <strong>the live sign-in cannot say which account it is</strong> — {live.identityError ?? 'the credential carries no account address'}. sign in
          inside the app again, then press <em>bank this sign-in</em>.
        </div>
      )}

      {unbanked && (
        <div className="accounts-banner is-warn" role="status">
          <strong>{live.email} is signed in but not banked</strong> — press <em>bank this sign-in</em> and the panel can
          switch back to it later.
        </div>
      )}

      {data.rebankError && (
        <div className="accounts-banner is-bad" role="status">
          <strong>the live sign-in could not be re-banked</strong> — {data.rebankError}. that account&apos;s stored
          token may now be stale; several switches can bury it.
        </div>
      )}

      <dl className="accounts-facts">
        <div>
          <dt>live account</dt>
          <dd>{live.email ?? '--'}</dd>
        </div>
        <div>
          <dt>the sign-in lives in</dt>
          <dd title={data.authPath ?? undefined}>{data.authPath ?? '--'}</dd>
        </div>
        <div>
          <dt>profiles live in</dt>
          <dd title={data.helper}>{data.accountRoot ?? '--'}</dd>
        </div>
        <div>
          <dt>plan</dt>
          <dd>
            {live.planType ?? '--'}
            {live.authProvider ? ` · ${live.authProvider}` : ''}
          </dd>
        </div>
      </dl>

      <div className="accounts-history-head">
        <span className="accounts-history-title">banked accounts</span>
        <span className="accounts-history-sub">
          {data.profiles.length === 0
            ? 'nothing banked yet — sign in inside ChatGPT (or switch to another account there), then "bank this sign-in"'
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
                  {row.grantDead && <span className="accounts-flag">grant dead</span>}
                </td>
                <td>
                  <span className={cx('accounts-state', STATE_TONE[row.state] ?? 'is-stored')}>{row.state}</span>
                </td>
                <td>
                  <AllowanceCell usage={row.usage} />
                </td>
                <td className="dim">{row.planType ?? '--'}</td>
                <td className="dim">{row.authProvider ?? '--'}</td>
                <td className="dim">{savedAgo(row.updatedAt ?? row.savedAt)}</td>
                <td className="accounts-mono">{row.tokenFingerprint ?? '--'}</td>
                <td className="accounts-verbs">
                  <button
                    type="button"
                    className="accounts-verb"
                    onClick={() => void onSwitch(row)}
                    disabled={pending !== null || row.state === 'live' || row.grantDead || !row.hasCredential}
                    title={
                      row.grantDead
                        ? `this account's grant was refused by the server: ${row.grantDeadReason ?? 'sign it in again'}. installing it would sign the app out.`
                        : !row.hasCredential
                          ? 'there is no stored credential for this account -- bank it again'
                          : 'close ChatGPT, install this auth.json and reopen the app — the restart is the switch'
                    }
                  >
                    {pending === `switch to ${row.email}` ? 'switching…' : row.state === 'live' ? 'this one' : 'switch'}
                  </button>
                  <button
                    type="button"
                    className="accounts-verb"
                    onClick={() => void onRefresh(row)}
                    disabled={pending !== null || !row.hasCredential}
                    title="re-read this account's own allowance — its token travels with it, so the app does not have to be running"
                  >
                    {pending === `re-read ${row.email}` ? 'reading…' : 're-read'}
                  </button>
                  <button
                    type="button"
                    className="accounts-verb is-quiet"
                    onClick={() => void onForget(row)}
                    disabled={pending !== null}
                    title="move this account out of the pool. it is kept under forgotten\, so a wrong press is recoverable"
                  >
                    {pending === `forget ${row.email}` ? 'forgetting…' : 'forget'}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <p className="accounts-note">
        <strong>the whole signed-in session is ONE sign-in</strong> and the ChatGPT app keeps it in plaintext at{' '}
        <code>~/.codex/auth.json</code> (<code>tokens.{'{'}id_token,access_token,refresh_token,account_id{'}'}</code>).
        the app reads that file at launch and rewrites it whenever it rotates the refresh token, so swapping it under a
        running app changes nothing — which is why a switch closes ChatGPT, installs the target&apos;s credential and
        reopens it. the account&apos;s address is a claim inside the <code>id_token</code>, never the user-typed{' '}
        <code>name</code> claim, so the pool is keyed by email only.
        <br />
        <strong>never sign out in the app to change accounts.</strong> a sign-out destroys the very token the pool would
        have banked; switch from here instead, which banks the outgoing account first.
        <br />
        <strong>every account&apos;s allowance is read with its own token</strong> —{' '}
        <code>GET https://chatgpt.com/backend-api/wham/usage</code> with that account&apos;s bearer token and{' '}
        <code>chatgpt-account-id</code> — so the panel knows what is left on every banked account even with the app
        closed. the window is the server&apos;s own <code>rate_limit.primary_window</code>: a percentage spent and a
        reset instant.
        <br />
        <strong>what a switch does not do:</strong> the sign-in is the account. moving it makes the app <em>be</em> the
        other account; it does not move one account&apos;s chats to the other.
      </p>
    </div>
  );
}
