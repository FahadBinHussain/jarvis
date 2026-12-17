import { useCallback, useEffect, useState, type ReactNode } from 'react';
import {
  fetchDevices,
  fetchMinimaxDevices,
  fetchMinimaxStatus,
  fetchMinimaxSignin,
  switchMinimaxAccountLive,
  refreshMinimaxAccount,
  claimMinimaxSignin,
  harvestMinimaxAccount,
  startMinimaxLogin,
  cancelMinimaxLogin,
  RequestError,
  type DeviceRow,
  type MinimaxInstallDeviceRow,
  type MinimaxPayload,
  type MinimaxProfileRow,
  type MinimaxSigninPayload,
  type MinimaxSigninRow,
} from '../api';
import { cx } from '../cx';
import {
  readPosition,
  writePosition,
  readCachedMinimaxProfiles,
  writeCachedMinimaxProfiles,
  readCachedMinimaxSignin,
  writeCachedMinimaxSignin,
  MINIMAX_SIGNIN_EVENT,
} from '../persist';
import Notice from './Notice';
import MinimaxDailyRewards from './MinimaxDailyRewards';
import { useLiveSync } from '../hooks/useLiveSync';
import { CheckIcon, PointsSparkleIcon } from './icons';
import { LastUpdatedBadge } from './LastUpdatedBadge';

/**
 * MiniMax Code multi-account.
 *
 * the helper owns every rule here -- minimax.io\minimax-account.ps1 (the private
 * repo) knows the record-key hash, the credential-before-state ordering and the
 * generation join the desktop app asserts. this panel only asks it what is true
 * and presses the verbs it exposes, so there is exactly one place where the
 * token math lives.
 *
 * the one rule the UI has to state out loud: MiniMax ROTATES refresh tokens.
 * the running app holds the chain head, so a stored profile is only switchable
 * while its refresh token is still that head. `status-all` re-banks the head
 * into its owning profile on every read (that is `rebankedProfile` here), and a
 * profile whose chain the server has already refused is flagged and stops
 * offering "switch" -- it needs a new sign-in, and pretending otherwise would
 * burn the live account.
 *
 * the second rule: accounts are keyed by email, and MiniMax will not supply one.
 * /v1/api/user/info leaves `email` blank for anything bound to Google, the `name`
 * it does return is a nickname the user typed, and there is no oidc discovery, so
 * a device grant carries no id_token. So a human states the address -- either in
 * the field BEFORE the device code goes out, or afterwards with "name this
 * sign-in" once an unnamed one has landed. the helper keeps the numeric
 * realUserID beside it as the anchor, and this UI never guesses an email from a
 * display name.
 */

const REFRESH_MS = 10_000;

type State =
  | { phase: 'loading' }
  | { phase: 'error'; message: string; hint: string }
  | { phase: 'ready'; data: MinimaxPayload };

type Banner = { tone: 'sent' | 'bad'; title: string; body: string };

const LIVE_CHIP: Record<'signed-in' | 'expired' | 'signed-out', { label: string; tone: string }> = {
  'signed-in': { label: 'signed in', tone: 'is-live' },
  expired: { label: 'token expired', tone: 'is-warn' },
  'signed-out': { label: 'signed out', tone: 'is-dead' },
};

/** MiniMax reports no email for accounts bound to Google, so the operator names
 *  the profile. the chip says which of the two did the naming. */
const SOURCE_LABEL: Record<string, string> = {
  stated: 'you named it',
  minimax: 'minimax named it',
  'matched-credential': 'matched to a stored profile',
};

/** login phases that are neither a live prompt nor a fault: the sign-in went
 *  good but nothing was banked, so the panel has to keep asking for a name. */
const PHASE_TONE: Record<string, string> = {
  failed: 'is-bad',
  timeout: 'is-bad',
  'needs-name': 'is-warn',
};

/** a login phase that stopped moving is history, not a live prompt: the helper
 *  gives up on its own after 5 minutes. */
const PHASE_LIVE_MS = 8 * 60_000;

const STATE_TONE: Record<string, string> = {
  live: 'is-live',
  active: 'is-active',
  stored: 'is-stored',
  'expired-token': 'is-warn',
  'grant-dead': 'is-dead',
  'missing-credential': 'is-dead',
};

/** the daily check-in panel, in the operator's words. `status` comes straight
 *  from MiniMax's own seven-day panel (1 upcoming, 2 claimable, 3 claimed,
 *  4 disabled); null is "this row could not be read at all". */
const SIGNIN_LABEL: Record<string, string> = {
  upcoming: 'not today',
  claimable: 'ready to claim',
  claimed: 'checked in',
  disabled: 'off',
};

/** the counts off a set of rows, the same arithmetic the helper does, so a
 *  locally patched claim keeps the header honest without a second read. */
function signinCounts(rows: readonly MinimaxSigninRow[]): MinimaxSigninPayload['counts'] {
  return {
    profiles: rows.length,
    claimedToday: rows.filter((r) => r.status === 'claimed').length,
    claimable: rows.filter((r) => r.status === 'claimable').length,
    unreadable: rows.filter((r) => r.detail !== null).length,
  };
}

/** the stored accounts table sorts, and the default is alphabetical by account:
 *  with ten accounts in the pool the email is the only column a human scans for.
 *  the choice is remembered per browser through persist.ts, which reports a
 *  denied localStorage in the statusbar instead of dropping it silently. */
const SORT_COLUMNS = [
  { key: 'account', label: 'account', title: 'sort by the address the profile is keyed by' },
  { key: 'state', label: 'state', title: 'sort by state: active and live first, then stored, expired-token, grant-dead' },
  { key: 'token', label: 'token', title: 'sort by what the token is doing: the dead and soonest-expiring first' },
  { key: 'saved', label: 'saved', title: 'sort by when the profile was last written: oldest first' },
  { key: 'uid', label: 'uid', title: "sort by MiniMax's realUserID: the stable id this account is anchored by" },
  { key: 'key', label: 'key', title: 'sort by the token fingerprint' },
  { key: 'checkin', label: 'check-in', title: 'sort by daily check-in: claimable first, then claimed, upcoming, disabled, unreadable' },
  { key: 'streak', label: 'streak', title: 'sort by consecutive check-in days: highest streak first' },
  { key: 'credits', label: 'credits', title: 'sort by account credit pool: free + purchased credits' },
] as const;

