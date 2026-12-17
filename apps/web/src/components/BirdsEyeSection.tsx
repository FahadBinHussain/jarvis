import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { SectionDescriptor } from '@monitor/contracts';
import {
  claimMinimaxSignin,
  claimQoderCheckin,
  fetchMinimaxSignin,
  fetchProtonHistory,
  fetchQoderCheckin,
  fetchVaultStatus,
  type MinimaxSigninPayload,
  type MinimaxSigninRow,
  type ProtonHistoryPayload,
  type QoderCheckinPayload,
  type VaultPayload,
  RequestError,
} from '../api';
import { cx } from '../cx';
import { readCachedMinimaxSignin, writeCachedMinimaxSignin } from '../persist';
import {
  BirdsEyeIcon,
  CheckmarkDoneIcon,
  FlameStreakIcon,
  PointsSparkleIcon,
  RefreshIcon,
} from './icons';

interface BirdsEyeSectionProps {
  active: boolean;
  sections?: readonly SectionDescriptor[];
  onNavigate?: (sectionId: string) => void;
}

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
  paused: boolean;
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
  paused: false,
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

// the qoder daily credit: the same shape as the minimax claim-all, but the
// reward is credits and the api says plainly when an account has no daily
// offer at all (which is a normal state, not a failure).
interface QoderClaimLogItem {
  id: string;
  email: string;
  status: 'claimed' | 'failed';
  credits?: number | null;
  message?: string;
  timestamp: string;
}

interface QoderClaimState {
  running: boolean;
  total: number;
  completed: number;
  currentEmail: string | null;
  claimedCount: number;
  failedCount: number;
  creditsAdded: number;
  log: QoderClaimLogItem[];
  doneMessage: string | null;
}

