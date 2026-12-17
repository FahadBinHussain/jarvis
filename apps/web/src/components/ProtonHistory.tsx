import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { fetchProtonHistory, RequestError, type ProtonHistoryPayload } from '../api';
import { cx } from '../cx';
import Notice from './Notice';
import { RefreshIcon } from './icons';

/**
 * Proton VPN switching history, newest first. The api parses the desktop
 * client's own logs; this renders them with color-coded rows based on the
 * connection day. Times are shown in the browser's local zone (the logs are UTC).
 */

const REFRESH_MS = 30_000;

type State =
  | { phase: 'loading' }
  | { phase: 'error'; message: string; hint: string }
  | { phase: 'ready'; data: ProtonHistoryPayload };

function span(seconds: number | null): string {
  if (seconds === null) return '--';
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  if (m < 60) return `${m}m ${seconds % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function formatEnded(endedIso: string | null, connectedIso: string): string {
  if (!endedIso) return 'not logged';
  const ended = new Date(endedIso);
  const conn = new Date(connectedIso);
  if (ended.toDateString() === conn.toDateString()) {
    return ended.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }
  return ended.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

const TRIGGERS: Record<string, string> = { CountriesServer: 'picked', Recent: 'recent', Auto: 'auto' };

export default function ProtonHistory({ active }: { active: boolean }): ReactNode {
  const [state, setState] = useState<State>({ phase: 'loading' });
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    setBusy(true);
    try {
      setState({ phase: 'ready', data: await fetchProtonHistory() });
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

  if (state.phase === 'loading') return <p className="dim proton-note">reading Proton VPN logs…</p>;
  if (state.phase === 'error') {
    return (
      <div className="proton-wrap">
        <Notice kind="bad" title={state.message} body={state.hint} />
        <button type="button" className="retry" onClick={() => void load()}>
          try again
        </button>
      </div>
    );
  }

  const { data } = state;
  return (
    <div className="proton-wrap">
      <div className="proton-head">
        <span className="proton-title">server switching history</span>
        <span className="proton-sub">
          {data.sessions.length} sessions · logs from {data.oldest ? formatDate(data.oldest) : '?'} to {data.newest ? formatDate(data.newest) : '?'} · {data.files.join(', ')}
        </span>
        <span className="grow" />
        <button type="button" className="icon-btn" onClick={() => void load()} disabled={busy} title="re-read the logs now">
          <RefreshIcon spinning={busy} />
          <span className="sr-only">refresh history</span>
        </button>
      </div>
      <p className="proton-note dim">
        the client rotates its logs, so history only goes back to the oldest file on disk. a session with no end time was
        never closed in the logs (still connected, or the client died).
      </p>
      <table className="proton-table">
        <thead>
          <tr>
            <th>connected</th>
            <th>server</th>
            <th>location</th>
            <th>how</th>
            <th>lasted</th>
            <th>ended</th>
          </tr>
        </thead>
        <tbody>
          {data.sessions.map((s, idx) => {
            const d = new Date(s.connectedAt);
            const dayIndex = d.getDay(); // 0 (Sun) .. 6 (Sat)
            const prevSession = idx > 0 ? data.sessions[idx - 1] : undefined;
            const prev = prevSession ? new Date(prevSession.connectedAt) : null;
            const isNewDay = prev !== null && prev.toDateString() !== d.toDateString();

            const dayName = d.toLocaleDateString([], { weekday: 'short' });
            const dateStr = d.toLocaleDateString([], { month: 'short', day: 'numeric' });
            const timeStr = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

            return (
              <tr
                key={`${s.connectedAt}-${s.server}`}
                className={cx(
                  'proton-row',
                  `proton-day-${dayIndex}`,
                  isNewDay && 'proton-day-boundary',
                  s.endedAt === null && 'is-open'
                )}
              >
                <td className="proton-connected-cell">
                  <span className="proton-day-badge">{dayName}</span>
                  <span className="proton-date-label">{dateStr}</span>{' '}
                  <span className="proton-time-label dim">{timeStr}</span>
                </td>
                <td className="proton-server">{s.server}</td>
                <td>{s.target ?? '--'}</td>
                <td>{s.trigger ? (TRIGGERS[s.trigger] ?? s.trigger) : '--'}</td>
                <td>{span(s.seconds)}</td>
                <td>{formatEnded(s.endedAt, s.connectedAt)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
