import { useCallback, useRef, useState, type ReactNode } from 'react';
import {
  claimQoderCheckin,
  RequestError,
  type QoderCheckinPayload,
  type QoderCheckinRow,
} from '../api';
import { cx } from '../cx';
import { CheckmarkDoneIcon, PointsSparkleIcon, RefreshIcon } from './icons';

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

interface QoderDailyCreditsProps {
  checkin: QoderCheckinPayload | null;
  checkinError: string | null;
  onCheckinChange: (updater: (prev: QoderCheckinPayload | null) => QoderCheckinPayload | null) => void;
  onAfterClaimAll: () => void;
}

export default function QoderDailyCredits({
  checkin,
  checkinError,
  onCheckinChange,
  onAfterClaimAll,
}: QoderDailyCreditsProps): ReactNode {
  const [qoderClaimState, setQoderClaimState] = useState<QoderClaimState>(INITIAL_QODER_CLAIM_STATE);
  const qoderAbortRef = useRef(false);

  const handleQoderClaimAll = useCallback(async (): Promise<void> => {
    if (qoderClaimState.running) return;
    const claimableRows = (checkin?.rows ?? []).filter((r) => r.status === 'claimable');
    if (claimableRows.length === 0) {
      setQoderClaimState((prev) => ({
        ...prev,
        doneMessage:
          (checkin?.rows.length ?? 0) === 0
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
        onCheckinChange((prev) => {
          if (!prev || !res.row) return prev;
          return {
            ...prev,
            rows: prev.rows.map((r) => (r.email === target.email ? (res.row as QoderCheckinRow) : r)),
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

      if (i < claimableRows.length - 1 && !qoderAbortRef.current) {
        await sleep(2200 + Math.floor(Math.random() * 1300));
      }
    }

    setQoderClaimState((prev) => ({
      ...prev,
      running: false,
      completed: claimableRows.length,
      currentEmail: null,
      doneMessage: `Completed! ${claimed} claimed (+${credits} credits), ${failed} failed.`,
    }));
    onAfterClaimAll();
  }, [qoderClaimState.running, checkin, onCheckinChange, onAfterClaimAll]);

  const handleQoderAbort = useCallback(() => {
    qoderAbortRef.current = true;
  }, []);

  const qoderRows = checkin?.rows ?? [];
  const qoderClaimableCount = qoderRows.filter((r) => r.status === 'claimable').length;
  const qoderClaimedCount = qoderRows.filter((r) => r.status === 'claimed').length;
  const qoderNoOfferCount = qoderRows.filter((r) => r.status === 'none').length;
  const qoderUnreadableCount = qoderRows.filter((r) => r.status === null).length;
  const qoderTotalAccounts = qoderRows.length;
  const qoderProgressPercent =
    qoderClaimState.total > 0 ? Math.round((qoderClaimState.completed / qoderClaimState.total) * 100) : 0;

  const qoderLiveRemaining = qoderRows
    .map((r) => r.credits?.remaining)
    .filter((n): n is number => typeof n === 'number' && Number.isFinite(n));
  const qoderCreditsLeft = qoderLiveRemaining.length > 0 ? qoderLiveRemaining.reduce((a, b) => a + b, 0) : null;
  const qoderCreditsReadCount = qoderLiveRemaining.length;
  const qoderWindow = qoderRows.find((r) => r.dailyWindow)?.dailyWindow ?? null;
  const qoderWindowOpen = qoderWindow?.open ?? false;

  return (
    <section className="rewards-bar">
      <div className="rewards-bar-left">
        <span className="rewards-bar-title">
          <PointsSparkleIcon />
          <span>Daily Credits</span>
        </span>
        <div className="rewards-bar-pills">
          <span className={cx('rewards-pill', Boolean(qoderCreditsLeft) && 'is-gold')} title={`balance of ${qoderCreditsReadCount} account(s)`}>
            {qoderCreditsLeft === null ? '--' : qoderCreditsLeft} credits left
          </span>
          <span className={cx('rewards-pill', qoderClaimableCount > 0 && 'is-highlight')}>
            {qoderClaimableCount} claimable
          </span>
          <span className="rewards-pill">
            {checkin === null ? '--' : `${qoderClaimedCount}/${qoderTotalAccounts}`} claimed
          </span>
          <span className="rewards-pill">{qoderNoOfferCount} no offer</span>
          {qoderUnreadableCount > 0 && (
            <span className="rewards-pill is-bad">{qoderUnreadableCount} unreadable</span>
          )}
        </div>
      </div>

      <div className="rewards-bar-right">
        <button
          type="button"
          className={cx('rewards-btn', qoderClaimableCount > 0 && !qoderClaimState.running && 'is-ready')}
          onClick={() => void handleQoderClaimAll()}
          disabled={qoderClaimState.running || qoderClaimableCount === 0}
          title="Anti-ban safe pacing: 2.2s–3.5s sequential delay"
        >
          {qoderClaimState.running ? (
            <>
              <RefreshIcon spinning={true} />
              <span>Claiming {qoderClaimState.completed}/{qoderClaimState.total}…</span>
            </>
          ) : qoderClaimableCount > 0 ? (
            <>
              <PointsSparkleIcon />
              <span>Claim All ({qoderClaimableCount})</span>
            </>
          ) : (
            <>
              <CheckmarkDoneIcon />
              <span>
                {checkin === null
                  ? 'Reading…'
                  : qoderTotalAccounts === 0
                    ? 'No Accounts'
                    : qoderWindowOpen
                      ? 'Nothing to Claim'
                      : 'Window Shut'}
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
            Stop
          </button>
        )}
      </div>

      {checkinError && (
        <div className="birdseye-error-box" style={{ width: '100%' }}>
          <strong>Qoder daily credit check failed</strong>: {checkinError}
        </div>
      )}

      {(qoderClaimState.running || qoderClaimState.total > 0) && (
        <div className="rewards-bar-progress">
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
              className={cx('birdseye-progress-fill', qoderClaimState.running && 'is-animated')}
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
          </div>
          {qoderClaimState.log.length > 0 && (
            <ul className="birdseye-log-list" style={{ maxHeight: '110px', overflow: 'auto' }}>
              {qoderClaimState.log.map((item) => (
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
