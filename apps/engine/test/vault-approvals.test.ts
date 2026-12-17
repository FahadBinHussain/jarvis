import assert from 'node:assert/strict';
import test from 'node:test';
import { expandScopes, hasScope, validateScopes } from '../src/apikeys.js';
import type { EngineConfig } from '../src/config.js';
import type { Db } from '../src/db/client.js';
import type { GraphClient } from '../src/microsoft.js';
import { buildApp } from '../src/server.js';
import type { SyncEngine } from '../src/sync.js';
import {
  MemoryVaultUnlockStore,
  approveVaultUnlockRequest,
  createDeviceKeyVerifier,
  createVaultUnlockRequest,
  fetchVaultCiphertextOnce,
  validateCreateVaultUnlockRequest,
  type DeviceKeyVerifier,
} from '../src/vault-approvals.js';

/**
 * vault unlock approvals, relay model: the full HTTP flow against
 * the real routes with an in-memory store and a fake device-key
 * verifier -- no network, no database, no boot (no test may write
 * to the production mirror). the drizzle store's conditional
 * UPDATEs carry the same semantics as the memory store's checks;
 * the live apply + a real-key smoke test happen against the
 * deployed engine, never here.
 *
 * ciphertext is a fake opaque blob throughout: the engine never
 * sees a master password, and the tests pin that it never leaks
 * one -- list/get responses must not contain the blob anywhere.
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

const sync = { syncAccount: async () => {} } as unknown as SyncEngine;
const graph = { fetchProfileEmail: async () => 'ms-user@example.com' } as unknown as GraphClient;
const stubDb = {} as unknown as Db;

const DEVICE_KEY = 'monitor_live_' + 'd'.repeat(43);
const WRONG_SCOPE_KEY = 'monitor_live_' + 'w'.repeat(43);
const SHELL = { authorization: 'Bearer test-shared' };
const DEVICE = { authorization: `Bearer ${DEVICE_KEY}` };

/** the fake verifier stands in for createDeviceKeyVerifier (hash
 *  lookup + scope check against the api_keys table): the device key
 *  is known with vault:request, the wrong-scope key carries only
 *  mail:read, anything else is unknown. */
function fakeVerifier(): DeviceKeyVerifier {
  return async (rawKey) => {
    if (rawKey === DEVICE_KEY) {
      return { ok: true, key: { keyId: 'mk_test_shared', scopes: ['vault:request'] } };
    }
    if (rawKey === WRONG_SCOPE_KEY) {
      return { ok: true, key: { keyId: 'mk_test_wrong_scope', scopes: ['mail:read'] } };
    }
    return { ok: false, status: 401, error: 'invalid api key' };
  };
}

function makeApp() {
  const store = new MemoryVaultUnlockStore();
  const app = buildApp({
    cfg: baseCfg,
    db: stubDb,
    sync,
    graph,
    vaultStore: store,
    verifyDeviceKey: fakeVerifier(),
  });
  return { app, store };
}

function createBody(sid: string, deviceId = 'device-a') {
  return {
    sid,
    code: '4821',
    publicKey: '-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n-----END PUBLIC KEY-----',
    host: 'device-a',
    agent: 'test-agent',
    model: 'test-model',
    ctx: 'test unlock',
    ttlMinutes: 5,
    deviceId,
  };
}

const CIPHERTEXT = 'vault-test-ciphertext-blob-only-the-device-can-decrypt';

async function createAndApprove(app: ReturnType<typeof makeApp>['app'], sid: string) {
  const created = await app.request('/api/vault/unlock-requests', {
    method: 'POST',
    headers: { ...DEVICE, 'content-type': 'application/json' },
    body: JSON.stringify(createBody(sid)),
  });
  assert.equal(created.status, 201);
  const approved = await app.request(`/api/vault/unlock-requests/${sid}/ciphertext`, {
    method: 'POST',
    headers: { ...SHELL, 'content-type': 'application/json' },
    body: JSON.stringify({ ciphertext: CIPHERTEXT, approvedBy: 'operator@example.com' }),
  });
  assert.equal(approved.status, 200);
  return approved;
}

