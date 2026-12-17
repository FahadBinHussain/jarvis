import { useCallback, useRef, useState, type ReactNode } from 'react';
import {
  claimMinimaxSignin,
  type DeviceRow,
  type MinimaxSigninPayload,
  type MinimaxSigninRow,
} from '../api';
import { cx } from '../cx';
import { writeCachedMinimaxSignin } from '../persist';
import { CheckmarkDoneIcon, FlameStreakIcon, PointsSparkleIcon, RefreshIcon } from './icons';

interface ClaimLogItem {
  id: string;
  email: string;
  status: 'claimed' | 'already-claimed' | 'failed';
  points?: number | null;
  dayNo?: number | null;
  message?: string;
  timestamp: string;
}

interface ClaimAllState {
  running: boolean;
  total: number;
  completed: number;
  currentEmail: string | null;
  claimedCount: number;
  alreadyCount: number;
  failedCount: number;
  pointsAdded: number;
  log: ClaimLogItem[];
  doneMessage: string | null;
}

const INITIAL_CLAIM_STATE: ClaimAllState = {
  running: false,
  total: 0,
  completed: 0,
  currentEmail: null,
  claimedCount: 0,
  alreadyCount: 0,
  failedCount: 0,
  pointsAdded: 0,
  log: [],
  doneMessage: null,
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface MinimaxDailyRewardsProps {
  signin: MinimaxSigninPayload | null;
  signinError: { message: string; hint: string } | null;
  signinLoading: boolean;
  devices: readonly DeviceRow[];
  selectedDeviceId: string;
  onSelectDevice: (id: string) => void;
  onSigninChange: (next: MinimaxSigninPayload) => void;
  onAfterClaimAll: () => void;
}

export default function MinimaxDailyRewards({
  signin,
  signinError,
  signinLoading,
  devices,
  selectedDeviceId,
  onSelectDevice,
  onSigninChange,
  onAfterClaimAll,
}: MinimaxDailyRewardsProps): ReactNode {
  const [claimState, setClaimState] = useState<ClaimAllState>(INITIAL_CLAIM_STATE);
  const abortRef = useRef(false);

  const handleClaimAll = useCallback(async (): Promise<void> => {
    if (claimState.running || !signin || signin.rows.length === 0) return;
    if (!selectedDeviceId || selectedDeviceId === 'cloud') {
      setClaimState((prev) => ({
        ...prev,
        doneMessage: 'Select an online Tailnet device from the dropdown before claiming.',
      }));
      return;
    }

    const claimableRows = signin.rows.filter((r) => r.status === 'claimable');
    if (claimableRows.length === 0) {
      setClaimState((prev) => ({
        ...prev,
        doneMessage: 'All accounts have already claimed their daily rewards for today!',
      }));
      return;
    }

    abortRef.current = false;
    setClaimState({
      running: true,
      total: claimableRows.length,
      completed: 0,
      currentEmail: claimableRows[0]?.email ?? null,
      claimedCount: 0,
      alreadyCount: 0,
      failedCount: 0,
      pointsAdded: 0,
      log: [],
      doneMessage: null,
    });

    let claimed = 0;
    let already = 0;
    let failed = 0;
    let points = 0;
    let latestSignin = signin;

    for (let i = 0; i < claimableRows.length; i++) {
      if (abortRef.current) {
        setClaimState((prev) => ({
          ...prev,
          running: false,
          currentEmail: null,
          doneMessage: `Claim-all stopped by user after processing ${i} of ${claimableRows.length} accounts.`,
        }));
        return;
      }

      const target = claimableRows[i];
      if (!target) continue;

      setClaimState((prev) => ({ ...prev, currentEmail: target.email, completed: i }));
      const nowStr = new Date().toLocaleTimeString();

      try {
        const res = await claimMinimaxSignin(target.email, selectedDeviceId);
        if (res.row) {
          latestSignin = {
            ...latestSignin,
            rows: latestSignin.rows.map((r) =>
              r.email === target.email ? (res.row as MinimaxSigninRow) : r,
            ),
            counts: {
              ...latestSignin.counts,
              claimedToday: latestSignin.counts.claimedToday + (res.alreadyClaimed ? 0 : 1),
              claimable: Math.max(0, latestSignin.counts.claimable - 1),
            },
          };
          writeCachedMinimaxSignin(latestSignin);
          onSigninChange(latestSignin);
        }

        if (res.alreadyClaimed) {
          already++;
          setClaimState((prev) => ({
            ...prev,
            alreadyCount: already,
            completed: i + 1,
            log: [
              {
                id: `${target.email}-${Date.now()}`,
                email: target.email,
                status: 'already-claimed',
                message: 'already claimed today',
                timestamp: nowStr,
              },
              ...prev.log,
            ],
          }));
        } else {
          claimed++;
          const pts = res.points ?? 0;
          points += pts;
          setClaimState((prev) => ({
            ...prev,
            claimedCount: claimed,
            pointsAdded: points,
            completed: i + 1,
            log: [
              {
                id: `${target.email}-${Date.now()}`,
                email: target.email,
                status: 'claimed',
                points: pts,
                dayNo: res.dayNo,
                message: `Claimed +${pts} pts (Day ${res.dayNo ?? '?'})`,
                timestamp: nowStr,
              },
              ...prev.log,
            ],
          }));
        }
      } catch (err) {
        failed++;
        const errMsg = err instanceof Error ? err.message : String(err);
        setClaimState((prev) => ({
          ...prev,
          failedCount: failed,
          completed: i + 1,
          log: [
            {
              id: `${target.email}-${Date.now()}`,
              email: target.email,
              status: 'failed',
              message: errMsg,
              timestamp: nowStr,
            },
            ...prev.log,
          ],
        }));
      }

      if (i < claimableRows.length - 1 && !abortRef.current) {
        const jitterMs = 2200 + Math.floor(Math.random() * 1300);
        await sleep(jitterMs);
      }
    }

    setClaimState((prev) => ({
      ...prev,
      running: false,
      completed: claimableRows.length,
      currentEmail: null,
      doneMessage: `Completed! ${claimed} claimed (${points} pts added), ${already} already done, ${failed} failed.`,
    }));
    onAfterClaimAll();
  }, [claimState.running, signin, selectedDeviceId, onSigninChange, onAfterClaimAll]);

  const handleAbort = useCallback(() => {
    abortRef.current = true;
  }, []);

  const rows = signin?.rows ?? [];
  const claimableCount = rows.filter((r) => r.status === 'claimable').length;
  const claimedCount = rows.filter((r) => r.status === 'claimed').length;
  const totalAccounts = rows.length;
  const poolRows = rows.filter((r) => r.creditsTotal !== null);
  const poolUnreadable = rows.filter((r) => r.creditsTotal === null);
  const totalPoints = poolRows.reduce((acc, r) => acc + (r.creditsTotal ?? 0), 0);
  const poolFree = poolRows.reduce((acc, r) => acc + (r.creditsFree ?? 0), 0);
  const poolPurchased = poolRows.reduce((acc, r) => acc + (r.creditsPurchased ?? 0), 0);
  const poolTooltip =
    `Real credit pool across ${poolRows.length} account(s): ${poolFree.toLocaleString()} free + ${poolPurchased.toLocaleString()} purchased` +
    (poolUnreadable.length > 0
      ? ` -- ${poolUnreadable.length} unreadable: ${poolUnreadable.map((r) => `${r.email} (${r.creditsDetail ?? r.detail ?? 'no reason reported'})`).join('; ')}`
      : '');

  const topStreakDays = rows.reduce((max, r) => Math.max(max, r.claimedDays ?? r.dayNo ?? 0), 0);
  const topStreakAccounts = rows.filter(
    (r) => (r.claimedDays ?? r.dayNo ?? 0) === topStreakDays && topStreakDays > 0,
  );
  const topAccountDisplay =
    topStreakAccounts.length === 0
      ? null
      : topStreakAccounts.length === 1
        ? (topStreakAccounts[0]?.email.replace(/@.*$/, '') ?? '')
        : `${topStreakAccounts[0]?.email.replace(/@.*$/, '') ?? ''} (+${topStreakAccounts.length - 1})`;
  const topStreakTooltip =
    topStreakAccounts.length > 0
      ? `Top streak: Day ${topStreakDays} (${topStreakAccounts.map((a) => a.email).join(', ')})`
      : 'No streak data available';

  const progressPercent =
    claimState.total > 0
      ? Math.min(100, Math.round((claimState.completed / claimState.total) * 100))
      : 0;

  return (
    <section className="rewards-bar">
      <div className="rewards-bar-left">
        <span className="rewards-bar-title">
          <FlameStreakIcon />
          <span>Daily Rewards</span>
        </span>
        <div className="rewards-bar-pills">
          <span className={cx('rewards-pill', claimableCount > 0 && 'is-highlight')}>
            {claimableCount} claimable
          </span>
          <span className="rewards-pill">
            {claimedCount}/{totalAccounts} claimed
          </span>
          {topStreakDays > 0 && (
            <span className="rewards-pill" title={topStreakTooltip}>
              🔥 day {topStreakDays}{topAccountDisplay ? ` (${topAccountDisplay})` : ''}
            </span>
          )}
          <span className="rewards-pill is-gold" title={poolTooltip}>
            {totalPoints.toLocaleString(undefined, { maximumFractionDigits: 0 })} pts
          </span>
          {poolUnreadable.length > 0 && (
            <span className="rewards-pill is-bad">{poolUnreadable.length} unreadable</span>
          )}
        </div>
      </div>

      <div className="rewards-bar-right">
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '11.5px' }}>
          <span className="dim">via:</span>
          <select
            className="rewards-select"
            value={selectedDeviceId || 'cloud'}
            onChange={(e) => onSelectDevice(e.target.value)}
            disabled={claimState.running}
          >
            <option value="cloud" disabled style={{ color: 'var(--muted)' }}>
              cloud server (Render — disabled)
            </option>
            {devices.map((d) => (
              <option key={d.id} value={d.id} disabled={!d.tailscaleIp || d.online === false}>
                {d.name} ({d.tailscaleIp ?? 'no ip'} · {d.online === true ? 'online' : d.online === false ? 'offline' : 'tailnet'})
              </option>
            ))}
          </select>
        </label>

        <button
          type="button"
          className={cx(
            'rewards-btn',
            claimableCount > 0 && !claimState.running && selectedDeviceId && selectedDeviceId !== 'cloud' && 'is-ready',
          )}
          onClick={() => void handleClaimAll()}
          disabled={claimState.running || claimableCount === 0 || signinLoading || !selectedDeviceId || selectedDeviceId === 'cloud'}
          title="Anti-ban safe pacing: 2.2s–3.5s sequential delay"
        >
          {claimState.running ? (
            <>
              <RefreshIcon spinning={true} />
              <span>Claiming {claimState.completed}/{claimState.total}…</span>
            </>
          ) : claimableCount > 0 ? (
            <>
              <PointsSparkleIcon />
              <span>Claim All ({claimableCount})</span>
            </>
          ) : (
            <>
              <CheckmarkDoneIcon />
              <span>All Claimed</span>
            </>
          )}
        </button>

        {claimState.running && (
          <button
            type="button"
            className="btn-abort-claim"
            onClick={handleAbort}
            title="Safely pause and stop after the current account"
          >
            Stop
          </button>
        )}
      </div>

      {signinError && (
        <div className="birdseye-error-box" style={{ width: '100%' }}>
          <strong>MiniMax sign-in check failed</strong>: {signinError.message}
          <div className="dim">{signinError.hint}</div>
        </div>
      )}

      {(claimState.running || claimState.total > 0) && (
        <div className="rewards-bar-progress">
          <div className="birdseye-progress-header">
            <div className="birdseye-progress-status">
              {claimState.running ? (
                <span>
                  Claiming {claimState.completed + 1} of {claimState.total}:{' '}
                  <strong className="active-email">{claimState.currentEmail}</strong>
                </span>
              ) : (
                <span>{claimState.doneMessage ?? 'Batch claim complete'}</span>
              )}
            </div>
            <span className="birdseye-progress-pct">{progressPercent}%</span>
          </div>
          <div className="birdseye-progress-track">
            <div
              className={cx('birdseye-progress-fill', claimState.running && 'is-animated')}
              style={{ width: `${progressPercent}%` }}
            />
          </div>
          <div className="birdseye-progress-tally">
            <span className="tally-item is-good">
              ✔ {claimState.claimedCount} claimed (+{claimState.pointsAdded} pts)
            </span>
            {claimState.alreadyCount > 0 && (
              <span className="tally-item is-dim">• {claimState.alreadyCount} already done</span>
            )}
            {claimState.failedCount > 0 && (
              <span className="tally-item is-bad">✖ {claimState.failedCount} errors</span>
            )}
          </div>
          {claimState.log.length > 0 && (
            <ul className="birdseye-log-list" style={{ maxHeight: '110px', overflow: 'auto' }}>
              {claimState.log.map((item) => (
                <li key={item.id} className={cx('birdseye-log-item', `is-${item.status}`)}>
                  <span className="log-time">{item.timestamp}</span>
                  <span className="log-email">{item.email}</span>
                  <span className="log-msg">{item.message}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