const INITIAL_QODER_CLAIM_STATE: QoderClaimState = {
  running: false,
  total: 0,
  completed: 0,
  currentEmail: null,
  claimedCount: 0,
  failedCount: 0,
  creditsAdded: 0,
  log: [],
  doneMessage: null,
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export default function BirdsEyeSection({
  active,
  sections = [],
  onNavigate,
}: BirdsEyeSectionProps): ReactNode {
  // MiniMax Signin State - seeded from localStorage snapshot
  const [signin, setSignin] = useState<MinimaxSigninPayload | null>(() => readCachedMinimaxSignin());
  const [signinLoading, setSigninLoading] = useState(false);
  const [signinError, setSigninError] = useState<{ message: string; hint: string } | null>(null);

  // Vault State
  const [vault, setVault] = useState<VaultPayload | null>(null);
  const [vaultError, setVaultError] = useState<string | null>(null);

  // Proton State
  const [proton, setProton] = useState<ProtonHistoryPayload | null>(null);
  const [protonError, setProtonError] = useState<string | null>(null);

  // Claim All Progress State
  const [claimState, setClaimState] = useState<ClaimAllState>(INITIAL_CLAIM_STATE);
  const abortRef = useRef(false);

  // Qoder Daily Credit State - the campaigns api answers the device token the
  // pool banks, so every banked account's daily credit can be read and claimed.
  const [qoderCheckin, setQoderCheckin] = useState<QoderCheckinPayload | null>(null);
  const [qoderCheckinError, setQoderCheckinError] = useState<{ message: string; hint: string } | null>(null);
  const [qoderClaimState, setQoderClaimState] = useState<QoderClaimState>(INITIAL_QODER_CLAIM_STATE);
  const qoderAbortRef = useRef(false);

  // Load all overview data in parallel
  const loadOverview = useCallback(async (fresh = false): Promise<void> => {
    setSigninLoading(true);
    setSigninError(null);
    setVaultError(null);
    setProtonError(null);

    await Promise.allSettled([
      // 1. MiniMax Signins
      (async () => {
        try {
          const data = await fetchMinimaxSignin(fresh);
          writeCachedMinimaxSignin(data);
          setSignin(data);
        } catch (err) {
          const error = err as RequestError;
          setSigninError({
            message: error.message || 'failed to read minimax sign-in status',
            hint: error.hint || 'check if minimax-account.ps1 is accessible in apps/api/.env',
          });
        } finally {
          setSigninLoading(false);
        }
      })(),

      // 2. Vault Status
      (async () => {
        try {
          const v = await fetchVaultStatus();
          setVault(v);
        } catch (err) {
          setVaultError((err as Error).message);
        }
      })(),

      // 3. Proton History
      (async () => {
        try {
          const p = await fetchProtonHistory();
          setProton(p);
        } catch (err) {
          setProtonError((err as Error).message);
        }
      })(),

      // 4. Qoder daily credit. a refusal here is a card that says why, never a
      // silent gap: the bird's eye must not look calm because a reading failed.
      (async () => {
        try {
          setQoderCheckin(await fetchQoderCheckin(fresh));
          setQoderCheckinError(null);
        } catch (err) {
          const error = err as RequestError;
          setQoderCheckinError({
            message: error.message || 'failed to read the qoder daily credit',
            hint: error.hint || 'check if qoder-account.ps1 is accessible in apps/api/.env',
          });
        }
      })(),
    ]);
  }, []);

  useEffect(() => {
    if (!active) return;

    // Immediately load/revalidate on tab activation (no stale snapshot blocking)
    void loadOverview(false);

    // Auto-refresh periodically while active
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void loadOverview(false);
    }, 20_000);

    // Auto-refresh on window focus or tab visibility change (after reboot / sleep / tab switch)
    const onVisibility = () => {
      if (!document.hidden) {
        void loadOverview(false);
      }
    };
    window.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', onVisibility);

    return () => {
      window.clearInterval(timer);
      window.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', onVisibility);
    };
  }, [active, loadOverview]);

  // Safe Sequential MiniMax Claim All
  const handleClaimAll = useCallback(async (): Promise<void> => {
    if (claimState.running) return;
    if (!signin || signin.rows.length === 0) return;

    // Filter only accounts that are actually claimable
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
      paused: false,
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

      setClaimState((prev) => ({
        ...prev,
        currentEmail: target.email,
        completed: i,
      }));

      const nowStr = new Date().toLocaleTimeString();

      try {
        const res = await claimMinimaxSignin(target.email);

        // Update local signin row in state
        if (res.row) {
          setSignin((prev) => {
            if (!prev) return prev;
            const updatedRows = prev.rows.map((r) =>
              r.email === target.email ? (res.row as MinimaxSigninRow) : r,
            );
            const updated = {
              ...prev,
              rows: updatedRows,
              counts: {
                ...prev.counts,
                claimedToday: prev.counts.claimedToday + (res.alreadyClaimed ? 0 : 1),
                claimable: Math.max(0, prev.counts.claimable - 1),
              },
            };
            writeCachedMinimaxSignin(updated);
            return updated;
          });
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

      // Safe pacing: jitter delay (2.2s - 3.5s) between accounts so 2-call claims (claim + membership) never burst MiniMax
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

    // Trigger a light refresh to sync latest cached states
    void loadOverview(false);
  }, [claimState.running, signin, loadOverview]);

  const handleAbort = useCallback(() => {
    abortRef.current = true;
  }, []);

  // ---- the qoder daily credit: claim every account that has one -------------
  //
  // the same safe shape as the minimax claim-all: one account at a time, with
  // a jittered delay between them, stoppable, and every outcome in the log.
  // the api does one claim per press, so this is N calls -- paced, never
  // parallel.
  const handleQoderClaimAll = useCallback(async (): Promise<void> => {
    if (qoderClaimState.running) return;
    const claimableRows = (qoderCheckin?.rows ?? []).filter((r) => r.status === 'claimable');
    if (claimableRows.length === 0) {
      setQoderClaimState((prev) => ({
        ...prev,
        doneMessage:
          (qoderCheckin?.rows.length ?? 0) === 0
            ? 'No qoder account in the pool has a daily offer right now.'
            : 'No qoder account has a claimable offer right now -- the credits they hold are untouched.',
      }));
      return;
    }

    qoderAbortRef.current = false;
    setQoderClaimState({
      running: true,
      total: claimableRows.length,
      completed: 0,
      currentEmail: claimableRows[0]?.email ?? null,
      claimedCount: 0,
      failedCount: 0,
      creditsAdded: 0,
      log: [],
      doneMessage: null,
    });

    let claimed = 0;
    let failed = 0;
    let credits = 0;

    for (let i = 0; i < claimableRows.length; i++) {
      if (qoderAbortRef.current) {
        setQoderClaimState((prev) => ({
          ...prev,
          running: false,
          currentEmail: null,
          doneMessage: `Stopped after ${i} of ${claimableRows.length} account(s).`,
        }));
        return;
      }

      const target = claimableRows[i];
      if (!target) continue;

      setQoderClaimState((prev) => ({
        ...prev,
        currentEmail: target.email,
        completed: i,
      }));

      try {
        const res = await claimQoderCheckin(target.email);
        claimed += 1;
        credits += res.benefit ?? 0;
        setQoderCheckin((prev) => {
          if (!prev || !res.row) return prev;
          return {
            ...prev,
            rows: prev.rows.map((r) => (r.email === target.email ? res.row! : r)),
            counts: {
              ...prev.counts,
              claimable: Math.max(0, prev.counts.claimable - 1),
              claimed: prev.counts.claimed + 1,
            },
          };
        });
        setQoderClaimState((prev) => ({
          ...prev,
          claimedCount: claimed,
          creditsAdded: credits,
          completed: i + 1,
          log: [
            ...prev.log,
            {
              id: `${target.email}-${Date.now()}`,
              email: target.email,
              status: 'claimed',
              credits: res.benefit,
              message: res.message,
              timestamp: new Date().toLocaleTimeString(),
            },
          ],
        }));
      } catch (err) {
        failed += 1;
        const error = err as RequestError;
        setQoderClaimState((prev) => ({
          ...prev,
          failedCount: failed,
          completed: i + 1,
          log: [
            ...prev.log,
            {
              id: `${target.email}-${Date.now()}`,
              email: target.email,
              status: 'failed',
              message: error.message,
              timestamp: new Date().toLocaleTimeString(),
            },
          ],
        }));
      }

      // anti-flood pacing: the same window the minimax claim-all uses.
      if (i < claimableRows.length - 1) {
        await sleep(2200 + Math.random() * 1300);
      }
    }

    setQoderClaimState((prev) => ({
      ...prev,
      running: false,
      completed: claimableRows.length,
      currentEmail: null,
      doneMessage: `Done: ${claimed} claimed (+${credits} credits), ${failed} failed.`,
    }));

    void loadOverview(false);
  }, [qoderClaimState.running, qoderCheckin, loadOverview]);

  const handleQoderAbort = useCallback(() => {
    qoderAbortRef.current = true;
  }, []);

  // Compute metrics
  const rows = signin?.rows ?? [];
  const claimableCount = rows.filter((r) => r.status === 'claimable').length;
  const claimedCount = rows.filter((r) => r.status === 'claimed').length;
  const totalAccounts = rows.length;
  // the REAL pool: credits remaining per account (membership call), not the
  // day's check-in reward. an account whose pool could not be read is counted
  // out loud, never as 0.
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

  // Compute top streak account(s)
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
      ? `Top streak: Day ${topStreakDays} (${topStreakAccounts.map((a) => a.email).join(', ')}) -- click to view in accounts pool`
      : 'No streak data available';

  // the qoder daily credit, counted the same way.
  const qoderRows = qoderCheckin?.rows ?? [];
  const qoderClaimableCount = qoderRows.filter((r) => r.status === 'claimable').length;
  const qoderClaimedCount = qoderRows.filter((r) => r.status === 'claimed').length;
  const qoderNoOfferCount = qoderRows.filter((r) => r.status === 'none').length;
  const qoderUnreadableCount = qoderRows.filter((r) => r.status === null).length;
  const qoderTotalAccounts = qoderRows.length;
  const qoderProgressPercent =
    qoderClaimState.total > 0 ? Math.round((qoderClaimState.completed / qoderClaimState.total) * 100) : 0;

  // the LIVE credit balance. qoder grants credits a day and they land in the
  // account's add-on credits; the campaigns api says what can be CLAIMED, the
  // quota api says what the account HOLDS. the card shows both, because "no
  // offer" must never read as "the credits are gone".
  const qoderLiveRemaining = qoderRows
    .map((r) => r.credits?.remaining)
    .filter((n): n is number => typeof n === 'number' && Number.isFinite(n));
  const qoderCreditsLeft = qoderLiveRemaining.length > 0 ? qoderLiveRemaining.reduce((a, b) => a + b, 0) : null;
  const qoderCreditsReadCount = qoderLiveRemaining.length;
  const qoderWindow = qoderRows.find((r) => r.dailyWindow)?.dailyWindow ?? null;
  const qoderWindowOpen = qoderWindow?.open ?? false;

  // System Services Health
  const downSections = sections.filter((s) => !s.health?.up);
  const upCount = sections.length - downSections.length;

  const progressPercent =
    claimState.total > 0
      ? Math.min(100, Math.round((claimState.completed / claimState.total) * 100))
      : 0;

  return (
    <div className="birdseye-shell">
      {/* Top Banner & Refresh */}
      <header className="birdseye-head">
        <div className="birdseye-title-group">
          <span className="birdseye-icon-badge">
            <BirdsEyeIcon />
          </span>
          <div>
            <h1 className="birdseye-title">Bird&apos;s-Eye View</h1>
            <p className="birdseye-subtitle">
              High-priority actions &amp; real-time ecosystem command center
            </p>
          </div>
        </div>

        <div className="birdseye-actions">
          <button
            type="button"
            className="btn-refresh"
            onClick={() => void loadOverview(true)}
            disabled={signinLoading || claimState.running}
            title="Re-read all status and check-ins"
          >
            <RefreshIcon spinning={signinLoading} />
            <span>{signinLoading ? 'reading…' : 'refresh'}</span>
          </button>
        </div>
      </header>

      {/* Down Services Alert (if any down) */}
      {downSections.length > 0 && (
        <div className="birdseye-alert-banner" role="alert">
          <span className="birdseye-alert-title">
            ⚠️ {downSections.length} of {sections.length} services currently degraded:
          </span>
          <div className="birdseye-alert-list">
            {downSections.map((s) => (
              <button
                key={s.id}
                type="button"
                className="birdseye-tag is-down"
                onClick={() => onNavigate?.(s.id)}
                title={`Jump to ${s.label}: ${s.health.detail}`}
              >
                {s.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* HERO CARD: MiniMax Daily Check-in & Safe Claim All */}
      <section className="birdseye-card birdseye-card-hero">
        <div className="birdseye-card-header">
          <div className="birdseye-card-title-group">
            <span className="birdseye-hero-ico">
              <FlameStreakIcon />
            </span>
            <div>
              <h2 className="birdseye-card-title">MiniMax Code Daily Rewards</h2>
              <p className="birdseye-card-sub">
                Claim daily streak points safely across all registered accounts with anti-flood pacing
              </p>
            </div>
          </div>

          <div className="birdseye-stat-pills">
            <div className="birdseye-stat-pill">
              <span className="stat-label">claimable</span>
              <span className={cx('stat-val', claimableCount > 0 ? 'is-highlight' : 'is-muted')}>
                {claimableCount}
              </span>
            </div>
            <div className="birdseye-stat-pill">
              <span className="stat-label">claimed today</span>
              <span className="stat-val">
                {claimedCount}/{totalAccounts}
              </span>
            </div>
            <div
              className={cx('birdseye-stat-pill', onNavigate && 'is-interactive')}
              title={topStreakTooltip}
              onClick={() => onNavigate?.('minimax')}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  onNavigate?.('minimax');
                }
              }}
            >
              <span className="stat-label">top streak</span>
              <span className="stat-val">
                {topStreakDays > 0 ? (
                  <>
                    <span className="accounts-streak-flame" aria-hidden="true" style={{ marginRight: '0.2rem' }}>
                      🔥
                    </span>
                    day {topStreakDays}
                  </>
                ) : (
                  '--'
                )}
              </span>
              {topAccountDisplay && <span className="stat-acc">{topAccountDisplay}</span>}
            </div>
            <div className="birdseye-stat-pill" title={poolTooltip}>
              <span className="stat-label">total pool pts</span>
              <span className="stat-val is-gold">{totalPoints.toLocaleString(undefined, { maximumFractionDigits: 0 })}</span>
              {poolUnreadable.length > 0 && (
                <span className="stat-acc is-bad">{poolUnreadable.length} unreadable</span>
              )}
            </div>
          </div>
        </div>

        {signinError && (
          <div className="birdseye-error-box">
            <strong>MiniMax sign-in check failed</strong>: {signinError.message}
            <div className="dim">{signinError.hint}</div>
          </div>
        )}

        {/* Action Controls & Progress Bar */}
        <div className="birdseye-claim-controls">
          <div className="birdseye-claim-btn-row">
            <button
              type="button"
              className={cx(
                'btn-claim-all',
                claimableCount > 0 && !claimState.running && 'is-ready',
                claimState.running && 'is-running',
              )}
              onClick={() => void handleClaimAll()}
              disabled={claimState.running || claimableCount === 0 || signinLoading}
            >
              {claimState.running ? (
                <>
                  <RefreshIcon spinning={true} />
                  <span>Claiming In Progress…</span>
                </>
              ) : claimableCount > 0 ? (
                <>
                  <PointsSparkleIcon />
                  <span>Claim All ({claimableCount} Accounts)</span>
                </>
              ) : (
                <>
                  <CheckmarkDoneIcon />
                  <span>All Done for Today</span>
                </>
              )}
            </button>

            {claimState.running && (
              <button
                type="button"
                className="btn-abort-claim"
                onClick={handleAbort}
                title="Safely pause and stop after current account"
              >
                Stop Claiming
              </button>
            )}

            <div className="birdseye-safe-badge" title="Paced sequentially with random jitter delay to prevent rate-limits and bans">
              <span className="safe-dot" />
              <span>anti-ban safe pacing: 2.2s–3.5s sequential delay</span>
            </div>
          </div>

          {/* Dynamic Progress Bar */}
          {(claimState.running || claimState.total > 0) && (
            <div className="birdseye-progress-panel">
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
                  className={cx(
                    'birdseye-progress-fill',
                    claimState.running && 'is-animated',
                  )}
                  style={{ width: `${progressPercent}%` }}
                />
              </div>

              <div className="birdseye-progress-tally">
                <span className="tally-item is-good">
                  ✔ {claimState.claimedCount} claimed (+{claimState.pointsAdded} pts)
                </span>
                <span className="tally-item is-dim">
                  ℹ {claimState.alreadyCount} already claimed
                </span>
                {claimState.failedCount > 0 && (
                  <span className="tally-item is-bad">
                    ✖ {claimState.failedCount} errors
                  </span>
                )}
                {claimState.running && (
                  <span className="tally-item is-dim">
                    ⏳ {Math.max(0, claimState.total - claimState.completed)} remaining
                  </span>
                )}
              </div>
            </div>
          )}

          {/* Activity Log */}
          {claimState.log.length > 0 && (
            <div className="birdseye-log-container">
              <div className="birdseye-log-title">Recent Run Log</div>
              <ul className="birdseye-log-list">
                {claimState.log.map((item) => (
                  <li key={item.id} className={cx('birdseye-log-item', `is-${item.status}`)}>
                    <span className="log-time">{item.timestamp}</span>
                    <span className="log-email">{item.email}</span>
                    <span className="log-msg">{item.message}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>

        {/* Compact Accounts List */}
        {rows.length > 0 && (
          <div className="birdseye-minimax-grid">
            {rows.map((row) => {
              const isClaimable = row.status === 'claimable';
              const isClaimed = row.status === 'claimed';
              return (
                <div
                  key={row.email}
                  className={cx(
                    'birdseye-acc-chip',
                    isClaimable && 'is-claimable',
                    isClaimed && 'is-claimed',
                  )}
                >
                  <div className="acc-info">
                    <span className="acc-email" title={row.email}>
                      {row.email}
                    </span>
                    <span className="acc-meta">
                      {row.claimedDays !== null && row.claimedDays > 0 ? (
                        <span className="acc-streak">🔥 {row.claimedDays}d</span>
                      ) : null}
                      {row.creditsTotal !== null ? (
                        <span
                          className="acc-pts"
                          title={`${(row.creditsFree ?? 0).toLocaleString()} free + ${(row.creditsPurchased ?? 0).toLocaleString()} purchased credits`}
                        >
                          {row.creditsTotal.toLocaleString(undefined, { maximumFractionDigits: 2 })} pts
                        </span>
                      ) : (
                        <span className="acc-pts is-bad" title={row.creditsDetail ?? row.detail ?? 'pool not reported'}>
                          pool ?
                        </span>
                      )}
                    </span>
                  </div>
                  <div className="acc-badge">
                    {isClaimable ? (
                      <span className="badge-claimable">Claimable</span>
                    ) : isClaimed ? (
                      <span className="badge-claimed">✔ Claimed</span>
                    ) : (
                      <span className="badge-dim" title={row.detail ?? 'the pool could not read this account'}>
                        {row.status ?? 'unknown'}
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* QODER DAILY CREDIT: the same treatment as the minimax rewards.
          qoder grants credits a day (the balance, read live from the quota
          api) and the campaigns api lists the offers that can be claimed --
          so every banked account can be claimed, not only the one the ide is
          signed in as. */}
      <section className="birdseye-card">
        <div className="birdseye-card-header">
          <div className="birdseye-card-title-group">
            <span className="birdseye-hero-ico">
              <PointsSparkleIcon />
            </span>
            <div>
              <h2 className="birdseye-card-title">Qoder Daily Credits</h2>
              <p className="birdseye-card-sub">
                The credits qoder grants every day, and the offers that can still be claimed
              </p>
            </div>
          </div>

          <div className="birdseye-stat-pills">
            <div
              className="birdseye-stat-pill"
              title={`the credit balance of ${qoderCreditsReadCount} account(s), read live from the quota api`}
            >
              <span className="stat-label">credits left</span>
              <span className={cx('stat-val', qoderCreditsLeft ? 'is-highlight' : 'is-muted')}>
                {qoderCreditsLeft === null ? '--' : qoderCreditsLeft}
              </span>
            </div>
            <div className="birdseye-stat-pill">
              <span className="stat-label">claimable</span>
              <span className={cx('stat-val', qoderClaimableCount > 0 ? 'is-highlight' : 'is-muted')}>
                {qoderClaimableCount}
              </span>
            </div>
            <div className="birdseye-stat-pill">
              <span className="stat-label">claimed today</span>
              <span className="stat-val">
                {qoderCheckin === null ? '--' : `${qoderClaimedCount}/${qoderTotalAccounts}`}
              </span>
            </div>
            <div
              className={cx('birdseye-stat-pill', onNavigate && 'is-interactive')}
              title={`${qoderNoOfferCount} account(s) have no claimable offer right now -- that is a normal state, not a failure`}
              onClick={() => onNavigate?.('qoder')}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  onNavigate?.('qoder');
                }
              }}
            >
              <span className="stat-label">no offer</span>
              <span className="stat-val">{qoderNoOfferCount}</span>
            </div>
            {qoderUnreadableCount > 0 && (
              <div className="birdseye-stat-pill">
                <span className="stat-label">unreadable</span>
                <span className="stat-val is-bad">{qoderUnreadableCount}</span>
              </div>
            )}
          </div>
        </div>

        {qoderCheckinError && (
          <div className="birdseye-error-box">
            <strong>Qoder daily credit check failed</strong>: {qoderCheckinError.message}
            <div className="dim">{qoderCheckinError.hint}</div>
          </div>
        )}

        <div className="birdseye-claim-controls">
          <div className="birdseye-claim-btn-row">
            <button
              type="button"
              className={cx(
                'btn-claim-all',
                qoderClaimableCount > 0 && !qoderClaimState.running && 'is-ready',
                qoderClaimState.running && 'is-running',
              )}
              onClick={() => void handleQoderClaimAll()}
              disabled={qoderClaimState.running || qoderClaimableCount === 0}
            >
              {qoderClaimState.running ? (
                <>
                  <RefreshIcon spinning={true} />
                  <span>Claiming In Progress…</span>
                </>
              ) : qoderClaimableCount > 0 ? (
                <>
                  <PointsSparkleIcon />
                  <span>Claim All ({qoderClaimableCount} Accounts)</span>
                </>
              ) : (
                <>
                  <CheckmarkDoneIcon />
                  <span>
                    {qoderCheckin === null
                      ? 'Reading…'
                      : qoderTotalAccounts === 0
                        ? 'No Accounts in the Pool'
                        : qoderWindowOpen
                          ? 'Nothing to Claim Right Now'
                          : 'The Claim Window Is Shut'}
                  </span>
                </>
              )}
            </button>

            {qoderClaimState.running && (
              <button
                type="button"
                className="btn-abort-claim"
                onClick={handleQoderAbort}
                title="Safely pause and stop after the current account"
              >
                Stop Claiming
              </button>
            )}

            <div className="birdseye-safe-badge" title="Paced sequentially with random jitter delay to prevent rate-limits and bans">
              <span className="safe-dot" />
              <span>anti-ban safe pacing: 2.2s–3.5s sequential delay</span>
            </div>
          </div>

          {(qoderClaimState.running || qoderClaimState.total > 0) && (
            <div className="birdseye-progress-panel">
              <div className="birdseye-progress-header">
                <div className="birdseye-progress-status">
                  {qoderClaimState.running ? (
                    <span>
                      Claiming {qoderClaimState.completed + 1} of {qoderClaimState.total}:{' '}
                      <strong className="active-email">{qoderClaimState.currentEmail}</strong>
                    </span>
                  ) : (
                    <span>{qoderClaimState.doneMessage ?? 'Batch claim complete'}</span>
                  )}
                </div>
                <span className="birdseye-progress-pct">{qoderProgressPercent}%</span>
              </div>

              <div className="birdseye-progress-track">
                <div
                  className={cx(
                    'birdseye-progress-fill',
                    qoderClaimState.running && 'is-animated',
                  )}
                  style={{ width: `${qoderProgressPercent}%` }}
                />
              </div>

              <div className="birdseye-progress-tally">
                <span className="tally-item is-good">
                  ✔ {qoderClaimState.claimedCount} claimed (+{qoderClaimState.creditsAdded} credits)
                </span>
                {qoderClaimState.failedCount > 0 && (
                  <span className="tally-item is-bad">✖ {qoderClaimState.failedCount} errors</span>
                )}
                {qoderClaimState.running && (
                  <span className="tally-item is-dim">
                    ⏳ {Math.max(0, qoderClaimState.total - qoderClaimState.completed)} remaining
                  </span>
                )}
              </div>
            </div>
          )}

          {qoderClaimState.log.length > 0 && (
            <div className="birdseye-log-container">
              <div className="birdseye-log-title">Recent Run Log</div>
              <ul className="birdseye-log-list">
                {qoderClaimState.log.map((item) => (
                  <li key={item.id} className={cx('birdseye-log-item', `is-${item.status}`)}>
                    <span className="log-time">{item.timestamp}</span>
                    <span className="log-email">{item.email}</span>
                    <span className="log-msg">{item.message}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>

        {qoderRows.length > 0 && (
          <div className="birdseye-minimax-grid">
            {qoderRows.map((row) => {
              const isClaimable = row.status === 'claimable';
              const isClaimed = row.status === 'claimed';
              return (
                <div
                  key={row.email}
                  className={cx(
                    'birdseye-acc-chip',
                    isClaimable && 'is-claimable',
                    isClaimed && 'is-claimed',
                  )}
                >
                  <div className="acc-info">
                    <span className="acc-email" title={row.email}>
                      {row.email}
                    </span>
                    <span className="acc-meta">
                      {row.credits?.remaining !== null && row.credits?.remaining !== undefined ? (
                        <span
                          className="acc-pts"
                          title={`the live credit balance, read from the quota api${
                            row.credits.addOn?.total ? ` (${row.credits.addOn.total} granted)` : ''
                          }`}
                        >
                          {row.credits.remaining} {row.credits.unit ?? 'credits'} left
                        </span>
                      ) : (
                        <span className="acc-pts is-dim" title={row.creditError ?? 'the credit balance could not be read'}>
                          credits unreadable
                        </span>
                      )}
                      {row.benefit !== null ? (
                        <span className="acc-pts" title="what today's daily credit is worth">
                          {row.benefit} to claim
                        </span>
                      ) : (
                        <span className="acc-pts is-dim" title={row.error ?? row.detail ?? 'no offer reported'}>
                          no offer
                        </span>
                      )}
                    </span>
                  </div>
                  <div className="acc-badge">
                    {isClaimable ? (
                      <span className="badge-claimable">Claimable</span>
                    ) : isClaimed ? (
                      <span className="badge-claimed">✔ Claimed</span>
                    ) : row.error ? (
                      <span className="badge-dim" title={row.error}>
                        unreadable
                      </span>
                    ) : (
                      <span className="badge-dim">{row.status ?? 'unknown'}</span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* QUICK VITALS & ECOSYSTEM CARDS */}
      <div className="birdseye-grid-vitals">
        {/* Bitwarden Vault Status */}
        <div className="birdseye-card">
          <div className="birdseye-card-header">
            <h3 className="birdseye-card-title">Bitwarden Vault</h3>
            <button
              type="button"
              className="btn-jump"
              onClick={() => onNavigate?.('vault')}
            >
              open vault ↗
            </button>
          </div>
          {vaultError ? (
            <div className="birdseye-vitals-err">{vaultError}</div>
          ) : vault ? (
            <div className="birdseye-vitals-content">
              <div className="vitals-row">
                <span className="vitals-k">CLI State</span>
                <span className={cx('vitals-v-badge', vault.state === 'unlocked' ? 'is-up' : 'is-warn')}>
                  {vault.state}
                </span>
              </div>
              <div className="vitals-row">
                <span className="vitals-k">Session TTL</span>
                <span className="vitals-v">
                  {vault.session.expiresInSeconds && vault.session.expiresInSeconds > 0
                    ? `${Math.round(vault.session.expiresInSeconds / 60)} min`
                    : 'none / locked'}
                </span>
              </div>
              <div className="vitals-row">
                <span className="vitals-k">User</span>
                <span className="vitals-v dim">{vault.account.email ?? 'not signed in'}</span>
              </div>
            </div>
          ) : (
            <div className="dim">checking vault…</div>
          )}
        </div>

        {/* Proton VPN Status */}
        <div className="birdseye-card">
          <div className="birdseye-card-header">
            <h3 className="birdseye-card-title">Proton VPN</h3>
            <button
              type="button"
              className="btn-jump"
              onClick={() => onNavigate?.('proton')}
            >
              open proton ↗
            </button>
          </div>
          {protonError ? (
            <div className="birdseye-vitals-err">{protonError}</div>
          ) : proton && proton.sessions.length > 0 && proton.sessions[0] ? (
            <div className="birdseye-vitals-content">
              <div className="vitals-row">
                <span className="vitals-k">Latest Server</span>
                <span className="vitals-v-badge is-up">
                  {proton.sessions[0].server} {proton.sessions[0].target ? `(${proton.sessions[0].target})` : ''}
                </span>
              </div>
              <div className="vitals-row">
                <span className="vitals-k">Connected At</span>
                <span className="vitals-v">{proton.sessions[0].connectedAt}</span>
              </div>
              <div className="vitals-row">
                <span className="vitals-k">Recorded</span>
                <span className="vitals-v dim">{proton.sessions.length} sessions logged</span>
              </div>
            </div>
          ) : (
            <div className="dim">no sessions or client log unavailable</div>
          )}
        </div>

        {/* Mail Status */}
        <div className="birdseye-card">
          <div className="birdseye-card-header">
            <h3 className="birdseye-card-title">Mail Feeds</h3>
            <button
              type="button"
              className="btn-jump"
              onClick={() => onNavigate?.('mail')}
            >
              open mail ↗
            </button>
          </div>
          <div className="birdseye-vitals-content">
            <div className="vitals-row">
              <span className="vitals-k">Gmail</span>
              <span className="vitals-v">OAuth2 + Stars + Threads</span>
            </div>
            <div className="vitals-row">
              <span className="vitals-k">Outlook</span>
              <span className="vitals-v">Microsoft Graph API</span>
            </div>
            <div className="vitals-row">
              <span className="vitals-k">Navigation</span>
              <span className="vitals-v dim">Unified multi-provider view</span>
            </div>
          </div>
        </div>

        {/* Overall Ecosystem Services */}
        <div className="birdseye-card">
          <div className="birdseye-card-header">
            <h3 className="birdseye-card-title">Ecosystem Health</h3>
            <span className="vitals-badge-overall">
              {upCount}/{sections.length} online
            </span>
          </div>
          <div className="birdseye-vitals-content">
            <div className="vitals-row">
              <span className="vitals-k">All Services</span>
              <span className={cx('vitals-v-badge', downSections.length === 0 ? 'is-up' : 'is-warn')}>
                {downSections.length === 0 ? 'All Systems Operational' : `${downSections.length} Degraded`}
              </span>
            </div>
            <div className="vitals-chips-list">
              {sections.slice(0, 8).map((sec) => (
                <button
                  key={sec.id}
                  type="button"
                  className={cx('vital-chip', sec.health?.up ? 'is-up' : 'is-down')}
                  onClick={() => onNavigate?.(sec.id)}
                  title={`${sec.label}: ${sec.health?.detail ?? ''}`}
                >
                  <span className="chip-dot" />
                  <span>{sec.label}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