test('create -> approve -> one-time fetch -> 410 on the second fetch', async () => {
  const { app } = makeApp();
  const created = await app.request('/api/vault/unlock-requests', {
    method: 'POST',
    headers: { ...DEVICE, 'content-type': 'application/json' },
    body: JSON.stringify(createBody('mf-vault-flow-1')),
  });
  assert.equal(created.status, 201);
  const createdBody = (await created.json()) as { request: { sid: string; status: string; deviceKeyId: string } };
  assert.equal(createdBody.request.sid, 'mf-vault-flow-1');
  assert.equal(createdBody.request.status, 'pending');
  assert.equal(createdBody.request.deviceKeyId, 'mk_test_shared');
  assert.equal(JSON.stringify(createdBody).includes(CIPHERTEXT), false, 'no ciphertext at create time');

  // pending: nothing to fetch yet.
  const early = await app.request('/api/vault/unlock-requests/mf-vault-flow-1/ciphertext', {
    headers: DEVICE,
  });
  assert.equal(early.status, 409);
  const earlyBody = (await early.json()) as { error: string; fix: string };
  assert.match(earlyBody.error, /still pending/);
  assert.ok(earlyBody.fix, 'every vault error carries a fix');

  // approve from the shell.
  const approved = await app.request('/api/vault/unlock-requests/mf-vault-flow-1/ciphertext', {
    method: 'POST',
    headers: { ...SHELL, 'content-type': 'application/json' },
    body: JSON.stringify({ ciphertext: CIPHERTEXT, approvedBy: 'operator@example.com' }),
  });
  assert.equal(approved.status, 200);
  const approvedBody = (await approved.json()) as { request: { status: string; approvedBy: string } };
  assert.equal(approvedBody.request.status, 'approved');
  assert.equal(approvedBody.request.approvedBy, 'operator@example.com');
  assert.equal(JSON.stringify(approvedBody).includes(CIPHERTEXT), false, 'approve never echoes the blob');

  // first fetch: the blob, and only the blob.
  const first = await app.request('/api/vault/unlock-requests/mf-vault-flow-1/ciphertext', {
    headers: DEVICE,
  });
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { ciphertext: CIPHERTEXT });

  // second fetch: gone, single-use.
  const second = await app.request('/api/vault/unlock-requests/mf-vault-flow-1/ciphertext', {
    headers: DEVICE,
  });
  assert.equal(second.status, 410);
  const secondBody = (await second.json()) as { error: string; fix: string };
  assert.match(secondBody.error, /already fetched once/);
  assert.ok(secondBody.fix);

  // the row now reads completed, and the status counts agree.
  const one = await app.request('/api/vault/unlock-requests/mf-vault-flow-1', { headers: SHELL });
  assert.equal(one.status, 200);
  const oneBody = (await one.json()) as { request: { status: string } };
  assert.equal(oneBody.request.status, 'completed');
  const status = await app.request('/api/vault/status', { headers: SHELL });
  assert.deepEqual(await status.json(), { pending: 0, approved: 0, denied: 0, expired: 0, completed: 1 });
});

test('ciphertext never leaks in list/get, even after approval', async () => {
  const { app } = makeApp();
  await createAndApprove(app, 'mf-vault-leak-1');
  const list = await app.request('/api/vault/unlock-requests', { headers: SHELL });
  assert.equal(list.status, 200);
  const listText = await list.text();
  assert.equal(listText.includes(CIPHERTEXT), false, 'the list must never carry the blob');
  assert.equal(listText.includes('ciphertext'), false, 'the list must not even name the field');
  const one = await app.request('/api/vault/unlock-requests/mf-vault-leak-1', { headers: SHELL });
  assert.equal(one.status, 200);
  const oneText = await one.text();
  assert.equal(oneText.includes(CIPHERTEXT), false, 'get must never carry the blob');
  assert.equal(oneText.includes('ciphertext'), false, 'get must not even name the field');
});

