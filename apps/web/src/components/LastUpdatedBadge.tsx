import { useEffect, useState, type ReactNode } from 'react';
import { cx } from '../cx';
import { ClockPulseIcon } from './icons';

export interface LastUpdatedBadgeProps {
  checkedAt?: string | null;
  loading?: boolean;
  ttlMs?: number;
  label?: string;
  className?: string;
}

export function LastUpdatedBadge({
  checkedAt,
  loading = false,
  ttlMs,
  label = 'UPDATED',
  className,
}: LastUpdatedBadgeProps): ReactNode {
  const [, setTick] = useState(0);

  useEffect(() => {
    // Re-render periodically to keep relative time (15s ago, 2m ago) ticking live
    const timer = setInterval(() => setTick((t) => t + 1), 3000);
    return () => clearInterval(timer);
  }, []);

  if (!checkedAt) return null;

  const date = new Date(checkedAt);
  if (Number.isNaN(date.getTime())) return null;

  const now = Date.now();
  const diffSec = Math.max(0, Math.floor((now - date.getTime()) / 1000));

  let relative = 'just now';
  if (diffSec < 10) {
    relative = 'just now';
  } else if (diffSec < 60) {
    relative = `${diffSec}s ago`;
  } else if (diffSec < 3600) {
    const mins = Math.floor(diffSec / 60);
    const secs = diffSec % 60;
    relative = mins === 1 && secs === 0 ? '1m ago' : `${mins}m ${secs}s ago`;
  } else {
    const hours = Math.floor(diffSec / 3600);
    relative = `${hours}h ago`;
  }

  // Exact local time formatted with seconds
  const exactTime = date.toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });

  const fullDate = date.toLocaleString();
  const isStale = ttlMs ? diffSec * 1000 > ttlMs : diffSec > 300;
  const isCached = diffSec > 15;

  return (
    <span
      className={cx(
        'last-updated-badge',
        loading ? 'is-loading' : isStale ? 'is-stale' : isCached ? 'is-cached' : 'is-fresh',
        className,
      )}
      title={`Exact update time: ${fullDate} (${diffSec}s ago)${ttlMs ? ` · Cache TTL: ${Math.round(ttlMs / 60000)}m` : ''}`}
    >
      <span className="last-updated-dot" aria-hidden="true" />
      <span className="last-updated-icon"><ClockPulseIcon /></span>
      <span className="last-updated-text">
        <span className="last-updated-label">{label}</span>{' '}
        <strong className="last-updated-time">{exactTime}</strong>{' '}
        <span className="last-updated-rel">({relative})</span>
      </span>
      {isCached && (
        <span className="last-updated-pill">
          {isStale ? 'EXPIRED' : 'CACHED'}
        </span>
      )}
    </span>
  );
}

export default LastUpdatedBadge;
