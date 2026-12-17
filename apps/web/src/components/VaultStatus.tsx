import { useCallback, useEffect, useState, type ReactNode } from 'react';
import {
  fetchVaultStatus,
  requestVaultUnlock,
  syncVault,
  RequestError,
  type VaultPayload,
  type VaultState,
  type VaultTransition,
} from '../api';
import { cx } from '../cx';
import Notice from './Notice';
import { RefreshIcon } from './icons';
import { LastUpdatedBadge } from './LastUpdatedBadge';

/**
 * Bitwarden vault state. The api asks the cli directly and replays the session
 * key's GRANTED ttl (the `session.ttl` file - 720 for a 12-hour approval), so
 * "unlocked" here means an agent could actually read a secret right now --
 * not merely that the cli process is alive.
 *
 * the transition log is the api's own: the cli keeps none, and one line per
 * observed change is what makes "when did it last lock" answerable. every row
 * also carries the grant and the window: an unlock row says how long it was
 * unlocked FOR, a lock row says how long it actually STAYED unlocked (and
 * flags it when that is shorter than the grant).
 *
 * "last sync" is the age of the cli's local cache, and it only moves when
 * something runs `bw sync`. there is no timer for that (sync needs a session,
 * and this vault is locked nearly all the time), so the cache is refreshed by
 * whatever is about to read it -- and by the button here.
 */

const REFRESH_MS = 10_000;
/** the helper's default: older than this and readers sync before reading. */
const STALE_SYNC_MS = 12 * 60 * 60 * 1000;

type State =
  | { phase: 'loading' }
  | { phase: 'error'; message: string; hint: string }
  | { phase: 'ready'; data: VaultPayload };

const VERDICT: Record<VaultState, { label: string; tone: string }> = {
  unlocked: { label: 'unlocked', tone: 'is-unlocked' },
  locked: { label: 'locked', tone: 'is-locked' },
  unauthenticated: { label: 'signed out', tone: 'is-signed-out' },
};

