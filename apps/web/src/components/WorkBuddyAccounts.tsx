import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  fetchWorkBuddyStatus,
  switchWorkBuddyAccount,
  refreshWorkBuddyAccount,
  harvestWorkBuddyAccount,
  openWorkBuddyApp,
  fetchWorkBuddyUsage,
  RequestError,
  type WorkBuddyPayload,
  type WorkBuddyProfileRow,
  type WorkBuddyUsagePayload,
} from '../api';
import { cx } from '../cx';
import { readPosition, writePosition } from '../persist';
import Notice from './Notice';
import { RefreshIcon } from './icons';
import { LastUpdatedBadge } from './LastUpdatedBadge';

/**
 * WorkBuddy AI multi-account.
 *
 * the helper owns every rule -- workbuddy.ai\workbuddy-account.ps1 knows where
 * WorkBuddy keeps its signed-in session (the sealed file in
 * %LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth, whose tokens are an
 * aes-256-gcm envelope keyed by a secret only WorkBuddy's own electron build
 * can produce), how to bank it, how to write another account back into it and
 * how to read the live allowance. this panel only asks it what is true and
 * presses the verbs it exposes.
 *
 * the rule the UI has to state out loud: the WHOLE signed-in session is ONE
 * file, and WorkBuddy watches the folder it lives in and reconciles itself
 * when the file changes. so "switch" writes the target's sealed session back
 * into place and the running app becomes the other account -- no restart, and
 * the tokens are never decrypted by anything but WorkBuddy itself.
 *
 * the second rule, and it is the honest limit: the live allowance comes from
 * WorkBuddy's own api, which wants the session token, and the session token
 * only exists inside the running app. so the allowance is read through the
 * app's own local request pipe, and it is a reading of the account that is
 * signed in RIGHT NOW -- a banked account that is not the active one has no
 * live reading until it is switched to.
 */

const REFRESH_MS = 10_000;

type State =
  | { phase: 'loading' }
  | { phase: 'error'; message: string; hint: string }
  | { phase: 'ready'; data: WorkBuddyPayload };

type Banner = { tone: 'sent' | 'bad'; title: string; body: string };

type UsageState =
  | { phase: 'idle' }
  | { phase: 'loading' }
  | { phase: 'error'; message: string; hint: string }
  | { phase: 'ready'; data: WorkBuddyUsagePayload };

const STATE_TONE: Record<string, string> = {
  live: 'is-live',
  stored: 'is-stored',
};

const SORT_KEY = 'monitor:workbuddy:sort';

type SortKey = 'account' | 'tier' | 'updated';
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
  { label: 'account', sortKey: 'account' },
  { label: 'state', sortKey: null },
  { label: 'tier', sortKey: 'tier' },
  { label: 'kind', sortKey: null },
  { label: 'token until', sortKey: null },
  { label: 'updated', sortKey: 'updated' },
];

/** the keys a sort may name -- the columns that can actually be sorted. */
const SORT_KEYS: SortKey[] = ['account', 'tier', 'updated'];

function readSort(): Sort {
  const raw = readPosition(SORT_KEY);
  const parsed = raw ? (JSON.parse(raw) as Partial<Sort>) : null;
  const key = parsed?.key && SORT_KEYS.includes(parsed.key) ? parsed.key : 'account';
  return { key, dir: parsed?.dir === 'desc' ? 'desc' : 'asc' };
}

