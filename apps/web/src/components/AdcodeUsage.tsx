import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { fetchAdcodeUsage, RequestError, type AdcodeUsagePayload, type AdcodeUsageWindow } from '../api';
import { cx } from '../cx';
import { RefreshIcon } from './icons';
import { LastUpdatedBadge } from './LastUpdatedBadge';

/**
 * ADCode's AI allowance, as bars.
 *
 * This is the same data ADCode shows in its own "AI usage" dialog: a rolling
 * session window (credits.plan.sessionHours) and a weekly one, both measured in
 * credits. The helper reads it -- adcode.bluethenics.com\adcode-account.ps1
 * `usage` mints an id token from the profile's refresh chain and asks the
 * backend; this panel only draws what came back.
 *
 * The read is not free (a Firebase refresh plus an API call), so it does NOT
 * ride the accounts poll: it loads once when the tab opens and only re-reads
 * when the button is pressed. The api caches a minute per profile on top of
 * that.
 */

type State =
  | { phase: 'loading' }
  | { phase: 'error'; message: string; hint: string; stale: AdcodeUsagePayload | null }
  | { phase: 'ready'; data: AdcodeUsagePayload };

/** how full a window is decides the colour, the same way it would in the app:
 * a nearly-spent window is the one that matters, and it says so in red. shared
 * with the accounts table, so a compact cell and the full bar agree on colour. */
export function tone(window: AdcodeUsageWindow, blocked: boolean): 'ok' | 'warn' | 'bad' {
  if (blocked) return 'bad';
  if (window.percent >= 90) return 'bad';
  if (window.percent >= 70) return 'warn';
  return 'ok';
}

function credits(value: number): string {
  return value.toLocaleString(undefined, { maximumFractionDigits: 1 });
}

/** a countdown to the window's refill, in the operator's own clock. */
function resetIn(iso: string | null): string {
  if (!iso) return 'no reset time reported';
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return 'no reset time reported';
  const seconds = Math.round((at - Date.now()) / 1000);
  if (seconds <= 0) return 'refilling now';
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3600);
  const minutes = Math.round((seconds % 3600) / 60);
  if (days > 0) return `refills in ${days}d ${hours}h`;
  if (hours > 0) return `refills in ${hours}h ${minutes}m`;
  return `refills in ${Math.max(1, minutes)}m`;
}

function Bar({
  label,
  hint,
  window,
  blocked,
}: {
  label: string;
  hint?: string;
  window: AdcodeUsageWindow;
  blocked: boolean;
}): ReactNode {
  const kind = tone(window, blocked);
  const width = Math.max(0, Math.min(100, window.percent));
  return (
    <div className="usage-bar">
      <div className="usage-bar-head">
        <span className="usage-bar-label" title={hint}>
          {label}
        </span>
        <span className="usage-bar-value">
          {credits(window.spent)} / {credits(window.limit)} credits
        </span>
        <span className={cx('usage-bar-percent', `is-${kind}`)}>{window.percent.toFixed(2)}%</span>
      </div>
      <div
        className="usage-track"
        role="img"
        aria-label={`${label}: ${window.percent.toFixed(2)} percent used, ${credits(window.remaining)} credits left`}
      >
        <span className={cx('usage-fill', `is-${kind}`)} style={{ width: `${width}%` }} />
      </div>
      <div className="usage-bar-foot">
        <span>{credits(window.remaining)} credits left</span>
        <span title={window.resetsAt ?? undefined}>{resetIn(window.resetsAt)}</span>
      </div>
    </div>
  );
}

/** the two allowance windows as full bars. the accounts table reuses this for
 *  an expanded row, so the live panel and the pool draw identically. */
export function UsageBars({ data }: { data: AdcodeUsagePayload }): ReactNode {
  if (data.unlimited) {
    return (
      <p className="accounts-note dim">
        this account's plan is uncapped — the server reports no session or weekly window to spend.
      </p>
    );
  }
  return (
    <div className="usage-bars">
      <Bar
        label={`session · ${data.plan.sessionHours ?? 5}h`}
        hint="the rolling session window ADCode enforces (credits.plan.sessionHours)"
        window={data.session}
        blocked={data.blocked}
      />
      <Bar
        label="weekly"
        hint="the seven-day window that refills the session allowance"
        window={data.weekly}
        blocked={data.blocked}
      />
    </div>
  );
}

export default function AdcodeUsage({ active, profile }: { active: boolean; profile: string | null }): ReactNode {
  const [state, setState] = useState<State>({ phase: 'loading' });
  const [busy, setBusy] = useState(false);

  const load = useCallback(
    async (fresh = false): Promise<void> => {
      if (!profile) return;
      setBusy(true);
      try {
        setState({ phase: 'ready', data: await fetchAdcodeUsage(profile, fresh) });
      } catch (err) {
        const e = err as RequestError;
        // a failed re-read keeps the last good bars on screen rather than
        // blanking the panel -- but the failure is printed beside them, never
        // swallowed.
        setState((current) => ({
          phase: 'error',
          message: e.message,
          hint: e.hint,
          stale: current.phase === 'ready' ? current.data : null,
        }));
      } finally {
        setBusy(false);
      }
    },
    [profile],
  );

  useEffect(() => {
    if (!active || !profile) return;
    void load();
  }, [active, profile, load]);

  if (!profile) {
    return (
      <p className="dim accounts-note">
        no account to read AI usage for — sign in inside ADCode and bank it, or switch to a stored profile.
      </p>
    );
  }

  const data = state.phase === 'ready' ? state.data : state.phase === 'error' ? state.stale : null;
  const kind = data ? (state.phase === 'error' ? 'bad' : data.unlimited ? 'ok' : data.blocked ? 'bad' : 'ok') : 'ok';

  return (
    <div className="usage-panel">
      <div className="usage-head">
        <span className="usage-title">ai usage</span>
        <span className={cx('usage-chip', `is-${kind}`)} title={data?.checkedAt ?? undefined}>
          {state.phase === 'loading'
            ? 'reading…'
            : data?.unlimited
              ? 'unlimited plan'
              : data?.blocked
                ? 'blocked'
                : data
                  ? 'available'
                  : 'unreadable'}
        </span>
        <span className="usage-profile">{profile}</span>
        <span className="grow" />
        <LastUpdatedBadge checkedAt={data?.checkedAt} loading={state.phase === 'loading'} ttlMs={60_000} />
        <button
          type="button"
          className="icon-btn"
          onClick={() => void load(true)}
          disabled={busy}
          title="ask the helper to re-read the AI allowance now (skips the api's one-minute cache)"
        >
          <RefreshIcon spinning={busy} />
          <span className="sr-only">refresh adcode ai usage</span>
        </button>
      </div>

      {state.phase === 'error' && (
        <div className="accounts-banner is-bad" role="status">
          <strong>{state.message}</strong> — {state.hint}
          {state.stale ? ' showing the last reading it did get.' : ''}
        </div>
      )}

      {state.phase === 'loading' && !data && <p className="dim accounts-note">asking the adcode helper for the allowance…</p>}

      {data && <UsageBars data={data} />}
    </div>
  );
}