function ago(seconds: number | null): string {
  if (seconds === null) return '--';
  const min = Math.round(seconds / 60);
  if (min < 2) return 'just now';
  if (min < 60) return `${min}m ago`;
  const hours = Math.round(min / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function span(seconds: number | null): string {
  if (seconds === null) return '--';
  const abs = Math.abs(seconds);
  const min = Math.round(abs / 60);
  if (min < 60) return `${min}m`;
  const hours = Math.floor(min / 60);
  const rest = min % 60;
  return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
}

/** the grant, in words: "12 hours", "90 minutes". */
function grant(ttlMinutes: number | null | undefined): string {
  if (!ttlMinutes || ttlMinutes <= 0) return '--';
  if (ttlMinutes % 60 === 0) return `${ttlMinutes / 60} hour${ttlMinutes === 60 ? '' : 's'}`;
  return `${ttlMinutes} minutes`;
}

/** the grant, short: "12h", "90m". */
function grantShort(ttlMinutes: number | null | undefined): string {
  if (!ttlMinutes || ttlMinutes <= 0) return '--';
  if (ttlMinutes % 60 === 0) return `${ttlMinutes / 60}h`;
  return `${ttlMinutes}m`;
}

/**
 * The grant and the window for one history row.
 *
 * - unlock row: how long it was unlocked FOR ("unlocked for 12 hours").
 * - lock row: how long it actually STAYED unlocked ("after 5h 01m"), marked
 *   when that is shorter than the grant - that is the row that says "this was
 *   cut short" instead of pretending the grant simply ran out.
 */
function windowOf(h: VaultTransition): { text: string; title: string; early: boolean } {
  if (h.to === 'unlocked') {
    if (h.ttlMinutes) {
      return {
        text: `unlocked for ${grant(h.ttlMinutes)}`,
        title: `granted ${h.ttlMinutes} minutes`,
        early: false,
      };
    }
    return {
      text: 'grant unknown',
      title: 'this row was written before the grant was recorded',
      early: false,
    };
  }
  if (h.to === 'locked') {
    if (h.unlockedForSeconds === null || h.unlockedForSeconds === undefined) {
      return {
        text: '--',
        title: 'the unlock row that opened this window is not in the log',
        early: false,
      };
    }
    const early = h.expiredEarly === true;
    const title = h.ttlMinutes
      ? `stayed unlocked ${span(h.unlockedForSeconds)} of a ${grant(h.ttlMinutes)} grant${
          early ? ' - cut short' : ''
        }`
      : `stayed unlocked ${span(h.unlockedForSeconds)} (grant not recorded)`;
    return {
      text: `after ${span(h.unlockedForSeconds)}${early ? ' · early' : ''}`,
      title,
      early,
    };
  }
  return { text: '--', title: '', early: false };
}

function stamp(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export default function VaultStatus({ active }: { active: boolean }): ReactNode {
  const [state, setState] = useState<State>({ phase: 'loading' });
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [request, setRequest] = useState<{ tone: 'sent' | 'bad'; title: string; body: string } | null>(null);

  const load = useCallback(async (fresh = false): Promise<void> => {
    setBusy(true);
    try {
      const data = await fetchVaultStatus(fresh);
      setState({ phase: 'ready', data });
      if (data.state === 'unlocked') {
        setRequest(null);
      }
    } catch (err) {
      const e = err as RequestError;
      setState((prev) => (prev.phase === 'ready' ? prev : { phase: 'error', message: e.message, hint: e.hint }));
    } finally {
      setBusy(false);
    }
  }, []);

  const ask = useCallback(async (): Promise<void> => {
    setAsking(true);
    setRequest(null);
    try {
      const payload = await requestVaultUnlock();
      setRequest({ tone: 'sent', title: 'sent to your phone', body: payload.detail });
      void load(true);
    } catch (err) {
      const e = err as RequestError;
      setRequest({ tone: 'bad', title: e.message, body: e.hint });
    } finally {
      setAsking(false);
    }
  }, [load]);

  const runSync = useCallback(async (): Promise<void> => {
    setSyncing(true);
    setRequest(null);
    try {
      const payload = await syncVault();
      setRequest({
        tone: payload.ok ? 'sent' : 'bad',
        title: payload.ok ? 'vault cache' : `sync ${payload.action}`,
        body: payload.message,
      });
    } catch (err) {
      const e = err as RequestError;
      setRequest({ tone: 'bad', title: e.message, body: e.hint });
    } finally {
      setSyncing(false);
      // re-read lastSync even on refusal: the message is the helper's, the number
      // is still the cli's
      void load(true);
    }
  }, [load]);

  useEffect(() => {
    if (!active) return;
    void load(true);

    const inFlight =
      state.phase === 'ready' &&
      state.data.request &&
      (state.data.request.phase === 'requesting' ||
        state.data.request.phase === 'sent' ||
        state.data.request.phase === 'waiting' ||
        state.data.request.phase === 'unlocking');

    const intervalMs = inFlight || asking ? 2_000 : REFRESH_MS;

    const timer = window.setInterval(() => {
      if (!document.hidden) void load(Boolean(inFlight || asking));
    }, intervalMs);

    const onVisibility = () => {
      if (!document.hidden) void load(true);
    };

    window.addEventListener('focus', onVisibility);
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', onVisibility);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [active, load, asking, state]);

  if (state.phase === 'loading') return <p className="dim vault-note">asking the bitwarden cli…</p>;
  if (state.phase === 'error') {
    return (
      <div className="vault-wrap">
        <Notice kind="bad" title={state.message} body={state.hint} />
        <button type="button" className="retry" onClick={() => void load()}>
          try again
        </button>
      </div>
    );
  }

  const { data } = state;
  const verdict = VERDICT[data.state] ?? { label: data.state, tone: 'is-signed-out' };
  const sessionValue = !data.session.present
    ? 'no key on disk'
    : data.session.error
      ? data.session.error
      : data.session.expiresInSeconds !== null && data.session.expiresInSeconds > 0
        ? `valid · ${span(data.session.ageSeconds)} old · granted ${grantShort(data.session.ttlMinutes ?? 60)} · expires in ${span(data.session.expiresInSeconds)}`
        : 'expired';

  return (
    <div className="vault-wrap">
      <div className="vault-head">
        <span className={cx('vault-chip', verdict.tone)}>{verdict.label}</span>
        <span className="vault-title">bitwarden vault</span>
        <span className="vault-sub">{data.detail}</span>
        <span className="grow" />
        {data.state === 'unlocked' && (
          <button
            type="button"
            className="vault-unlock"
            onClick={() => void runSync()}
            disabled={syncing}
            title="run bw sync now (the helper refuses unless the vault is unlocked)"
          >
            {syncing ? 'syncing…' : 'sync now'}
          </button>
        )}
        {data.state !== 'unlocked' && (
          <button type="button" className="vault-unlock" onClick={() => void ask()} disabled={asking}>
            {asking ? 'sending…' : 'send to phone'}
          </button>
        )}
        <LastUpdatedBadge checkedAt={data.account.lastSync} label="VAULT SYNC" ttlMs={STALE_SYNC_MS} />
        <button type="button" className="icon-btn" onClick={() => void load(true)} disabled={busy} title="re-read the cli now">
          <RefreshIcon spinning={busy} />
          <span className="sr-only">refresh vault state</span>
        </button>
      </div>

      {data.request && (data.state !== 'unlocked' || data.request.phase === 'unlocked') && (
        <div
          className={cx(
            'vault-request',
            data.request.phase === 'timeout' || data.request.phase === 'failed' ? 'is-bad' : 'is-sent',
          )}
          role="status"
        >
          {data.request.code && (
            <span className="vault-request-code" title="must match the number on your phone">
              {data.request.code}
            </span>
          )}
          <span>
            <strong>{data.request.phase}</strong> — {data.request.message}
            {data.request.code ? ' · match this code with the one on your phone' : ''}
          </span>
        </div>
      )}

      {request && !data.request && data.state !== 'unlocked' && (
        <div className={cx('vault-request', request.tone === 'sent' ? 'is-sent' : 'is-bad')} role="status">
          <strong>{request.title}</strong> — {request.body}
        </div>
      )}

      <dl className="vault-facts">
        <div>
          <dt>account</dt>
          <dd>{data.account.email ?? '--'}</dd>
        </div>
        <div>
          <dt>server</dt>
          <dd title={data.account.server ?? undefined}>{data.account.server ?? '--'}</dd>
        </div>
        <div>
          <dt>session key</dt>
          <dd className={cx(data.session.error && 'is-warn', 'is-wrap')}>{sessionValue}</dd>
        </div>
        <div>
          <dt>last sync</dt>
          <dd
            className={cx(
              data.account.lastSyncAgeSeconds !== null &&
                data.account.lastSyncAgeSeconds * 1000 > STALE_SYNC_MS &&
                'is-warn',
            )}
            title="age of the cli's local cache: anything added or edited in the web vault after this is not on disk yet"
          >
            {data.account.lastSync
              ? `${ago(data.account.lastSyncAgeSeconds)} · ${stamp(data.account.lastSync)}`
              : 'never synced'}
          </dd>
        </div>
        <div>
          <dt>cli</dt>
          <dd>{data.cli.version ?? 'unknown version'}</dd>
        </div>
        <div>
          <dt>user id</dt>
          <dd className="vault-mono">{data.account.userId ?? '--'}</dd>
        </div>
      </dl>

      {data.state !== 'unlocked' && (
        <p className="vault-note dim">
          <em>send to phone</em> fires mainframe's 1-tap approval: an ntfy push with a match code, and the password comes
          back encrypted to a key that only exists here. approve on your phone and this panel flips on its own within{' '}
          {REFRESH_MS / 1000}s — nothing is unlocked until you tap.
        </p>
      )}

      {data.state === 'unlocked' && (
        <p className="vault-note dim">
          <em>sync now</em> pulls what the server has into the cli's local cache. env-sync, find-note and env-audit do the
          same before they read, but only once the cache is over 12h old — press it after adding or editing secrets in the
          web vault.
        </p>
      )}

      <div className="vault-history-head">
        <span className="vault-history-title">lock / unlock history</span>
        <span className="vault-history-sub">
          {data.historyError
            ? data.historyError
            : data.history.length === 0
              ? `nothing recorded yet — the api writes one line per state change to ${data.historyFile ?? '(no path)'}`
              : `${data.history.length} transition(s) · newest first`}
        </span>
      </div>

      {data.history.length > 0 && (
        <table className="vault-table">
          <thead>
            <tr>
              <th>when</th>
              <th>change</th>
              <th>caller / identity</th>
              <th>session</th>
              <th>ago</th>
            </tr>
          </thead>
          <tbody>
            {data.history.map((h, idx) => {
              const win = windowOf(h);
              return (
                <tr key={`${h.at}-${idx}`} className={cx('vault-row', h.to === 'unlocked' ? 'is-unlocked' : 'is-locked')}>
                  <td className="vault-when">{stamp(h.at)}</td>
                  <td>
                    <span className="vault-from">{h.from}</span>
                    <span className="vault-arrow"> → </span>
                    <span className={cx('vault-to', h.to === 'unlocked' ? 'is-unlocked' : 'is-locked')}>{h.to}</span>
                  </td>
                  <td className="vault-identity">
                    {h.agent || h.context ? (
                      <div className="vault-caller-wrap">
                        <span className={cx('vault-caller-icon', `is-${h.agent ?? 'cli'}`)}>
                          {h.agent === 'browser' ? '🌐' : h.agent === 'system' ? '⏱️' : h.agent === 'cli' ? '💻' : '🤖'}
                        </span>
                        <div className="vault-caller-meta">
                          <span className="vault-caller-agent">
                            {h.agent ?? 'cli'}
                            {h.model ? <span className="vault-caller-model">({h.model})</span> : null}
                          </span>
                          {h.context ? (
                            <span className="vault-caller-context" title={h.host ? `${h.context} @ ${h.host}` : h.context}>
                              {h.context}
                              {h.host ? <span className="vault-caller-host"> @ {h.host}</span> : null}
                            </span>
                          ) : null}
                        </div>
                      </div>
                    ) : (
                      <span className="vault-caller-empty">—</span>
                    )}
                  </td>
                  <td className={cx('vault-window', win.early && 'is-early')} title={win.title}>
                    {win.text}
                  </td>
                  <td className="dim">{ago(Math.round((Date.now() - Date.parse(h.at)) / 1000))}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}