function compareRows(a: WorkBuddyProfileRow, b: WorkBuddyProfileRow, sort: Sort): number {
  const factor = sort.dir === 'asc' ? 1 : -1;
  let cmp = 0;
  switch (sort.key) {
    case 'tier':
      cmp = (a.tier ?? '').localeCompare(b.tier ?? '');
      break;
    case 'updated': {
      const left = Date.parse(a.recordedAt ?? a.savedAt ?? '') || 0;
      const right = Date.parse(b.recordedAt ?? b.savedAt ?? '') || 0;
      cmp = left - right;
      break;
    }
    default:
      cmp = a.label.localeCompare(b.label);
  }
  // the label breaks every tie, so the 10s poll cannot reshuffle equal rows
  return cmp === 0 ? a.label.localeCompare(b.label) : cmp * factor;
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

/** the allowance the api answered with. the named fields come first -- the
 *  plan, the limit and what is left -- and every field the api carried rides
 *  along underneath, because the exact shape belongs to workbuddy's server. */
function UsageFields({ usage }: { usage: WorkBuddyUsagePayload }): ReactNode {
  const allowance = usage.usage?.allowance ?? null;
  const fields = usage.usage?.fields ?? {};
  const entries = Object.entries(fields);

  return (
    <>
      {allowance && (
        <dl className="accounts-facts">
          <div>
            <dt>plan</dt>
            <dd>{allowance.plan ?? '--'}</dd>
          </div>
          <div>
            <dt>left</dt>
            <dd>
              {allowance.remaining === null ? '--' : `${allowance.remaining}`}
              {allowance.limit === null ? '' : ` of ${allowance.limit}`}
              {allowance.unit ? ` ${allowance.unit}` : ''}
            </dd>
          </div>
          <div>
            <dt>used</dt>
            <dd>{allowance.used === null ? '--' : `${allowance.used}`}</dd>
          </div>
        </dl>
      )}
      {entries.length > 0 && (
        <dl className="accounts-facts">
          {entries.map(([key, value]) => (
            <div key={key}>
              <dt>{key}</dt>
              <dd className="accounts-mono">{typeof value === 'object' ? JSON.stringify(value) : String(value)}</dd>
            </div>
          ))}
        </dl>
      )}
      {entries.length === 0 && !allowance && (
        <p className="dim accounts-note">the api answered, but it carried no fields.</p>
      )}
    </>
  );
}

export default function WorkBuddyAccounts({ active }: { active: boolean }): ReactNode {
  const [state, setState] = useState<State>({ phase: 'loading' });
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [banner, setBanner] = useState<Banner | null>(null);
  const [sort, setSort] = useState<Sort>(readSort);
  const [usage, setUsage] = useState<UsageState>({ phase: 'idle' });
  // the allowance is read once on its own, when the app is up -- it is a round
  // trip through the app's pipe, so it is not something the 10s poll repeats.
  const autoRead = useRef(false);

  // the allowance lives in the running app, so it is a press and not a poll.
  const readAllowance = useCallback(async (): Promise<void> => {
    setUsage({ phase: 'loading' });
    try {
      setUsage({ phase: 'ready', data: await fetchWorkBuddyUsage(true) });
    } catch (err) {
      const e = err as RequestError;
      setUsage({ phase: 'error', message: e.message, hint: e.hint });
    }
  }, []);

  const load = useCallback(async (): Promise<void> => {
    setBusy(true);
    try {
      const data = await fetchWorkBuddyStatus();
      setState({ phase: 'ready', data });
      // the allowance is read once on its own when the app is up -- it is a
      // round trip through the app's pipe, so the 10s poll does not repeat it.
      if (data.app.running && !autoRead.current) {
        autoRead.current = true;
        void readAllowance();
      }
    } catch (err) {
      const e = err as RequestError;
      setState({ phase: 'error', message: e.message, hint: e.hint });
    } finally {
      setBusy(false);
    }
  }, [readAllowance]);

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
    (row: WorkBuddyProfileRow): Promise<void> => run(`switch to ${row.label}`, () => switchWorkBuddyAccount(row.label)),
    [run],
  );

  const onRefresh = useCallback(
    (row: WorkBuddyProfileRow): Promise<void> =>
      run(`re-read ${row.label}`, () => refreshWorkBuddyAccount(row.label)),
    [run],
  );

  const onBank = useCallback(
    (): Promise<void> => run('banked this account', () => harvestWorkBuddyAccount()),
    [run],
  );

  const onOpen = useCallback(
    (): Promise<void> => run('opened WorkBuddy', () => openWorkBuddyApp()),
    [run],
  );

  // the allowance lives in the running app, so it is a press and not a poll.
  const onReadAllowance = readAllowance;

  if (state.phase === 'loading') return <p className="dim accounts-note">asking the workbuddy helper…</p>;  if (state.phase === 'error') {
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
  const chip = live.signedIn ? { label: 'signed in', tone: 'is-live' } : { label: 'signed out', tone: 'is-dead' };
  const unbanked = live.signedIn && !data.profiles.some((p) => p.label === live.label);
  const sortColumn = COLUMNS.find((c) => c.sortKey === sort.key) ?? { label: 'account' };
  const rows = [...data.profiles].sort((a, b) => compareRows(a, b, sort));

  return (
    <div className="accounts-wrap">
      <div className="accounts-head">
        <span className={cx('accounts-chip', chip.tone)}>{chip.label}</span>
        <span className="accounts-title">workbuddy accounts</span>
        <span className="accounts-sub">
          {data.counts.profiles} account(s) ·{' '}
          {data.app.running ? `app running (${data.app.processes ?? '?'} process(es))` : 'app not running'}
        </span>
        <span className="grow" />
        {!data.app.running && (
          <button
            type="button"
            className="accounts-action"
            onClick={() => void onOpen()}
            disabled={pending !== null}
            title="start WorkBuddy. sign in inside it with the account you want in the pool, then press bank this account"
          >
            {pending === 'opened WorkBuddy' ? 'opening…' : 'open workbuddy'}
          </button>
        )}
        {live.signedIn && (
          <button
            type="button"
            className="accounts-action"
            onClick={() => void onBank()}
            disabled={pending !== null}
            title={`save this account as ${live.label} so the panel can switch back to it later`}
          >
            {pending === 'banked this account' ? 'banking…' : 'bank this account'}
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
          <span className="sr-only">refresh workbuddy accounts</span>
        </button>
      </div>

      {banner && (
        <div className={cx('accounts-banner', banner.tone === 'sent' ? 'is-sent' : 'is-bad')} role="status">
          <strong>{banner.title}</strong> — {banner.body}
        </div>
      )}

      {unbanked && (
        <div className="accounts-banner is-warn" role="status">
          <strong>{live.nickname ?? live.label} is signed in but not banked</strong> — press <em>bank this account</em> and
          the panel can switch back to it later.
        </div>
      )}

      <dl className="accounts-facts">
        <div>
          <dt>live account</dt>
          <dd>{live.nickname ?? '--'}</dd>
        </div>
        <div>
          <dt>the session lives in</dt>
          <dd title={data.secureStore ?? undefined}>{data.secureStore ?? '--'}</dd>
        </div>
        <div>
          <dt>the plain snapshot in</dt>
          <dd title={data.localState ?? undefined}>{data.localState ?? '--'}</dd>
        </div>
        <div>
          <dt>accounts live in</dt>
          <dd title={data.helper}>{data.poolRoot ?? '--'}</dd>
        </div>
      </dl>

      <div className="accounts-history-head">
        <span className="accounts-history-title">the live allowance</span>
        <span className="accounts-history-sub">
          read through the running app&apos;s own request pipe — the session token only exists inside WorkBuddy
        </span>
        <span className="grow" />
        <button
          type="button"
          className="accounts-action"
          onClick={() => void onReadAllowance()}
          disabled={usage.phase === 'loading'}
          title="ask workbuddy's api for the allowance of the account that is signed in right now, through the running app"
        >
          {usage.phase === 'loading' ? 'reading…' : 'read the allowance'}
        </button>
      </div>

      {usage.phase === 'error' && (
        <div className="accounts-banner is-bad" role="status">
          <strong>the allowance could not be read</strong> — {usage.message} ({usage.hint})
        </div>
      )}

      {usage.phase === 'ready' && (
        <>
          <p className="accounts-note">
            {usage.data.account.nickname ?? usage.data.account.label ?? 'the signed-in account'} ·{' '}
            {usage.data.account.tier ?? 'no tier'} · read {usage.data.checkedAt} · {usage.data.source}
          </p>
          <UsageFields usage={usage.data} />
        </>
      )}

      <div className="accounts-history-head">
        <span className="accounts-history-title">banked accounts</span>
        <span className="accounts-history-sub">
          {data.profiles.length === 0
            ? data.app.running
              ? 'nothing banked yet — sign in inside the running WorkBuddy, then "bank this account"'
              : 'nothing banked yet — press "open workbuddy", sign in inside it, then "bank this account"'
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
                  <th key={column.label} aria-sort={sort.key === column.sortKey ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                    <button type="button" className="accounts-sort" onClick={() => pressSort(column.sortKey as SortKey)}>
                      {column.label}
                      <span
                        className={cx('accounts-caret', sort.key === column.sortKey && `is-${sort.dir}`)}
                        aria-hidden="true"
                      >
                        {sort.key === column.sortKey ? (sort.dir === 'asc' ? '▲' : '▼') : '↕'}
                      </span>
                    </button>
                  </th>
                ) : (
                  <th key={column.label}>{column.label}</th>
                ),
              )}
              <th aria-label="actions" />
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.label} className={cx('accounts-row', STATE_TONE[row.state] ?? 'is-stored')}>
                <td className="accounts-account">
                  <span className="accounts-email">{row.nickname ?? row.label}</span>
                  {row.nickname && row.nickname !== row.label && <span className="accounts-flag">{row.label}</span>}
                </td>
                <td>
                  <span className={cx('accounts-state', STATE_TONE[row.state] ?? 'is-stored')}>{row.state}</span>
                </td>
                <td className="dim">
                  {row.tier ?? '--'}
                  {row.isPro ? ' · pro' : ''}
                </td>
                <td className="dim">{row.type ?? '--'}</td>
                <td className="dim">{expiresText(row.expiresAt) ?? '--'}</td>
                <td className="dim">{savedAgo(row.recordedAt ?? row.savedAt)}</td>
                <td className="accounts-verbs">
                  <button
                    type="button"
                    className="accounts-verb"
                    onClick={() => void onSwitch(row)}
                    disabled={pending !== null || row.state === 'live'}
                    title="write this account's sealed session back into place — WorkBuddy watches that folder and reconciles itself, so no restart is needed"
                  >
                    {pending === `switch to ${row.label}` ? 'switching…' : row.state === 'live' ? 'this one' : 'switch'}
                  </button>
                  <button
                    type="button"
                    className="accounts-verb"
                    onClick={() => void onRefresh(row)}
                    disabled={pending !== null}
                    title="re-read this account out of the session file — only the account WorkBuddy is signed in as can be read, the rest need a switch"
                  >
                    {pending === `re-read ${row.label}` ? 'reading…' : 're-read'}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <p className="accounts-note">
        <strong>the whole signed-in session is ONE sealed file</strong> —{' '}
        <code>%LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth\workbuddy-desktop-ai.info</code>. the tokens and the
        nickname inside it are an AES-256-GCM envelope keyed by a secret that only WorkBuddy&apos;s own electron build can
        produce, so <strong>this pool never decrypts a token</strong>: it banks the sealed file verbatim and writes it
        back to switch. the plain half of the story — the account address, the edition (<code>free</code> /{' '}
        <code>pro</code>) and <code>isPro</code> — comes from the account snapshot next to it.
        <br />
        <strong>the switch is a file swap.</strong> WorkBuddy watches the folder that file lives in and reconciles itself
        when the file changes, so the running app becomes the other account on its own — there is no restart, and the
        logout marker is cleared, or the app would ignore the session.
        <br />
        <strong>the live allowance is read through the app.</strong> workbuddy&apos;s own api (
        <code>/v2/user/cloudagent/quota</code>) wants the session token, and the session token only exists inside the
        running app — so the helper talks the app&apos;s own local request pipe, which makes the call with the app&apos;s
        credentials. that is a reading of the account signed in <em>right now</em>: a banked account that is not the
        active one has no live reading until it is switched to.
        <br />
        <strong>what a switch does not do:</strong> the sign-in is the account. moving it makes the app{' '}
        <em>be</em> the other account; it does not move one account&apos;s chats to the other.
      </p>
    </div>
  );
}
