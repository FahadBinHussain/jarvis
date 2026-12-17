import assert from 'node:assert/strict';
import test from 'node:test';
import { GmailQuotaQueue, QuotaError, isQuotaError } from '../src/quota.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('quota error detection matches the gmail shapes', () => {
  assert.equal(isQuotaError(429, ''), true);
  assert.equal(isQuotaError(403, 'Quota exceeded for quota metric'), true);
  assert.equal(isQuotaError(403, 'userRateLimitExceeded'), true);
  assert.equal(isQuotaError(403, 'insufficient permissions'), false);
  assert.equal(isQuotaError(500, 'quota exceeded'), false);
});

test('plain work runs and resolves', async () => {
  const q = new GmailQuotaQueue('a@example.com', 2, 1);
  const out = await q.enqueue(async () => 42, 5);
  assert.equal(out, 42);
});

test('a quota error pauses the queue, retries, and then succeeds', async () => {
  const q = new GmailQuotaQueue('b@example.com', 1, 1);
  let attempts = 0;
  const out = await q.enqueue(async () => {
    attempts++;
    if (attempts < 3) {
      const err = new QuotaError('quota exceeded');
      err.retryAfterSec = 1; // a one-second pause keeps the test fast while still engaging the pause + burst guard
      throw err;
    }
    return 'ok';
  }, 5);
  assert.equal(out, 'ok');
  assert.equal(attempts, 3);
});

test('backoff escalates once per burst, not once per concurrent failure', async () => {
  const q = new GmailQuotaQueue('c@example.com', 4, 1);
  // each item fails on its OWN first attempt, after a short in-flight delay
  // so all four are genuinely concurrent when the quota errors land (real
  // gmail calls take 100ms+, never 0ms -- an instant failure would drain
  // the burst before the other items even start).
  const failOwnFirstAttempt = () => {
    let tried = false;
    return async () => {
      // 100ms, not 0ms: every item must be IN FLIGHT before the first quota
      // error lands. measured 2026-12-04: with a 5ms delay the FOURTH item had
      // not even started when the first error paused the queue, so it only
      // failed AFTER the pause had expired - a second burst, a second
      // escalation, and a floor of 13 instead of 10. the queue pauses the
      // items it never started, so "concurrent" has to mean "already running".
      await sleep(100);
      if (!tried) {
        tried = true;
        const err = new QuotaError('quota exceeded');
        err.retryAfterSec = 1;
        throw err;
      }
      return 'ok';
    };
  };
  await Promise.all([
    q.enqueue(failOwnFirstAttempt(), 5),
    q.enqueue(failOwnFirstAttempt(), 5),
    q.enqueue(failOwnFirstAttempt(), 5),
    q.enqueue(failOwnFirstAttempt(), 5),
  ]);
  // exactly one escalation happened (10 -> 15), and the four successes
  // relaxed it back to the floor (15 -> 13 -> 11 -> 10). any extra
  // escalation would leave the floor unreachable: two escalations end at
  // 15, four at 45.
  const status = q.getStatus();
  assert.equal(status.backoffSec, 10, `expected one escalation relaxed back to the floor, got backoffSec=${status.backoffSec}`);
});

test('a non-quota error rejects immediately without pausing', async () => {
  const q = new GmailQuotaQueue('d@example.com', 1, 1);
  await assert.rejects(q.enqueue(async () => {
    throw new Error('real failure');
  }, 5), /real failure/);
  assert.equal(q.getStatus().paused, false);
  await sleep(5);
});
