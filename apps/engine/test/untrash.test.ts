import assert from 'node:assert/strict';
import test from 'node:test';
import type { EngineConfig } from '../src/config.js';
import type { Db } from '../src/db/client.js';
import type { GraphClient } from '../src/microsoft.js';
import { buildApp } from '../src/server.js';
import type { SyncEngine } from '../src/sync.js';

/**
 * POST /api/untrash: the undo half of POST /api/trash. the route is
 * bearer-gated, validates the same shape, refuses unknown accounts,
 * and hands the ids to sync.untrashMessages -- which is what actually
 * moves them back to the inbox. no network, no database: the db stub
 * knows one enrolled account, the sync stub records the call.
 */

const cfg: EngineConfig = {
  port: 0,
  databaseUrl: 'postgres://unused',
  tokenEncryptionKey: Buffer.alloc(32),
  googleClientId: 'test-client',
  googleClientSecret: 'test-secret',
  googleRedirectUri: 'https://engine.example.com/oauth/callback',
  pubsubTopic: 'projects/test/topics/gmail-push',
  pubsubVerificationToken: 'test-token',
  sharedSecret: 'test-shared',
  catchupIntervalMs: 60_000,
  gmailCatchupIntervalMs: 30 * 60_000,
  outlookFullIntervalMs: 30 * 60_000,
  watchRenewWindowMs: 60_000,
  initialSyncLimit: 10,
  shellBaseUrl: 'https://shell.example.com',
  msClientId: null,
  msClientSecret: null,
  msTenant: 'common',
  msRedirectUri: null,
  protonBin: 'proton',
};

const KNOWN = 'known@example.com';

function build() {
  const untrashed: Array<{ email: string; ids: string[] }> = [];
  const db = {
    query: {
      accounts: {
        findFirst: async () => ({ email: KNOWN }),
        findMany: async () => [{ email: KNOWN }],
      },
    },
  } as unknown as Db;
  const sync = {
    untrashMessages: async (email: string, ids: string[]) => {
      untrashed.push({ email, ids });
    },
  } as unknown as SyncEngine;
  const graph = {} as unknown as GraphClient;
  return { app: buildApp({ cfg, db, sync, graph }), untrashed };
}

const AUTH = { authorization: 'Bearer test-shared', 'content-type': 'application/json' };

test('untrash hands the ids to sync and answers the count', async () => {
  const { app, untrashed } = build();
  const res = await app.request('/api/untrash', {
    method: 'POST',
    headers: AUTH,
    body: JSON.stringify({ account: KNOWN, ids: ['m1', 'm2'] }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, account: KNOWN, untrashed: 2 });
  assert.deepEqual(untrashed, [{ email: KNOWN, ids: ['m1', 'm2'] }]);
});

test('untrash without a bearer is 401', async () => {
  const { app } = build();
  const res = await app.request('/api/untrash', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ account: KNOWN, ids: ['m1'] }),
  });
  assert.equal(res.status, 401);
});

test('untrash with an empty ids list is 400', async () => {
  const { app, untrashed } = build();
  const res = await app.request('/api/untrash', {
    method: 'POST',
    headers: AUTH,
    body: JSON.stringify({ account: KNOWN, ids: [] }),
  });
  assert.equal(res.status, 400);
  assert.equal(untrashed.length, 0, 'nothing is untrashed on a bad request');
});
