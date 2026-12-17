import assert from 'node:assert/strict';
import test from 'node:test';
import type { EngineConfig } from '../src/config.js';
import type { Db } from '../src/db/client.js';
import type { GraphClient } from '../src/microsoft.js';
import { buildApp } from '../src/server.js';
import type { SyncEngine } from '../src/sync.js';

/**
 * POST /api/outlook/import (device-code flow, 2026-12-03): the shell
 * mints a refresh token against the microsoft-owned public client and
 * hands it here -- the engine stores it encrypted, records the client
 * that minted it, and starts the first sync. the route sits behind
 * the same bearer gate as every other /api/* route, validates all
 * three fields loudly, and never logs a token value.
 *
 * the app is built with a stubbed db (insert captures values + the
 * onConflictDoUpdate set) and a stubbed sync -- no network, no
 * database, no boot.
 */

const baseCfg: EngineConfig = {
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

interface InsertedRow {
  values: Record<string, unknown>;
  set: Record<string, unknown>;
}

function stubDb() {
  const inserted: InsertedRow[] = [];
  const db = {
    insert: () => ({
      values: (v: Record<string, unknown>) => ({
        onConflictDoUpdate: async (opts: { set: Record<string, unknown> }) => {
          inserted.push({ values: v, set: opts.set });
          return [{}];
        },
      }),
    }),
  } as unknown as Db;
  return { db, inserted };
}

function stubSync() {
  const calls: [string, string][] = [];
  const sync = {
    syncAccount: async (email: string, reason: string) => {
      calls.push([email, reason]);
    },
  } as unknown as SyncEngine;
  return { sync, calls };
}

const graph = {} as unknown as GraphClient;

function importRequest(body: unknown, authed: boolean) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (authed) headers['authorization'] = 'Bearer test-shared';
  return { method: 'POST', headers, body: JSON.stringify(body) };
}

test('import without auth is 401 and stores nothing', async () => {
  const { db, inserted } = stubDb();
  const { sync } = stubSync();
  const app = buildApp({ cfg: baseCfg, db, sync, graph });
  const res = await app.request(
    '/api/outlook/import',
    importRequest({ email: 'a@outlook.com', refreshToken: 'rt-1', msClientId: 'client-1' }, false),
  );
  assert.equal(res.status, 401);
  assert.equal(inserted.length, 0);
});

test('import with a valid grant stores the encrypted row and starts a sync', async () => {
  const { db, inserted } = stubDb();
  const { sync, calls } = stubSync();
  const app = buildApp({ cfg: baseCfg, db, sync, graph });
  const res = await app.request(
    '/api/outlook/import',
    importRequest({ email: 'New@Outlook.com', refreshToken: 'rt-1', msClientId: 'client-1' }, true),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, email: 'new@outlook.com' });
  assert.equal(inserted.length, 1);
  const row = inserted[0] as InsertedRow;
  assert.equal(row.values['email'], 'new@outlook.com');
  assert.equal(row.values['provider'], 'outlook');
  assert.equal(row.values['msClientId'], 'client-1');
  assert.equal(typeof row.values['refreshTokenEnc'], 'string');
  assert.ok((row.values['refreshTokenEnc'] as string).startsWith('v1.'));
  assert.notEqual(row.values['refreshTokenEnc'], 'rt-1');
  assert.equal(row.set['msClientId'], 'client-1');
  assert.equal(row.set['provider'], 'outlook');
  assert.deepEqual(calls, [['new@outlook.com', 'import']]);
});

test('import without refreshToken is a loud 400 and stores nothing', async () => {
  const { db, inserted } = stubDb();
  const { sync } = stubSync();
  const app = buildApp({ cfg: baseCfg, db, sync, graph });
  const res = await app.request(
    '/api/outlook/import',
    importRequest({ email: 'a@outlook.com', msClientId: 'client-1' }, true),
  );
  assert.equal(res.status, 400);
  assert.match((await res.json() as { error: string }).error, /refreshToken is required/);
  assert.equal(inserted.length, 0);
});

test('import without msClientId is a loud 400 and stores nothing', async () => {
  const { db, inserted } = stubDb();
  const { sync } = stubSync();
  const app = buildApp({ cfg: baseCfg, db, sync, graph });
  const res = await app.request(
    '/api/outlook/import',
    importRequest({ email: 'a@outlook.com', refreshToken: 'rt-1' }, true),
  );
  assert.equal(res.status, 400);
  assert.match((await res.json() as { error: string }).error, /msClientId is required/);
  assert.equal(inserted.length, 0);
});

test('import with a bad email is a loud 400 and stores nothing', async () => {
  const { db, inserted } = stubDb();
  const { sync } = stubSync();
  const app = buildApp({ cfg: baseCfg, db, sync, graph });
  const res = await app.request(
    '/api/outlook/import',
    importRequest({ email: 'not-an-address', refreshToken: 'rt-1', msClientId: 'client-1' }, true),
  );
  assert.equal(res.status, 400);
  assert.match((await res.json() as { error: string }).error, /email is required/);
  assert.equal(inserted.length, 0);
});