type SortKey = (typeof SORT_COLUMNS)[number]['key'];
type SortDir = 'asc' | 'desc';
type Sort = { key: SortKey; dir: SortDir };

const SORT_DEFAULT: Sort = { key: 'account', dir: 'asc' };
const SORT_STORAGE_KEY = 'monitor:minimax:sort';

function readSort(): Sort {
  const raw = readPosition(SORT_STORAGE_KEY);
  if (!raw) return SORT_DEFAULT;
  const [key, dir] = raw.split(':');
  const column = SORT_COLUMNS.find((c) => c.key === key);
  if (!column || (dir !== 'asc' && dir !== 'desc')) return SORT_DEFAULT;
  return { key: column.key, dir };
}

/** the survey tick is the operator's own note on a profile -- "i have dealt
 *  with this one" -- so it is kept beside the sort choice and keyed by the
 *  profile email, the same key the row itself and the sort tie-break use. one
 *  email per line: an address cannot contain a newline, so the stored value has
 *  no shape to parse and none to go corrupt. */
const SURVEY_STORAGE_KEY = 'monitor:minimax:survey';

function readSurvey(): Set<string> {
  const raw = readPosition(SURVEY_STORAGE_KEY);
  if (!raw) return new Set();
  return new Set(raw.split('\n').filter((email) => email !== ''));
}

function writeSurvey(survey: Set<string>): void {
  writePosition(SURVEY_STORAGE_KEY, [...survey].join('\n'));
}

/** check-in status sorting rank: claimable comes first so actionable accounts
 *  are surfaced immediately. */
const SIGNIN_RANK: Record<string, number> = {
  claimable: 0,
  claimed: 1,
  upcoming: 2,
  disabled: 3,
};

/** one comparable per column. a row with no token and no savedAt sorts LAST in
 *  ascending order, because "there is nothing there" is exactly what you go
 *  looking for when a profile is missing a credential. */
function sortValue(
  row: MinimaxProfileRow,
  key: SortKey,
  signinByEmail?: Map<string, MinimaxSigninRow>,
): number | string {
  switch (key) {
    case 'account':
      return row.email.toLowerCase();
    case 'state':
      return row.state;
    case 'token':
      return row.expiresInSeconds ?? Number.POSITIVE_INFINITY;
    case 'saved':
      return row.savedAt ? Date.parse(row.savedAt) : Number.POSITIVE_INFINITY;
    case 'uid':
      return row.realUserID ?? '';
    case 'key':
      return row.tokenFingerprint ?? '';
    case 'checkin': {
      const checkin = signinByEmail?.get(row.email);
      if (!checkin) return 99; // not read yet
      if (checkin.status === null) return 98; // unreadable
      return SIGNIN_RANK[checkin.status] ?? 50;
    }
    case 'streak': {
      const checkin = signinByEmail?.get(row.email);
      if (!checkin || checkin.status === null) return -1;
      return checkin.dayNo ?? 0;
    }
    case 'credits': {
      const checkin = signinByEmail?.get(row.email);
      if (!checkin || checkin.creditsTotal === null || checkin.creditsTotal === undefined) return -1;
      return checkin.creditsTotal;
    }
  }
}

function sortRows(
  rows: MinimaxProfileRow[],
  sort: Sort,
  signinByEmail?: Map<string, MinimaxSigninRow>,
): MinimaxProfileRow[] {
  // streak and credits sort highest first by default in ascending direction
  const factor = (sort.key === 'streak' || sort.key === 'credits') ? (sort.dir === 'asc' ? -1 : 1) : sort.dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const left = sortValue(a, sort.key, signinByEmail);
    const right = sortValue(b, sort.key, signinByEmail);
    const cmp =
      typeof left === 'number' && typeof right === 'number' ? left - right : String(left).localeCompare(String(right));
    // the email breaks every tie, so the 10s poll cannot reshuffle equal rows
    return cmp === 0 ? a.email.localeCompare(b.email) : cmp * factor;
  });
}