test('deny: pending -> denied, fetch 410s, approve after deny 409s', async () => {
  const { app } = makeApp();
  const created = await app.request('/api/vault/unlock-requests', {
    method: 'POST',
    headers: { ...DEVICE, 'content-type': 'application/json' },
    body: JSON.stringify(createBody('mf-vault-deny-1')),
  });
  assert.equal(created.status, 201);
  const denied = await app.request('/api/vault/unlock-requests/mf-vault-deny-1/deny', {
    method: 'POST',
    headers: { ...SHELL, 'content-type': 'application/json' },
    body: JSON.stringify({ approvedBy: 'operator@example.com' }),
  });
  assert.equal(denied.status, 200);
  const deniedBody = (await denied.json()) as { request: { status: string; deniedAt: string | null; approvedBy: string | null } };
  assert.equal(deniedBody.request.status, 'denied');
  assert.ok(deniedBody.request.deniedAt, 'deny stamps denied_at');
  assert.equal(deniedBody.request.approvedBy, 'operator@example.com', 'deny records who denied, like approve does');
  const fetch = await app.request('/api/vault/unlock-requests/mf-vault-deny-1/ciphertext', { headers: DEVICE });
  assert.equal(fetch.status, 410);
  const approve = await app.request('/api/vault/unlock-requests/mf-vault-deny-1/ciphertext', {
    method: 'POST',
    headers: { ...SHELL, 'content-type': 'application/json' },
    body: JSON.stringify({ ciphertext: CIPHERTEXT, approvedBy: 'operator@example.com' }),
  });
  assert.equal(approve.status, 409);
  const denyAgain = await app.request('/api/vault/unlock-requests/mf-vault-deny-1/deny', {
    method: 'POST',
    headers: SHELL,
  });
  assert.equal(denyAgain.status, 409, 'deny is only for pending rows');
});

test('single-flight: a second pending request for the same device is a 409', async () => {
  const { app } = makeApp();
  const first = await app.request('/api/vault/unlock-requests', {
    method: 'POST',
    headers: { ...DEVICE, 'content-type': 'application/json' },
    body: JSON.stringify(createBody('mf-vault-flight-1')),
  });
  assert.equal(first.status, 201);
  const second = await app.request('/api/vault/unlock-requests', {
    method: 'POST',
    headers: { ...DEVICE, 'content-type': 'application/json' },
    body: JSON.stringify(createBody('mf-vault-flight-2')),
  });
  assert.equal(second.status, 409);
  const secondBody = (await second.json()) as { error: string; fix: string };
  assert.match(secondBody.error, /already has a pending unlock request mf-vault-flight-1/);
  assert.ok(secondBody.fix);
  // another device is unaffected.
  const other = await app.request('/api/vault/unlock-requests', {
    method: 'POST',
    headers: { ...DEVICE, 'content-type': 'application/json' },
    body: JSON.stringify(createBody('mf-vault-flight-3', 'device-b')),
  });
  assert.equal(other.status, 201);
  // and once the first is denied, the device may ask again.
  await app.request('/api/vault/unlock-requests/mf-vault-flight-1/deny', { method: 'POST', headers: SHELL });
  const retry = await app.request('/api/vault/unlock-requests', {
    method: 'POST',
    headers: { ...DEVICE, 'content-type': 'application/json' },
    body: JSON.stringify(createBody('mf-vault-flight-4')),
  });
  assert.equal(retry.status, 201);
});

