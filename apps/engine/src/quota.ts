/**
 * Per-account quota pacing for the Gmail API -- a typed port of the queue
 * the local inbox grew after it exhausted Gmail's per-minute Total Query
 * Cost quota the hard way (see emails/inbox/gmail-list.mjs):
 *
 * - every Gmail call for one mailbox runs through that mailbox's queue:
 *   bounded concurrency, a minimum gap between request starts.
 * - a quota error (HTTP 429, or a 403 whose body names the rate limits)
 *   pauses the whole queue; the failed call is re-queued up to 5 times.
 * - the backoff escalates ONCE per burst: concurrent 403s in the same burst
 *   used to multiply the backoff 4x in one go, which turned a one-minute
 *   limit into a four-minute silence. the guard here is `alreadyPaused`.
 * - success slowly relaxes the backoff back to the floor.
 *
 * Quota is metered per user per minute (6000 units/min on current
 * projects), so the queue is per account: one hot mailbox must never pace
 * the other 67.
 */

export class QuotaError extends Error {
  readonly isQuota = true;
  retryAfterSec?: number;
  constructor(message: string) {
    super(message);
    this.name = 'QuotaError';
  }
}

export function isQuotaError(status: number, body: string): boolean {
  if (status === 429) return true;
  if (status === 403) {
    return /quota\s*exceeded|rate.?limit|userRateLimitExceeded|rateLimitExceeded|total query cost|units per minute/i.test(
      body,
    );
  }
  return false;
}

/** published per-call quota costs (units). history.list is the cheap one --
 *  it is the entire economic argument for sync-over-polling. */
export const QUOTA_COST = {
  historyList: 2,
  messagesList: 5,
  messagesGetMetadata: 5,
  messagesGetFull: 20,
  threadsGet: 40,
  watch: 5,
  profile: 1,
  /** the write side (gmail.modify): send is the expensive one -- 100
   *  units is google's published price, and the reason compose goes
   *  through the same queue instead of around it. batchModify, trash
   *  and untrash are 5 each; batchModify covers the whole id list in
   *  one call. */
  messagesSend: 100,
  messagesBatchModify: 5,
  messagesTrash: 5,
  messagesUntrash: 5,
} as const;

interface QueuedItem<T> {
  fn: () => Promise<T>;
  cost: number;
  attempt: number;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
}

export interface QueueStatus {
  email: string;
  queued: number;
  active: number;
  paused: boolean;
  resetsInSec: number;
  backoffSec: number;
}

const BASE_BACKOFF_SEC = 10;
const MAX_BACKOFF_SEC = 60;
const MAX_ATTEMPTS = 5;

export class GmailQuotaQueue {
  private queue: QueuedItem<unknown>[] = [];
  private active = 0;
  private lastStart = 0;
  private pausedUntil = 0;
  private pauseTimer: ReturnType<typeof setTimeout> | null = null;
  private backoffSec = BASE_BACKOFF_SEC;

  constructor(
    readonly email: string,
    readonly concurrency = 4,
    readonly minIntervalMs = 50,
  ) {}

  isPaused(): boolean {
    return Date.now() < this.pausedUntil;
  }

  pause(seconds: number, reason: string): void {
    const target = Date.now() + seconds * 1000;
    if (target <= this.pausedUntil) return;
    this.pausedUntil = target;
    console.log(
      `[quota] ${this.email}: paused for ${seconds}s (${reason}). ${this.queue.length} item(s) waiting.`,
    );
    if (this.pauseTimer) clearTimeout(this.pauseTimer);
    this.pauseTimer = setTimeout(() => {
      this.pauseTimer = null;
      this.schedule();
    }, seconds * 1000);
  }

  enqueue<T>(fn: () => Promise<T>, cost: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.queue.push({ fn, cost, attempt: 0, resolve: resolve as (v: unknown) => void, reject });
      this.schedule();
    });
  }

  private schedule(): void {
    if (this.isPaused()) return;
    while (this.active < this.concurrency && this.queue.length > 0) {
      const elapsed = Date.now() - this.lastStart;
      if (elapsed < this.minIntervalMs) {
        setTimeout(() => this.schedule(), this.minIntervalMs - elapsed);
        return;
      }
      this.lastStart = Date.now();
      const item = this.queue.shift();
      if (!item) return;
      this.active++;
      void this.runItem(item).finally(() => {
        this.active--;
        this.schedule();
      });
    }
  }

  private async runItem(item: QueuedItem<unknown>): Promise<void> {
    item.attempt++;
    try {
      const res = await item.fn();
      if (this.backoffSec > BASE_BACKOFF_SEC) {
        this.backoffSec = Math.max(BASE_BACKOFF_SEC, this.backoffSec - 2);
      }
      item.resolve(res);
    } catch (err) {
      if (err instanceof QuotaError) {
        const alreadyPaused = this.isPaused();
        // the original's `retryAfterSec || backoffSec`: a 0/absent header
        // must not shrink the pause to nothing, or the queue drains into
        // the still-closed limit and the burst guard below never engages.
        const waitSec = err.retryAfterSec || this.backoffSec;
        if (!alreadyPaused) {
          this.backoffSec = Math.min(MAX_BACKOFF_SEC, Math.round(this.backoffSec * 1.5));
          this.pause(waitSec, err.message);
        }
        if (item.attempt <= MAX_ATTEMPTS) {
          this.queue.unshift(item);
          return;
        }
      }
      item.reject(err);
    }
  }

  getStatus(): QueueStatus {
    const paused = this.isPaused();
    return {
      email: this.email,
      queued: this.queue.length,
      active: this.active,
      paused,
      resetsInSec: paused ? Math.max(0, Math.ceil((this.pausedUntil - Date.now()) / 1000)) : 0,
      backoffSec: this.backoffSec,
    };
  }
}

const queues = new Map<string, GmailQuotaQueue>();

export function getQueue(email: string): GmailQuotaQueue {
  let q = queues.get(email);
  if (!q) {
    q = new GmailQuotaQueue(email);
    queues.set(email, q);
  }
  return q;
}