function ago(seconds: number | null): string {
  if (seconds === null) return '--';
  const min = Math.round(seconds / 60);
  if (min < 2) return 'just now';
  if (min < 60) return `${min}m ago`;
  const hours = Math.round(min / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function span(seconds: number): string {
  const abs = Math.abs(seconds);
  const min = Math.round(abs / 60);
  if (min < 60) return `${min}m`;
  const hours = Math.floor(min / 60);
  const rest = min % 60;
  return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
}

function stamp(iso: string): string {
  return new Date(iso).toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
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

/** the same shape the helper's Normalize-ProfileName asserts, checked here so a
 *  typo costs a keystroke and not a spent device code. */
function typedEmail(value: string): string | null {
  const trimmed = value.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed) ? trimmed : null;
}

/** the helper's own sentence for one token column, so the panel never invents
 *  a countdown it cannot verify (a profile without a credential has no expiry). */
function tokenText(row: MinimaxProfileRow): string {
  if (row.expiresInSeconds === null) return 'no token';
  return row.expired
    ? `expired ${span(row.expiresInSeconds)} ago`
    : `renews in ${span(row.expiresInSeconds)}`;
}

/** a header cell that says which column the rows are ordered by and in which
 *  direction -- the caret is the state, so it is never left showing a stale
 *  arrow on the column that is not driving the order. */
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

export default function MinimaxAccounts({ active }: { active: boolean }): ReactNode {
  // instant paint from localStorage snapshot before first network answer
  const [state, setState] = useState<State>(() => {
    const cached = readCachedMinimaxProfiles();
    return cached ? { phase: 'ready', data: cached } : { phase: 'loading' };
  });
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [banner, setBanner] = useState<Banner | null>(null);
  const [email, setEmail] = useState('');
  const [sort, setSort] = useState<Sort>(readSort);
  const [survey, setSurvey] = useState<Set<string>>(readSurvey);
  // the daily check-in is fetched on its own schedule, NOT on the 10s pool poll:
  // reading a lapsed profile's panel rotates that profile's token, so the api
  // caches it for minutes and only a manual refresh forces a re-read.
  // Stale-While-Revalidate: seeded from localStorage so rows don't wipe to 'reading…'
  const [signin, setSignin] = useState<MinimaxSigninPayload | null>(() => readCachedMinimaxSignin());
  const [signinError, setSigninError] = useState<{ message: string; hint: string } | null>(null);
  const [signinBusy, setSigninBusy] = useState(false);
  const [devices, setDevices] = useState<readonly DeviceRow[]>([]);
  const [installDevices, setInstallDevices] = useState<readonly MinimaxInstallDeviceRow[]>([]);
  const [installDevicesBusy, setInstallDevicesBusy] = useState(false);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>(() => {
    try {
      return localStorage.getItem('monitor.minimax.claimDevice') || '';
    } catch {
      return '';
    }
  });

  const handleSelectDevice = useCallback((id: string) => {
    setSelectedDeviceId(id);
    try {
      localStorage.setItem('monitor.minimax.claimDevice', id);
    } catch {
      // ignore storage errors
    }
  }, []);

  const loadDevices = useCallback(async (): Promise<void> => {
    try {
      const res = await fetchDevices();
      setDevices(res.devices);
      setSelectedDeviceId((prev) => {
        if (prev && prev !== 'cloud' && res.devices.some((d) => d.id === prev && d.tailscaleIp)) {
          return prev;
        }
        const preferred =
          res.devices.find((d) => d.id === 'laptop-main' && d.tailscaleIp && d.online !== false) ??
          res.devices.find((d) => d.tailscaleIp && d.online !== false) ??
          res.devices.find((d) => d.tailscaleIp);
        return preferred?.id ?? 'cloud';
      });
    } catch {
      // device list error is surfaced on Devices tab
    }
  }, []);

  // written on every real change, same rule as the tab position: the 10s poll
  // re-reads the rows but never touches which column drives their order.
  useEffect(() => {
    writePosition(SORT_STORAGE_KEY, `${sort.key}:${sort.dir}`);
  }, [sort]);

  // and the same for the ticks: a poll or a reload must not drop one.
  useEffect(() => {
    writeSurvey(survey);
  }, [survey]);

  const toggleSurvey = useCallback((profile: string): void => {
    setSurvey((current) => {
      const next = new Set(current);
      if (next.has(profile)) next.delete(profile);
      else next.add(profile);
      return next;
    });
  }, []);

  const pressSort = useCallback((key: SortKey): void => {
    setSort((current) =>
      current.key === key ? { key, dir: current.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' },
    );
  }, []);

  const load = useCallback(async (): Promise<void> => {
    setBusy(true);
    try {
      const data = await fetchMinimaxStatus();
      writeCachedMinimaxProfiles(data);
      setState({ phase: 'ready', data });
    } catch (err) {
      const e = err as RequestError;
      setState((prev) => (prev.phase === 'ready' ? prev : { phase: 'error', message: e.message, hint: e.hint }));
    } finally {
      setBusy(false);
    }
  }, []);

  const loadInstallDevices = useCallback(async (): Promise<void> => {
    setInstallDevicesBusy(true);
    try {
      const res = await fetchMinimaxDevices();
      setInstallDevices(res.devices);
    } catch {
      // ignore transient errors; devices list remains visible
    } finally {
      setInstallDevicesBusy(false);
    }
  }, []);

  useLiveSync(
    ['minimax', 'devices'],
    () => {
      if (active) {
        void load();
        void loadSignin(false);
        void loadDevices();
        void loadInstallDevices();
      }
    },
    0,
  );

  useEffect(() => {
    if (!active) return;
    void load();
    void loadDevices();
    void loadInstallDevices();
    const timer = window.setInterval(() => void load(), REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [active, load, loadDevices, loadInstallDevices]);

  // one read when the tab opens (the api's minutes-long cache makes a re-entry
  // cheap), and a forced one only when the header refresh is pressed. a failure
  // is kept beside the last good answer rather than blanking the column, but it
  // is always SAID -- silently showing stale panels would be the worse lie.
  const loadSignin = useCallback(async (fresh = false): Promise<void> => {
    setSigninBusy(true);
    try {
      const res = await fetchMinimaxSignin(fresh);
      writeCachedMinimaxSignin(res);
      setSignin(res);
      setSigninError(null);
    } catch (err) {
      const e = err as RequestError;
      setSigninError({ message: e.message, hint: e.hint });
    } finally {
      setSigninBusy(false);
    }
  }, []);

  // keep in live sync with check-ins claimed elsewhere (e.g. bird's-eye Claim All)
  useEffect(() => {
    const onSigninEvent = (e: Event) => {
      const custom = e as CustomEvent<MinimaxSigninPayload>;
      if (custom.detail) {
        setSignin(custom.detail);
      }
    };
    window.addEventListener(MINIMAX_SIGNIN_EVENT, onSigninEvent);
    return () => window.removeEventListener(MINIMAX_SIGNIN_EVENT, onSigninEvent);
  }, []);

  useEffect(() => {
    if (!active) return;
    // Immediately seed with fresh localStorage snapshot in case another tab claimed
    const cached = readCachedMinimaxSignin();
    if (cached) setSignin(cached);
    void loadSignin();

    const onVisibility = () => {
      if (!document.hidden && active) {
        const freshCached = readCachedMinimaxSignin();
        if (freshCached) setSignin(freshCached);
        void loadSignin();
      }
    };
    window.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', onVisibility);

    return () => {
      window.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', onVisibility);
    };
  }, [active, loadSignin]);

  // every verb goes through the same shape: the helper's message is the verdict,
  // and the status is re-read afterwards whatever happened -- a refused switch
  // still changes which profile is live, and a successful one re-banks a token.
  const run = useCallback(
    async (
      label: string,
      call: () => Promise<{ ok: boolean; message: string; bankError?: string | null }>,
    ): Promise<void> => {
      setPending(label);
      setBanner(null);
      try {
        const result = await call();
        // a login that could not bank the sign-in it is about to overwrite is
        // not a success: that account's refresh chain dies with the approval.
        const lost = result.bankError
          ? ` -- but the account it replaces was NOT banked (${result.bankError}), so that one will need a fresh sign-in.`
          : '';
        setBanner({
          tone: result.ok && !result.bankError ? 'sent' : 'bad',
          title: result.ok ? (result.bankError ? `${label}, at a cost` : label) : `${label} refused`,
          body: `${result.message}${lost}`,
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

  // switch runs from the cloud now (POST /api/minimax/switch-live):
  // the server banks the outgoing head into the db first, flips
  // is_live, installs the target chain into the laptop's live files
  // over ssh and verifies the app picks it up -- so the pickup check
  // the helper route used to need lives server-side, and a switch the
  // app did not take is refused there, never reported as a success.
  const onSwitch = useCallback(
    (row: MinimaxProfileRow): Promise<void> =>
      run(`switch to ${row.email}`, async () => {
        const result = await switchMinimaxAccountLive(row.email);
        return {
          ...result,
          message: result.bankDetail ? `${result.message} ${result.bankDetail}` : result.message,
        };
      }),
    [run],
  );

  const onRenew = useCallback(
    (row: MinimaxProfileRow): Promise<void> =>
      run(`renew ${row.email}`, () => refreshMinimaxAccount(row.email)),
    [run],
  );

  // claim today's daily check-in reward. MiniMax answers the panel it just moved,
  // so the row is patched from the response instead of forcing a full re-read
  // (which would rotate every lapsed token again).
  const onClaim = useCallback(
    (row: MinimaxProfileRow): Promise<void> =>
      run(`claim ${row.email}'s check-in`, async () => {
        const result = await claimMinimaxSignin(
          row.email,
          selectedDeviceId && selectedDeviceId !== 'cloud' ? selectedDeviceId : undefined,
        );
        if (result.row) {
          setSignin((current) => {
            if (!current) return current;
            const rows = current.rows.map((r) => (r.email === result.profile ? (result.row as MinimaxSigninRow) : r));
            const updated = { ...current, rows, counts: signinCounts(rows) };
            writeCachedMinimaxSignin(updated);
            return updated;
          });
        }
        return result;
      }),
    [run],
  );

  // name the live sign-in. the email comes from this field when there is one;
  // an empty field is not a guess, it is "the helper can match this sign-in to a
  // profile it already holds" -- and when it cannot, the helper refuses by name.
  const onHarvest = useCallback(
    (): Promise<void> =>
      run('named this sign-in', async () => {
        const result = await harvestMinimaxAccount(typedEmail(email) ?? undefined);
        if (result.ok) setEmail('');
        return result;
      }),
    [email, run],
  );

  // the email is optional here on purpose: a device code is fine to burn without
  // one, and the sign-in then lands unnamed for onHarvest to name. what is NOT
  // fine is a half-typed address, because that would bank a profile under a typo.
  const onAdd = useCallback(
    (): Promise<void> => {
      const raw = email.trim();
      const stated = raw === '' ? undefined : (typedEmail(raw) ?? undefined);
      if (raw !== '' && !stated) {
        setBanner({
          tone: 'bad',
          title: 'that is not an account email',
          body: 'either type the full address you are about to approve as, or leave the field empty to sign in unnamed and press "name this sign-in" after MiniMax Code has the account. this panel never guesses an email from a nickname.',
        });
        return Promise.resolve();
      }
      return run(stated ? `add account ${stated}` : 'add account (unnamed)', async () => {
        const result = await startMinimaxLogin(stated);
        setEmail('');
        return { ok: true, message: result.detail };
      });
    },
    [email, run],
  );

  // a waiting add-account request blocks "add account" until its device code
  // dies on its own (5 min in the helper, 8 min in this panel). cancelling kills
  // the helper the api spawned and drops the code, so a fresh request can start
  // right away instead of waiting it out.
  const onCancelLogin = useCallback(
    (): Promise<void> =>
      run('cancel the sign-in request', async () => {
        const result = await cancelMinimaxLogin();
        return { ok: result.ok, message: result.message };
      }),
    [run],
  );

  if (state.phase === 'loading') return <p className="dim accounts-note">asking the minimax helper…</p>;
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
  const chip = live.signedIn && !live.expired ? LIVE_CHIP['signed-in'] : live.signedIn ? LIVE_CHIP.expired : LIVE_CHIP['signed-out'];
  const login = data.login;
  // a code is only worth showing while an approval can still happen: MiniMax
  // kills a device code after 300s, so a failed/timeout phase carries a link
  // that answers "Invalid authorization link" -- history text, never a prompt.
  const loginAwaiting = login !== null && login.phase === 'waiting';
  const loginFresh = login !== null && Date.now() - Date.parse(login.updatedAt) < PHASE_LIVE_MS;
  // only show login banner if an approval is awaiting or fresh; never show days-old stale phases
  const loginOpen = login !== null && login.phase !== 'authorized' && (loginAwaiting || loginFresh);
  const dead = data.profiles.filter((p) => p.grantDead).length;
  // a sign-in the app is holding that no profile owns yet: either the user signed
  // in inside MiniMax Code by hand, or an "add account" went out with no email.
  // offering "name this sign-in" is the only honest button -- the helper banks it,
  // this panel does not guess an email. MiniMax only reports the nickname and a
  // numeric id, which is what the field shows you so you know which one it is.
  const adoptable = live.signedIn && live.email === null;
  const sortColumn = SORT_COLUMNS.find((c) => c.key === sort.key) ?? SORT_COLUMNS[0];
  const signinByEmail = new Map((signin?.rows ?? []).map((r) => [r.email, r]));
  const rows = sortRows(data.profiles, sort, signinByEmail);

  // Credit pool metrics across all accounts
  const signinRows = signin?.rows ?? [];
  const poolRows = signinRows.filter((r) => r.creditsTotal !== null);
  const poolUnreadable = signinRows.filter((r) => r.creditsTotal === null);
  const totalPoints = poolRows.reduce((acc, r) => acc + (r.creditsTotal ?? 0), 0);
  const poolFree = poolRows.reduce((acc, r) => acc + (r.creditsFree ?? 0), 0);
  const poolPurchased = poolRows.reduce((acc, r) => acc + (r.creditsPurchased ?? 0), 0);
  const poolTooltip =
    `Real credit pool across ${poolRows.length} account(s): ${poolFree.toLocaleString()} free + ${poolPurchased.toLocaleString()} purchased` +
    (poolUnreadable.length > 0
      ? ` -- ${poolUnreadable.length} unreadable: ${poolUnreadable.map((r) => `${r.email} (${r.creditsDetail ?? r.detail ?? 'no reason reported'})`).join('; ')}`
      : '');
  // the check-in column header states the zone the reward is granted in (what
  // decides when "today" rolls over) and how stale this read is.
  const signinTitle = signin
    ? `daily check-in for ${signin.timezoneId}, read ${stamp(signin.checkedAt)} · ${signin.counts.claimedToday} checked in, ${signin.counts.claimable} claimable${
        signin.counts.unreadable > 0 ? `, ${signin.counts.unreadable} unreadable` : ''
      }`
    : 'daily check-in has not been read yet';

  return (
    <div className="accounts-wrap">
      <div className="accounts-head">
        <span className={cx('accounts-chip', chip.tone)}>{chip.label}</span>
        <span className="accounts-title">minimax code accounts</span>
        <span className="accounts-sub">
          {data.counts.profiles} profile(s)
          {dead > 0 ? ` · ${dead} needing a new sign-in` : ''} ·{' '}
          {data.app.running ? `app running (${data.app.windows ?? '?'} windows)` : 'app not running'}
        </span>
        <span className="grow" />
        <label className={cx('accounts-field', adoptable && 'is-needed')}>
          <span className="accounts-field-label">{adoptable ? 'name it as' : 'account email'}</span>
          <input
            className="accounts-input"
            type="email"
            value={email}
            placeholder={adoptable ? 'the address you approved this sign-in with' : 'optional — you@example.com'}
            onChange={(event) => setEmail(event.target.value)}
            disabled={pending !== null}
            spellCheck={false}
            autoComplete="off"
          />
        </label>
        {adoptable && (
          <button
            type="button"
            className="accounts-action"
            onClick={() => void onHarvest()}
            disabled={pending !== null}
            title={
              typedEmail(email)
                ? 'bank the live sign-in under the email you typed'
                : 'bank the live sign-in under a stored profile it already matches; type an email if the pool does not know this one yet'
            }
          >
            {pending === 'named this sign-in' ? 'naming…' : 'name this sign-in'}
          </button>
        )}
        <button
          type="button"
          className="accounts-action"
          onClick={() => void onAdd()}
          disabled={pending !== null || data.loginHelperRunning || login?.phase === 'waiting'}
          title="open a device-code sign-in in the browser. with an email above it, the profile is created before the grant; with the field empty, the sign-in lands unnamed and you name it next"
        >
          {pending !== null && pending.startsWith('add account') ? 'launching…' : 'add account'}
        </button>
        <LastUpdatedBadge checkedAt={signin?.checkedAt ?? data.checkedAt} loading={busy || signinBusy} />
      </div>

      <div
        className="accounts-devices-strip"
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: '8px',
          padding: '8px 12px',
          marginBottom: '10px',
          borderRadius: '8px',
          border: '1px solid var(--border, rgba(128,128,128,0.2))',
          background: 'var(--surface-2, rgba(128,128,128,0.05))',
          fontSize: '12px',
        }}
      >
        <span className="muted" style={{ fontWeight: 600 }}>
          devices:
        </span>
        {installDevices.length === 0 ? (
          <span className="muted">{installDevicesBusy ? 'probing devices…' : 'no workstations'}</span>
        ) : (
          installDevices.map((d) => {
            const pillClass = !d.online
              ? 'is-past'
              : d.installed === true
                ? 'is-live'
                : 'is-warn';
            const statusText = !d.online
              ? 'offline'
              : d.installed === true
                ? d.appRunning
                  ? 'installed · running'
                  : 'installed'
                : d.installed === false
                  ? 'not installed'
                  : 'unknown';
            return (
              <span
                key={d.id}
                className={cx('accounts-pill', pillClass)}
                title={`${d.name}${d.ip ? ` (${d.ip})` : ''} — ${d.detail}`}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  padding: '2px 8px',
                  borderRadius: '999px',
                  fontSize: '11.5px',
                  border: '1px solid var(--border, rgba(128,128,128,0.25))',
                }}
              >
                <strong style={{ fontWeight: 600 }}>{d.name}</strong>
                <span className="muted">{statusText}</span>
                {d.liveEmail && (
                  <span className="mono" style={{ opacity: 0.85 }}>
                    ({d.liveEmail})
                  </span>
                )}
              </span>
            );
          })
        )}
        <button
          type="button"
          className="accounts-action"
          onClick={() => void loadInstallDevices()}
          disabled={installDevicesBusy}
          style={{ marginLeft: 'auto', padding: '2px 8px', fontSize: '11px' }}
          title="re-probe tailnet workstations for MiniMax Code installation"
        >
          {installDevicesBusy ? 'checking…' : 'check devices'}
        </button>
      </div>

      <MinimaxDailyRewards
        signin={signin}
        signinError={signinError}
        signinLoading={signinBusy}
        devices={devices}
        selectedDeviceId={selectedDeviceId}
        onSelectDevice={handleSelectDevice}
        onSigninChange={(next) => setSignin(next)}
        onAfterClaimAll={() => {
          void load();
          void loadSignin(false);
        }}
      />

      {loginOpen && login && (
        <div
          className={cx('accounts-banner', loginFresh ? (PHASE_TONE[login.phase] ?? 'is-sent') : 'is-past')}
          role="status"
        >
          {login.code && loginAwaiting && (
            <span className="accounts-code" title="the user code MiniMax is asking you to enter">
              {login.code}
            </span>
          )}
          <span>
            <strong>{loginFresh ? login.phase : `${login.phase} (last attempt)`}</strong> — {login.message}
            {loginFresh && login.phase === 'needs-name' && adoptable
              ? ' — name it right here: type the address in the field above and press "name this sign-in".'
              : ''}
            {login.email ? ` · ${login.email}` : ''}
            {login.url && loginAwaiting ? ' · ' : ''}
            {login.url && loginAwaiting && (
              <a className="accounts-link" href={login.url} target="_blank" rel="noreferrer">
                open the approval page
              </a>
            )}
            {loginAwaiting && (
              <>
                {' · '}
                <button
                  type="button"
                  className="accounts-link"
                  onClick={() => void onCancelLogin()}
                  disabled={pending !== null}
                  title="kill the waiting helper and drop the device code, so add account can start a fresh request right away"
                >
                  {pending === 'cancel the sign-in request' ? 'cancelling…' : 'cancel request'}
                </button>
              </>
            )}
            <span className="accounts-ago"> (updated {stamp(login.updatedAt)})</span>
          </span>
        </div>
      )}

      {/* the app is holding a credential the pool cannot name. MiniMax's own
          answer for a google-bound account is a nickname and a number, so this
          shows exactly what it will not tell you, and what you have to add. */}
      {adoptable && !(loginFresh && login?.phase === 'needs-name') && (
        <div className="accounts-banner is-warn" role="status">
          <strong>this sign-in has no name on it</strong> — MiniMax Code is holding{' '}
          {live.displayName ? <code>{live.displayName}</code> : 'an account'}
          {live.realUserID ? ` (id ${live.realUserID})` : ''}, which no stored profile owns, so nothing here can
          switch back to it later. type its email above and press "name this sign-in".{' '}
          {live.identityError ? (
            <em>
              MiniMax would not even answer for it: {live.identityError}
            </em>
          ) : (
            <em>MiniMax reports no email of its own for a google-bound account — that address has to be yours.</em>
          )}
        </div>
      )}

      {banner && (
        <div className={cx('accounts-banner', banner.tone === 'sent' ? 'is-sent' : 'is-bad')} role="status">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', width: '100%' }}>
            <span>
              <strong>{banner.title}</strong> — {banner.body}
            </span>
            <button
              type="button"
              className="accounts-link"
              style={{ marginLeft: '12px', background: 'transparent', border: 'none', cursor: 'pointer', opacity: 0.8 }}
              onClick={() => setBanner(null)}
              title="dismiss"
            >
              ✕
            </button>
          </div>
        </div>
      )}

      {signinError && (
        <div className="accounts-banner is-bad" role="status">
          <strong>daily check-in could not be read</strong> — {signinError.message}. {signinError.hint}
        </div>
      )}

      <dl className="accounts-facts">
        <div>
          <dt>live account</dt>
          <dd className={cx((!live.signedIn || live.email === null) && 'is-warn')} title={live.detail}>
            {live.signedIn
              ? (live.email ?? (live.displayName ? `unnamed — "${live.displayName}"` : 'an account no profile owns yet'))
              : live.status ?? 'unknown'}
          </dd>
        </div>
        <div>
          <dt>live token</dt>
          <dd className={cx(live.expired && 'is-warn')}>
            {live.expiresInSeconds === null
              ? 'no token'
              : live.expired
                ? `expired ${span(live.expiresInSeconds)} ago`
                : `renews in ${span(live.expiresInSeconds)}`}
          </dd>
        </div>
        <div>
          <dt>generation</dt>
          <dd title="the app only reads a credential whose generation matches auth-state.json">
            {live.generation ?? '--'}
            {live.tokenFingerprint ? ` · key ${live.tokenFingerprint}` : ''}
          </dd>
        </div>
        <div>
          <dt>active profile</dt>
          {/* the helper's own pointer says which PROFILE it last installed. while
              the app holds an unnamed sign-in that pointer is true but no longer
              describes the live account, and the panel has to say so. */}
          <dd className={cx(data.rebankedProfile && 'is-live', adoptable && 'is-warn')}>
            {data.active ?? '--'}
            {adoptable ? ' · not what the app is holding' : ''}
            {data.rebankedProfile ? ` · re-banked ${data.rebankedProfile}` : ''}
          </dd>
        </div>
        <div>
          <dt>auth files</dt>
          <dd title={live.credentialFile ?? undefined}>{data.namespaceHome ?? '--'}</dd>
        </div>
        <div>
          <dt>profiles live in</dt>
          <dd title={data.helper}>{data.accountRoot ?? '--'}</dd>
        </div>
        <div>
          <dt style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
            <span style={{ display: 'inline-flex', width: '12px', height: '12px', color: 'var(--amber, #f59e0b)' }}>
              <PointsSparkleIcon />
            </span>
            <span>total credit pool</span>
          </dt>
          <dd title={poolTooltip}>
            {signin ? (
              <>
                <strong style={{ color: 'var(--amber, #f59e0b)' }}>
                  {totalPoints.toLocaleString(undefined, { maximumFractionDigits: 0 })}
                </strong>
                <span className="dim"> pts</span>
                {poolRows.length > 0 && (
                  <span className="dim" style={{ fontSize: '11px', marginLeft: '6px' }}>
                    ({poolFree.toLocaleString()} free{poolPurchased > 0 ? ` + ${poolPurchased.toLocaleString()} pur` : ''})
                  </span>
                )}
                {poolUnreadable.length > 0 && (
                  <span className="is-warn" style={{ fontSize: '11px', marginLeft: '6px' }}>
                    · {poolUnreadable.length} unreadable
                  </span>
                )}
              </>
            ) : signinBusy ? (
              <span className="dim">reading…</span>
            ) : (
              <span className="dim">--</span>
            )}
          </dd>
        </div>
      </dl>

      <div className="accounts-history-head">
        <span className="accounts-history-title">stored accounts</span>
        <span className="accounts-history-sub">
          {data.profiles.length === 0
            ? 'nothing banked yet — press "add account" (type an email first to name it up front, or leave it empty and name the sign-in after)'
            : `${data.profiles.length} account(s)${
                signin ? ` · ${totalPoints.toLocaleString(undefined, { maximumFractionDigits: 0 })} pool pts` : ''
              } · press a row to switch · sorted by ${sortColumn.label} ${
                sort.dir === 'asc' ? '↑' : '↓'
              }`}
        </span>
      </div>

      {data.profiles.length > 0 && (
        <table className="accounts-table">
          <thead>
            <tr>
              <th className="accounts-chk-head" title="tick a profile to mark it as surveyed -- kept in this browser">
                survey
              </th>
              {SORT_COLUMNS.filter((c) => c.key !== 'checkin' && c.key !== 'streak' && c.key !== 'credits').map((column) => (
                <SortHeader key={column.key} column={column} sort={sort} onPress={pressSort} />
              ))}
              {(() => {
                const checkinCol = SORT_COLUMNS.find((c) => c.key === 'checkin')!;
                const active = sort.key === 'checkin';
                return (
                  <th
                    aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
                    className={cx('accounts-checkin-head', active && 'is-sorted', signinBusy && 'is-busy')}
                    title={signinTitle}
                  >
                    <button
                      type="button"
                      className="accounts-sort"
                      onClick={() => pressSort('checkin')}
                      title={
                        active
                          ? `${checkinCol.title} -- sorted ${sort.dir === 'asc' ? 'claimable first' : 'unclaimed/unreadable first'}, press to reverse`
                          : `${checkinCol.title} (press to sort by check-in status)`
                      }
                    >
                      {checkinCol.label}
                      {signinBusy && (
                        <span className="accounts-head-revalidating-dot" title="re-checking live state…" />
                      )}
                      <span className={cx('accounts-caret', active && `is-${sort.dir}`)} aria-hidden="true">
                        {active ? (sort.dir === 'asc' ? '▲' : '▼') : '↕'}
                      </span>
                    </button>
                  </th>
                );
              })()}
              {(() => {
                const streakCol = SORT_COLUMNS.find((c) => c.key === 'streak')!;
                const active = sort.key === 'streak';
                return (
                  <th
                    aria-sort={active ? (sort.dir === 'asc' ? 'descending' : 'ascending') : 'none'}
                    className={cx('accounts-streak-head', active && 'is-sorted', signinBusy && 'is-busy')}
                    title="consecutive check-in day / streak"
                  >
                    <button
                      type="button"
                      className="accounts-sort"
                      onClick={() => pressSort('streak')}
                      title={
                        active
                          ? `${streakCol.title} -- sorted ${sort.dir === 'asc' ? 'highest streak first' : 'lowest first'}, press to reverse`
                          : `${streakCol.title} (press to sort by streak)`
                      }
                    >
                      {streakCol.label}
                      {signinBusy && (
                        <span className="accounts-head-revalidating-dot" title="re-checking live state…" />
                      )}
                      <span className={cx('accounts-caret', active && `is-${sort.dir}`)} aria-hidden="true">
                        {active ? (sort.dir === 'asc' ? '▼' : '▲') : '↕'}
                      </span>
                    </button>
                  </th>
                );
              })()}
              {(() => {
                const creditsCol = SORT_COLUMNS.find((c) => c.key === 'credits')!;
                const active = sort.key === 'credits';
                return (
                  <th
                    aria-sort={active ? (sort.dir === 'asc' ? 'descending' : 'ascending') : 'none'}
                    className={cx('accounts-credits-head', active && 'is-sorted', signinBusy && 'is-busy')}
                    title="account credit pool: free + purchased credits remaining"
                  >
                    <button
                      type="button"
                      className="accounts-sort"
                      onClick={() => pressSort('credits')}
                      title={
                        active
                          ? `${creditsCol.title} -- sorted ${sort.dir === 'asc' ? 'highest credits first' : 'lowest first'}, press to reverse`
                          : `${creditsCol.title} (press to sort by credits)`
                      }
                    >
                      {creditsCol.label}
                      {signinBusy && (
                        <span className="accounts-head-revalidating-dot" title="re-checking live state…" />
                      )}
                      <span className={cx('accounts-caret', active && `is-${sort.dir}`)} aria-hidden="true">
                        {active ? (sort.dir === 'asc' ? '▼' : '▲') : '↕'}
                      </span>
                    </button>
                  </th>
                );
              })()}
              <th aria-label="actions" />
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const ticked = survey.has(row.email);
              const checkin = signinByEmail.get(row.email);
              return (
              <tr
                key={row.email}
                className={cx('accounts-row', STATE_TONE[row.state], switchedRow(row) && 'is-switched')}
                title={row.isActive ? 'the account you are switched into' : switchedRow(row) ? 'switched to today' : undefined}
              >
                <td className="accounts-chk-cell">
                  {/* a control, not a native input: the box has to look like
                      every other tick in this shell, so it is the mail list's
                      shape with the account pool's class. the row itself has no
                      click verb, so the tick needs no stopPropagation. */}
                  <span
                    className={cx('accounts-chk', ticked && 'is-checked')}
                    role="checkbox"
                    aria-checked={ticked}
                    aria-label={`mark ${row.email} as surveyed`}
                    tabIndex={0}
                    onClick={() => toggleSurvey(row.email)}
                    onKeyDown={(event) => {
                      if (event.key === ' ' || event.key === 'Enter') {
                        event.preventDefault();
                        toggleSurvey(row.email);
                      }
                    }}
                    title={
                      ticked
                        ? 'surveyed -- press to clear the tick'
                        : 'press to mark this account as surveyed (remembered in this browser)'
                    }
                  >
                    <CheckIcon />
                  </span>
                </td>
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
                  <span className={cx('accounts-state', STATE_TONE[row.state] ?? 'is-stored')} title={row.grantDeadReason ?? undefined}>
                    {row.state}
                  </span>
                </td>
                <td className={cx(row.expired && 'is-warn', row.grantDead && 'is-warn')}>{tokenText(row)}</td>
                <td className="dim">{savedAgo(row.savedAt)}</td>
                <td className="accounts-mono" title="MiniMax realUserID — the stable id this account is anchored by, and what makes two sign-ins the same account">
                  {row.realUserID ?? '--'}
                </td>
                <td className="accounts-mono" title={`generation ${row.generation ?? '--'} · ${row.folder ?? '(no folder)'}`}>
                  {row.tokenFingerprint ?? '--'}
                </td>
                <td className="accounts-checkin" title={checkin?.detail ?? undefined}>
                  {checkin === undefined ? (
                    // no answer for this profile: either the read is still out,
                    // or it came back before this profile existed (a fresh
                    // sign-in). say which, never a bare blank.
                    <span className={cx('accounts-signin', signinBusy ? 'is-reading' : 'is-unknown')}>
                      {signinBusy ? 'reading…' : 'not read'}
                    </span>
                  ) : checkin.status === null ? (
                    <span className="accounts-signin is-unreadable">unreadable</span>
                  ) : (
                    <span
                      className={cx(
                        'accounts-signin',
                        `is-${checkin.status}`,
                        signinBusy && 'is-revalidating',
                      )}
                      title={signinBusy ? `${signinTitle} (re-checking…)` : signinTitle}
                    >
                      {SIGNIN_LABEL[checkin.status] ?? checkin.status}
                      {checkin.status === 'claimable' || checkin.status === 'claimed' ? (
                        <span className="accounts-signin-points">
                          {checkin.status === 'claimed' ? '·' : '+'}
                          {checkin.points ?? 0} pts
                        </span>
                      ) : null}
                    </span>
                  )}
                </td>
                <td
                  className="accounts-streak"
                  title={
                    checkin?.dayNo !== null && checkin?.dayNo !== undefined
                      ? `day ${checkin.dayNo} consecutive check-in${signinBusy ? ' (re-checking…)' : ''}`
                      : undefined
                  }
                >
                  {checkin?.dayNo !== null && checkin?.dayNo !== undefined ? (
                    <span className={cx('accounts-streak-badge', signinBusy && 'is-revalidating')}>
                      <span className="accounts-streak-flame" aria-hidden="true">🔥</span>
                      day {checkin.dayNo}
                    </span>
                  ) : (
                    <span className="dim">--</span>
                  )}
                </td>
                <td
                  className="accounts-credits"
                  title={
                    checkin?.creditsTotal !== null && checkin?.creditsTotal !== undefined
                      ? `${(checkin.creditsFree ?? 0).toLocaleString()} free + ${(checkin.creditsPurchased ?? 0).toLocaleString()} purchased credits`
                      : checkin?.creditsDetail ?? checkin?.detail ?? 'credit pool not reported'
                  }
                >
                  {checkin?.creditsTotal !== null && checkin?.creditsTotal !== undefined ? (
                    <span style={{ color: 'var(--amber, #f59e0b)', fontWeight: 600 }}>
                      {checkin.creditsTotal.toLocaleString(undefined, { maximumFractionDigits: 0 })}
                      <span className="dim" style={{ fontWeight: 400, marginLeft: '3px', fontSize: '11px' }}>pts</span>
                    </span>
                  ) : checkin === undefined ? (
                    <span className="dim">{signinBusy ? 'reading…' : '--'}</span>
                  ) : (
                    <span className="dim" title={checkin.creditsDetail ?? checkin.detail ?? undefined}>--</span>
                  )}
                </td>
                <td className="accounts-verbs">
                  {row.grantDead || row.state === 'missing-credential' ? (
                    <button
                      type="button"
                      className="accounts-verb is-again"
                      onClick={() => {
                        const popup = window.open('about:blank', '_blank');
                        void run(`sign ${row.email} in again`, async () => {
                          try {
                            const result = await startMinimaxLogin(row.email);
                            if (result.url) {
                              if (popup && !popup.closed) {
                                popup.location.href = result.url;
                              } else {
                                window.open(result.url, '_blank', 'noopener,noreferrer');
                              }
                            } else if (popup && !popup.closed) {
                              popup.close();
                            }
                            return { ok: true, message: result.detail };
                          } catch (err) {
                            if (popup && !popup.closed) popup.close();
                            throw err;
                          }
                        });
                      }}
                      disabled={pending !== null || data.loginHelperRunning}
                      title="this refresh chain is spent: MiniMax refuses it, so the only way back is a new browser sign-in"
                    >
                      sign in again
                    </button>
                  ) : (
                    <>
                      {checkin?.status === 'claimable' && (
                        <button
                          type="button"
                          className="accounts-verb is-claim"
                          onClick={() => void onClaim(row)}
                          disabled={pending !== null}
                          title={`claim today's check-in reward for ${row.email} -- a repeat press is a safe no-op, MiniMax answers "already claimed"`}
                        >
                          {pending === `claim ${row.email}'s check-in` ? 'claiming…' : 'claim'}
                        </button>
                      )}
                      <button
                        type="button"
                        className="accounts-verb"
                        onClick={() => void onSwitch(row)}
                        disabled={pending !== null || row.isLive}
                        title="bank the account the app is holding, then install this profile's credential pair"
                      >
                        {pending === `switch to ${row.email}` ? 'switching…' : row.isLive ? 'this one' : 'switch'}
                      </button>
                      <button
                        type="button"
                        className="accounts-verb"
                        onClick={() => void onRenew(row)}
                        disabled={pending !== null}
                        title="ask MiniMax to renew this profile's access token (rotates its refresh token)"
                      >
                        {pending === `renew ${row.email}` ? 'renewing…' : 'renew'}
                      </button>
                    </>
                  )}
                </td>
              </tr>
              );
            })}
          </tbody>
        </table>
      )}

      <p className="accounts-note dim">
        MiniMax Code signs in one account per data dir, and MiniMax <em>rotates refresh tokens</em> — the running app
        owns the chain. this panel keeps every stored profile at its own chain head (that is what re-banks on each
        read), banks the outgoing account before a switch, and never offers "switch" on a profile whose chain the
        server already refused. switching needs no restart: the app re-reads{" "}
        <code>auth.json</code> + <code>auth-state.json</code> every 250ms. a sign-in only joins the pool once an email
        is on it, and MiniMax will not supply one for an account bound to Google — so state it in the field above,
        either before <em>add account</em> or with <em>name this sign-in</em> afterwards. the check-in column reads
        MiniMax&apos;s own seven-day panel in your local zone (the zone is what decides when <em>today</em> rolls
        over) and is cached for minutes, because reading a lapsed profile renews its token first — so the tab opens
        on the cache and the header refresh forces a fresh read. press <em>claim</em> while a chip says ready.
      </p>
    </div>
  );
}