test('shared key: any device may ask -- two different device identities, one key, both 201', async () => {
  const { app } = makeApp();
  // the same DEVICE_KEY opens a request for two different deviceIds:
  // device identity is self-declared in the body, never a registry --
  // there is no per-device key and no device count to run out of.
  const first = await app.request('/api/vault/unlock-requests', {
    method: 'POST',
    headers: { ...DEVICE, 'content-type': 'application/json' },
    body: JSON.stringify(createBody('mf-vault-shared-1', 'device-a')),
  });
  assert.equal(first.status, 201);
  const second = await app.request('/api/vault/unlock-requests', {
    method: 'POST',
    headers: { ...DEVICE, 'content-type': 'application/json' },
    body: JSON.stringify(createBody('mf-vault-shared-2', 'device-b')),
  });
  assert.equal(second.status, 201);
  // the shell sees both, under their own deviceIds, both charged to
  // the one shared key.
  const list = await app.request('/api/vault/unlock-requests', { headers: SHELL });
  assert.equal(list.status, 200);
  const listBody = (await list.json()) as { requests: { sid: string; deviceId: string; deviceKeyId: string }[] };
  const bySid = new Map(listBody.requests.map((r) => [r.sid, r]));
  assert.equal(bySid.get('mf-vault-shared-1')?.deviceId, 'device-a');
  assert.equal(bySid.get('mf-vault-shared-2')?.deviceId, 'device-b');
  assert.equal(bySid.get('mf-vault-shared-1')?.deviceKeyId, 'mk_test_shared');
  assert.equal(bySid.get('mf-vault-shared-2')?.deviceKeyId, 'mk_test_shared');
});

test('a reused sid is a 409 -- sids are single-use', async () => {
  const { app } = makeApp();
  const first = await app.request('/api/vault/unlock-requests', {
    method: 'POST',
    headers: { ...DEVICE, 'content-type': 'application/json' },
    body: JSON.stringify(createBody('mf-vault-dup-1')),
  });
  assert.equal(first.status, 201);
  await app.request('/api/vault/unlock-requests/mf-vault-dup-1/deny', { method: 'POST', headers: SHELL });
  const reuse = await app.request('/api/vault/unlock-requests', {
    method: 'POST',
    headers: { ...DEVICE, 'content-type': 'application/json' },
    body: JSON.stringify(createBody('mf-vault-dup-1', 'device-b')),
  });
  assert.equal(reuse.status, 409);
  assert.match(((await reuse.json()) as { error: string }).error, /already exists/);
});

