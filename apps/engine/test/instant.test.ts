// runner: unit
/**
 * instant mail (src/instant.ts): outlook graph subscriptions, yahoo
 * IDLE, proton fast poll -- all against fakes, no network, no db.
 *
 * pinned here:
 *  - subscription create carries clientState + notificationUrl +
 *    me/messages; an existing healthy subscription is left alone; one
 *    expiring within a day is renewed, not recreated.
 *  - a notification with the right clientState triggers that
 *    account's sync; a wrong clientState is refused and syncs nothing.
 *  - yahoo IDLE: 'exists' triggers sync; no stored password = no loop.
 *  - proton fast poll: overlapping ticks skip, failures are recorded.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import type { EngineConfig } from '../src/config.js';
import {
  OutlookSubscriptions,
  ProtonFastPoll,
  YahooIdle,
  outlookClientState,
} from '../src/instant.js';

const cfg = {
  sharedSecret: 'test-shared-secret',
  outlookWebhookUrl: 'https://example.test/outlook-webhook',
} as EngineConfig;

function outlookHarness(existing: unknown[]) {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  const synced: string[] = [];
  const subs = new OutlookSubscriptions({
    cfg,
    listOutlookAccounts: async () => ['a@outlook.com'],
    graphCall: async (_email, method, path, body) => {
      calls.push({ method, path, body });
      if (method === 'GET') return { value: existing } as never;
      if (method === 'POST') return { id: 'sub-new', expirationDateTime: '2026-12-25T00:00:00Z' } as never;
      return { id: 'sub-old', expirationDateTime: '2026-12-25T00:00:00Z' } as never;
    },
    syncAccount: async (email) => {
      synced.push(email);
    },
    now: () => Date.parse('2026-12-19T00:00:00Z'),
  });
  return { subs, calls, synced };
}

test('outlook: creates a subscription when none exists', async () => {
  const { subs, calls } = outlookHarness([]);
  await subs.ensureAll();
  const post = calls.find((c) => c.method === 'POST');
  assert.ok(post, 'expected a create call');
  const body = post.body as Record<string, string>;
  assert.equal(body.resource, 'me/messages');
  assert.equal(body.notificationUrl, 'https://example.test/outlook-webhook');
  assert.equal(body.clientState, outlookClientState(cfg));
  assert.equal(subs.status()['a@outlook.com']?.id, 'sub-new');
});

test('outlook: healthy existing subscription is left alone', async () => {
  const { subs, calls } = outlookHarness([
    {
      id: 'sub-old',
      resource: 'me/messages',
      notificationUrl: 'https://example.test/outlook-webhook',
      expirationDateTime: '2026-12-24T00:00:00Z',
    },
  ]);
  await subs.ensureAll();
  assert.equal(calls.filter((c) => c.method !== 'GET').length, 0);
  assert.equal(subs.status()['a@outlook.com']?.id, 'sub-old');
});

test('outlook: expiring subscription is renewed, not recreated', async () => {
  const { subs, calls } = outlookHarness([
    {
      id: 'sub-old',
      resource: 'me/messages',
      notificationUrl: 'https://example.test/outlook-webhook',
      expirationDateTime: '2026-12-19T12:00:00Z',
    },
  ]);
  await subs.ensureAll();
  assert.ok(calls.some((c) => c.method === 'PATCH' && c.path === '/me/subscriptions/sub-old'));
  assert.equal(calls.filter((c) => c.method === 'POST').length, 0);
});

test('outlook: notification with right clientState syncs, wrong one refused', async () => {
  const { subs, synced } = outlookHarness([]);
  await subs.ensureAll();
  const good = subs.handleNotification({
    value: [{ subscriptionId: 'sub-new', clientState: outlookClientState(cfg) }],
  });
  assert.deepEqual(good, { accepted: 1, refused: 0 });
  const bad = subs.handleNotification({
    value: [{ subscriptionId: 'sub-new', clientState: 'forged' }],
  });
  assert.deepEqual(bad, { accepted: 0, refused: 1 });
  assert.deepEqual(synced, ['a@outlook.com']);
});

class FakeImap extends EventEmitter {
  connected = false;
  async connect(): Promise<void> {
    this.connected = true;
  }
  async mailboxOpen(): Promise<unknown> {
    return { exists: 1 };
  }
  async logout(): Promise<void> {
    this.emit('close');
  }
}

test('yahoo idle: exists event triggers sync', async () => {
  const fake = new FakeImap();
  const synced: string[] = [];
  const idle = new YahooIdle({
    listSeededAccounts: async () => ['y@yahoo.com'],
    loadPassword: async () => 'app-password',
    createIdleClient: () => fake as never,
    syncAccount: async (email) => {
      synced.push(email);
    },
    sleep: async () => new Promise<void>(() => undefined),
    recycleMs: 60_000,
  });
  await idle.start();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(idle.status()['y@yahoo.com']?.connected, true);
  fake.emit('exists', { count: 2 });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(synced, ['y@yahoo.com']);
  idle.stop();
  fake.emit('close');
});

test('yahoo idle: no stored password means no loop, loudly recorded', async () => {
  const idle = new YahooIdle({
    listSeededAccounts: async () => ['dark@yahoo.com'],
    loadPassword: async () => null,
    createIdleClient: () => {
      throw new Error('must not be called');
    },
    syncAccount: async () => undefined,
  });
  await idle.start();
  await new Promise((r) => setTimeout(r, 20));
  assert.match(idle.status()['dark@yahoo.com']?.lastError ?? '', /dark by decision/);
  idle.stop();
});

test('proton fast poll: overlapping tick skips, failure recorded', async () => {
  let release: (() => void) | null = null;
  const poll = new ProtonFastPoll(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    20_000,
  );
  const first = poll.tick();
  await poll.tick();
  assert.equal(poll.state.skippedTicks, 1);
  release?.();
  await first;
  assert.equal(poll.state.lastError, null);

  const failing = new ProtonFastPoll(async () => {
    throw new Error('sidecar died');
  }, 20_000);
  await failing.tick();
  assert.match(failing.state.lastError ?? '', /sidecar died/);
});
