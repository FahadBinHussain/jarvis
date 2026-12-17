import assert from 'node:assert/strict';
import test from 'node:test';
import type { EngineConfig } from '../src/config.js';
import type { Db } from '../src/db/client.js';
import type { GmailClient } from '../src/gmail.js';
import type { GraphClient } from '../src/microsoft.js';
import { buildApp } from '../src/server.js';
import { SyncEngine } from '../src/sync.js';

/**
 * POST /api/trash: bearer-gated, validates the shape, refuses unknown
 * accounts, and answers the id map for ids graph re-issued on the
 * move -- the shell's undo toast untrashes by the mapped ids, because
 * the old outlook ids 404 after the move (measured live 2026-11-16:
 * a move answered a new id, the old one ErrorItemNotFound from then
 * on). gmail and proton ids never change, so their map is empty.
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
const AUTH = { authorization: 'Bearer test-shared', 'content-type': 'application/json' };

function buildRoute() {
  const trashed: Array<{ email: string; ids: string[] }> = [];
  const db = {
    query: {
      accounts: {
        findFirst: async () => ({ email: KNOWN }),
        findMany: async () => [{ email: KNOWN }],
      },
    },
  } as unknown as Db;
  const sync = {
    trashMessages: async (email: string, ids: string[]) => {
      trashed.push({ email, ids });
      return { m1: 'm1-moved' };
    },
  } as unknown as SyncEngine;
  const graph = {} as unknown as GraphClient;
  return { app: buildApp({ cfg, db, sync, graph }), trashed };
}

test('trash hands the ids to sync and answers the count plus the id map', async () => {
  const { app, trashed } = buildRoute();
  const res = await app.request('/api/trash', {
    method: 'POST',
    headers: AUTH,
    body: JSON.stringify({ account: KNOWN, ids: ['m1', 'm2'] }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, account: KNOWN, trashed: 2, idMap: { m1: 'm1-moved' } });
  assert.deepEqual(trashed, [{ email: KNOWN, ids: ['m1', 'm2'] }]);
});

test('trash without a bearer is 401', async () => {
  const { app } = buildRoute();
  const res = await app.request('/api/trash', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ account: KNOWN, ids: ['m1'] }),
  });
  assert.equal(res.status, 401);
});

test('trash with an empty ids list is 400', async () => {
  const { app, trashed } = buildRoute();
  const res = await app.request('/api/trash', {
    method: 'POST',
    headers: AUTH,
    body: JSON.stringify({ account: KNOWN, ids: [] }),
  });
  assert.equal(res.status, 400);
  assert.equal(trashed.length, 0, 'nothing is trashed on a bad request');
});

/* --- sync level: the map itself --------------------------------------- */

function buildSync(provider: string, graph: GraphClient, gmail: GmailClient): SyncEngine {
  const db = {
    query: {
      accounts: {
        findFirst: async () => ({ email: KNOWN, provider }),
      },
    },
  } as unknown as Db;
  const sync = new SyncEngine(cfg, db, gmail, graph);
  // the post-trash sync kick is not under test here -- the real one
  // would walk the provider delta against this stub db.
  sync.syncAccount = async () => {};
  return sync;
}

test('trashMessages on outlook returns the ids graph re-issued on the move', async () => {
  const moves: Array<{ email: string; id: string; destinationId: string }> = [];
  const graph = {
    moveMessage: async (email: string, id: string, destinationId: string) => {
      moves.push({ email, id, destinationId });
      return `${id}-moved`;
    },
  } as unknown as GraphClient;
  const sync = buildSync('outlook', graph, {} as unknown as GmailClient);
  const idMap = await sync.trashMessages(KNOWN, ['m1', 'm2']);
  assert.deepEqual(idMap, { m1: 'm1-moved', m2: 'm2-moved' });
  assert.deepEqual(moves, [
    { email: KNOWN, id: 'm1', destinationId: 'deleteditems' },
    { email: KNOWN, id: 'm2', destinationId: 'deleteditems' },
  ]);
});

test('trashMessages on outlook omits ids graph left unchanged', async () => {
  const graph = {
    moveMessage: async (_email: string, id: string, _destinationId: string) => id,
  } as unknown as GraphClient;
  const sync = buildSync('outlook', graph, {} as unknown as GmailClient);
  assert.deepEqual(await sync.trashMessages(KNOWN, ['m1']), {});
});

test('trashMessages on gmail returns an empty map -- gmail ids never change', async () => {
  const trashed: string[] = [];
  const gmail = {
    trashMessage: async (_email: string, id: string) => {
      trashed.push(id);
    },
  } as unknown as GmailClient;
  const sync = buildSync('gmail', {} as unknown as GraphClient, gmail);
  assert.deepEqual(await sync.trashMessages(KNOWN, ['m1']), {});
  assert.deepEqual(trashed, ['m1']);
});