test('device auth: wrong scope 403s, bad key 401s, no key 401s, the shared secret is not a device key', async () => {
  const { app } = makeApp();
  const wrongScope = await app.request('/api/vault/unlock-requests', {
    method: 'POST',
    headers: { authorization: `Bearer ${WRONG_SCOPE_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify(createBody('mf-vault-scope-1')),
  });
  assert.equal(wrongScope.status, 403);
  const wrongBody = (await wrongScope.json()) as { error: string; fix: string };
  assert.match(wrongBody.error, /vault:request/);
  assert.ok(wrongBody.fix);
  const badKey = await app.request('/api/vault/unlock-requests', {
    method: 'POST',
    headers: { authorization: `Bearer ${'monitor_live_' + 'z'.repeat(43)}`, 'content-type': 'application/json' },
    body: JSON.stringify(createBody('mf-vault-scope-2')),
  });
  assert.equal(badKey.status, 401);
  const noKey = await app.request('/api/vault/unlock-requests', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(createBody('mf-vault-scope-3')),
  });
  assert.equal(noKey.status, 401);
  // the engine shared secret must not open a device route.
  const sharedAsDevice = await app.request('/api/vault/unlock-requests', {
    method: 'POST',
    headers: { authorization: 'Bearer test-shared', 'content-type': 'application/json' },
    body: JSON.stringify(createBody('mf-vault-scope-4')),
  });
  assert.equal(sharedAsDevice.status, 401);
  // and a device key must not open a shell route (requireAuth).
  const deviceAsShell = await app.request('/api/vault/unlock-requests', { headers: DEVICE });
  assert.equal(deviceAsShell.status, 401);
  // shell routes without the shared secret 401 too.
  const noShell = await app.request('/api/vault/status');
  assert.equal(noShell.status, 401);
});

test('validation: bad code 400s, missing approvedBy 400s, unknown sid 404s', async () => {
  const { app } = makeApp();
  const badCode = await app.request('/api/vault/unlock-requests', {
    method: 'POST',
    headers: { ...DEVICE, 'content-type': 'application/json' },
    body: JSON.stringify({ ...createBody('mf-vault-val-1'), code: '12' }),
  });
  assert.equal(badCode.status, 400);
  assert.match(((await badCode.json()) as { error: string }).error, /4-digit/);
  await createAndApprove(app, 'mf-vault-val-2');
  const noApprover = await app.request('/api/vault/unlock-requests/mf-vault-val-2/ciphertext', {
    method: 'POST',
    headers: { ...SHELL, 'content-type': 'application/json' },
    body: JSON.stringify({ ciphertext: CIPHERTEXT }),
  });
  assert.equal(noApprover.status, 400);
  assert.match(((await noApprover.json()) as { error: string }).error, /approvedBy is required/);
  const unknown = await app.request('/api/vault/unlock-requests/mf-vault-nope', { headers: SHELL });
  assert.equal(unknown.status, 404);
  const unknownApprove = await app.request('/api/vault/unlock-requests/mf-vault-nope/ciphertext', {
    method: 'POST',
    headers: { ...SHELL, 'content-type': 'application/json' },
    body: JSON.stringify({ ciphertext: CIPHERTEXT, approvedBy: 'operator@example.com' }),
  });
  assert.equal(unknownApprove.status, 404);
  const unknownFetch = await app.request('/api/vault/unlock-requests/mf-vault-nope/ciphertext', { headers: DEVICE });
  assert.equal(unknownFetch.status, 404);
});

test('expiry: past the window the request is expired -- approve 409s, fetch 410s', async () => {
  const store = new MemoryVaultUnlockStore();
  const t0 = new Date('2026-12-07T15:00:00.000Z');
  const input = validateCreateVaultUnlockRequest(createBody('mf-vault-exp-1'));
  assert.equal(input.ok, true);
  if (!input.ok) throw new Error('unreachable');
  const created = await createVaultUnlockRequest(store, input.input, 'mk_test_device', t0);
  assert.equal(created.status, 201);
  // inside the window it is still pending and approvable.
  const late = new Date(t0.getTime() + 6 * 60_000);
  const fetch = await fetchVaultCiphertextOnce(store, 'mf-vault-exp-1', late);
  assert.equal(fetch.status, 410);
  assert.match(fetch.error, /expired/);
  const approve = await approveVaultUnlockRequest(store, 'mf-vault-exp-1', CIPHERTEXT, 'operator@example.com', late);
  assert.equal(approve.status, 409);
  assert.match(approve.error, /expired/);
  // the lazy expiry flipped the row itself.
  const row = await store.get('mf-vault-exp-1');
  assert.equal(row?.status, 'expired');
  const counts = await store.countByStatus();
  assert.equal(counts.expired, 1);
  assert.equal(counts.pending, 0);
});

test('expiry sweep: expirePending flips stale rows and counts them', async () => {
  const store = new MemoryVaultUnlockStore();
  const t0 = new Date('2026-12-07T15:00:00.000Z');
  const input = validateCreateVaultUnlockRequest(createBody('mf-vault-sweep-1'));
  assert.equal(input.ok, true);
  if (!input.ok) throw new Error('unreachable');
  await createVaultUnlockRequest(store, input.input, 'mk_test_device', t0);
  assert.equal(await store.expirePending(t0), 0, 'nothing stale inside the window');
  assert.equal(await store.expirePending(new Date(t0.getTime() + 6 * 60_000)), 1);
  assert.equal((await store.get('mf-vault-sweep-1'))?.status, 'expired');
});

test('vault:request is a valid scope, but admin never grants it', () => {
  assert.deepEqual(validateScopes(['vault:request']), { ok: true, scopes: ['vault:request'] });
  assert.equal(expandScopes(['admin']).includes('vault:request'), false);
  assert.equal(hasScope(['admin'], 'vault:request'), false);
  assert.equal(hasScope(['vault:request'], 'vault:request'), true);
  assert.equal(hasScope(['mail:read'], 'vault:request'), false);
});

test('createDeviceKeyVerifier rejects a malformed key before touching the database', async () => {
  const verify = createDeviceKeyVerifier(stubDb);
  const bad = await verify('not-a-key', '/api/vault/unlock-requests', 'POST');
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.equal(bad.status, 401);
});
