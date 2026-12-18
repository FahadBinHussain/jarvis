import assert from 'node:assert/strict';
import test from 'node:test';
import type { EngineConfig } from '../src/config.js';
import type { Db } from '../src/db/client.js';
import type { GraphClient } from '../src/microsoft.js';
import { buildApp } from '../src/server.js';
import type { SyncEngine } from '../src/sync.js';
import {
  MemoryVaultLoginStore,
  approveVaultLoginRequest,
  createVaultLoginRequest,
  fetchVaultLoginCiphertextOnce,
  validateCreateVaultLoginRequest,
} from '../src/vault-login.js';
import { createDeviceKeyVerifier, type DeviceKeyVerifier } from '../src/vault-approvals.js';

/**
 * vault login approvals, relay model: the full HTTP flow against
 * the real routes with an in-memory store and a fake device-key
 * verifier -- no network, no database, no boot (no test may write
 * to the production mirror). the drizzle store's conditional
 * UPDATEs carry the same semantics as the memory store's checks;
 * the live apply + a real-key smoke test happen against the
 * deployed engine, never here.
 *
 * ciphertext is a fake opaque blob throughout: the engine never
 * sees a master password or a TOTP code, and the tests pin that it
 * never leaks one -- list/get responses must not contain the blob
 * anywhere. the approval payload the shell encrypts is
 * {"pw", "totp"} JSON; the engine treats it as one opaque blob.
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
  const store = new MemoryVaultLoginStore();
  const app = buildApp({
    cfg: baseCfg,
    db: stubDb,
    sync,
    graph,
    vaultLoginStore: store,
    verifyDeviceKey: fakeVerifier(),
  });
  return { app, store };
}

function createBody(sid: string, deviceId = 'device-a', email = 'operator@example.com') {
  return {
    sid,
    code: '4821',
    publicKey: '-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n-----END PUBLIC KEY-----',
    email,
    host: 'device-a',
    agent: 'test-agent',
    model: 'test-model',
    ctx: 'test login',
    ttlMinutes: 5,
    deviceId,
  };
}

const CIPHERTEXT = 'vault-test-login-ciphertext-blob-only-the-device-can-decrypt';

async function createAndApprove(app: ReturnType<typeof makeApp>['app'], sid: string, email = 'operator@example.com') {
  const created = await app.request('/api/vault/login-requests', {
    method: 'POST',
    headers: { ...DEVICE, 'content-type': 'application/json' },
    body: JSON.stringify(createBody(sid, 'device-a', email)),
  });
  assert.equal(created.status, 201);
  const approved = await app.request(`/api/vault/login-requests/${sid}/ciphertext`, {
    method: 'POST',
    headers: { ...SHELL, 'content-type': 'application/json' },
    body: JSON.stringify({ ciphertext: CIPHERTEXT, approvedBy: 'operator@example.com' }),
  });
  assert.equal(approved.status, 200);
  return approved;
}

test('create -> approve -> one-time fetch -> 410 on the second fetch', async () => {
  const { app } = makeApp();
  const created = await app.request('/api/vault/login-requests', {
    method: 'POST',
    headers: { ...DEVICE, 'content-type': 'application/json' },
    body: JSON.stringify(createBody('mf-vault-login-flow-1')),
  });
  assert.equal(created.status, 201);
  const createdBody = (await created.json()) as { request: { sid: string; status: string; deviceKeyId: string; email: string } };
  assert.equal(createdBody.request.sid, 'mf-vault-login-flow-1');
  assert.equal(createdBody.request.status, 'pending');
  assert.equal(createdBody.request.deviceKeyId, 'mk_test_shared');
  assert.equal(createdBody.request.email, 'operator@example.com');
  assert.equal(JSON.stringify(createdBody).includes(CIPHERTEXT), false, 'no ciphertext at create time');

  // pending: nothing to fetch yet.
  const early = await app.request('/api/vault/login-requests/mf-vault-login-flow-1/ciphertext', {
    headers: DEVICE,
  });
  assert.equal(early.status, 409);
  const earlyBody = (await early.json()) as { error: string; fix: string };
  assert.match(earlyBody.error, /still pending/);
  assert.ok(earlyBody.fix, 'every vault error carries a fix');

  // approve from the shell.
  const approved = await app.request('/api/vault/login-requests/mf-vault-login-flow-1/ciphertext', {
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
  const first = await app.request('/api/vault/login-requests/mf-vault-login-flow-1/ciphertext', {
    headers: DEVICE,
  });
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { ciphertext: CIPHERTEXT });

  // second fetch: gone, single-use.
  const second = await app.request('/api/vault/login-requests/mf-vault-login-flow-1/ciphertext', {
    headers: DEVICE,
  });
  assert.equal(second.status, 410);
  const secondBody = (await second.json()) as { error: string; fix: string };
  assert.match(secondBody.error, /already fetched once/);
  assert.ok(secondBody.fix);

  // the row now reads completed, and the status counts agree.
  const one = await app.request('/api/vault/login-requests/mf-vault-login-flow-1', { headers: SHELL });
  assert.equal(one.status, 200);
  const oneBody = (await one.json()) as { request: { status: string } };
  assert.equal(oneBody.request.status, 'completed');
  const status = await app.request('/api/vault/login-status', { headers: SHELL });
  assert.deepEqual(await status.json(), { pending: 0, approved: 0, denied: 0, expired: 0, completed: 1 });
});

test('ciphertext never leaks in list/get, even after approval', async () => {
  const { app } = makeApp();
  await createAndApprove(app, 'mf-vault-login-leak-1');
  const list = await app.request('/api/vault/login-requests', { headers: SHELL });
  assert.equal(list.status, 200);
  const listText = await list.text();
  assert.equal(listText.includes(CIPHERTEXT), false, 'the list must never carry the blob');
  assert.equal(listText.includes('ciphertext'), false, 'the list must not even name the field');
  const one = await app.request('/api/vault/login-requests/mf-vault-login-leak-1', { headers: SHELL });
  assert.equal(one.status, 200);
  const oneText = await one.text();
  assert.equal(oneText.includes(CIPHERTEXT), false, 'get must never carry the blob');
  assert.equal(oneText.includes('ciphertext'), false, 'get must not even name the field');
});

test('deny: pending -> denied, fetch 410s, approve after deny 409s', async () => {
  const { app } = makeApp();
  const created = await app.request('/api/vault/login-requests', {
    method: 'POST',
    headers: { ...DEVICE, 'content-type': 'application/json' },
    body: JSON.stringify(createBody('mf-vault-login-deny-1')),
  });
  assert.equal(created.status, 201);
  const denied = await app.request('/api/vault/login-requests/mf-vault-login-deny-1/deny', {
    method: 'POST',
    headers: { ...SHELL, 'content-type': 'application/json' },
    body: JSON.stringify({ approvedBy: 'operator@example.com' }),
  });
  assert.equal(denied.status, 200);
  const deniedBody = (await denied.json()) as { request: { status: string; deniedAt: string | null; approvedBy: string | null } };
  assert.equal(deniedBody.request.status, 'denied');
  assert.ok(deniedBody.request.deniedAt, 'deny stamps denied_at');
  assert.equal(deniedBody.request.approvedBy, 'operator@example.com', 'deny records who denied, like approve does');
  const fetch = await app.request('/api/vault/login-requests/mf-vault-login-deny-1/ciphertext', { headers: DEVICE });
  assert.equal(fetch.status, 410);
  const approve = await app.request('/api/vault/login-requests/mf-vault-login-deny-1/ciphertext', {
    method: 'POST',
    headers: { ...SHELL, 'content-type': 'application/json' },
    body: JSON.stringify({ ciphertext: CIPHERTEXT, approvedBy: 'operator@example.com' }),
  });
  assert.equal(approve.status, 409);
  const denyAgain = await app.request('/api/vault/login-requests/mf-vault-login-deny-1/deny', {
    method: 'POST',
    headers: SHELL,
  });
  assert.equal(denyAgain.status, 409, 'deny is only for pending rows');
});

test('single-flight: a second pending request for the same device is a 409', async () => {
  const { app } = makeApp();
  const first = await app.request('/api/vault/login-requests', {
    method: 'POST',
    headers: { ...DEVICE, 'content-type': 'application/json' },
    body: JSON.stringify(createBody('mf-vault-login-flight-1')),
  });
  assert.equal(first.status, 201);
  const second = await app.request('/api/vault/login-requests', {
    method: 'POST',
    headers: { ...DEVICE, 'content-type': 'application/json' },
    body: JSON.stringify(createBody('mf-vault-login-flight-2')),
  });
  assert.equal(second.status, 409);
  const secondBody = (await second.json()) as { error: string; fix: string };
  assert.match(secondBody.error, /already has a pending login request mf-vault-login-flight-1/);
  assert.ok(secondBody.fix);
  // another device is unaffected.
  const other = await app.request('/api/vault/login-requests', {
    method: 'POST',
    headers: { ...DEVICE, 'content-type': 'application/json' },
    body: JSON.stringify(createBody('mf-vault-login-flight-3', 'device-b')),
  });
  assert.equal(other.status, 201);
  // and once the first is denied, the device may ask again.
  await app.request('/api/vault/login-requests/mf-vault-login-flight-1/deny', { method: 'POST', headers: SHELL });
  const retry = await app.request('/api/vault/login-requests', {
    method: 'POST',
    headers: { ...DEVICE, 'content-type': 'application/json' },
    body: JSON.stringify(createBody('mf-vault-login-flight-4')),
  });
  assert.equal(retry.status, 201);
});

test('a reused sid is a 409 -- sids are single-use', async () => {
  const { app } = makeApp();
  const first = await app.request('/api/vault/login-requests', {
    method: 'POST',
    headers: { ...DEVICE, 'content-type': 'application/json' },
    body: JSON.stringify(createBody('mf-vault-login-dup-1')),
  });
  assert.equal(first.status, 201);
  await app.request('/api/vault/login-requests/mf-vault-login-dup-1/deny', { method: 'POST', headers: SHELL });
  const reuse = await app.request('/api/vault/login-requests', {
    method: 'POST',
    headers: { ...DEVICE, 'content-type': 'application/json' },
    body: JSON.stringify(createBody('mf-vault-login-dup-1', 'device-b')),
  });
  assert.equal(reuse.status, 409);
  assert.match(((await reuse.json()) as { error: string }).error, /already exists/);
});

test('device auth: wrong scope 403s, bad key 401s, no key 401s, the shared secret is not a device key', async () => {
  const { app } = makeApp();
  const wrongScope = await app.request('/api/vault/login-requests', {
    method: 'POST',
    headers: { authorization: `Bearer ${WRONG_SCOPE_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify(createBody('mf-vault-login-scope-1')),
  });
  assert.equal(wrongScope.status, 403);
  const wrongBody = (await wrongScope.json()) as { error: string; fix: string };
  assert.match(wrongBody.error, /vault:request/);
  assert.ok(wrongBody.fix);
  const badKey = await app.request('/api/vault/login-requests', {
    method: 'POST',
    headers: { authorization: `Bearer ${'monitor_live_' + 'z'.repeat(43)}`, 'content-type': 'application/json' },
    body: JSON.stringify(createBody('mf-vault-login-scope-2')),
  });
  assert.equal(badKey.status, 401);
  const noKey = await app.request('/api/vault/login-requests', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(createBody('mf-vault-login-scope-3')),
  });
  assert.equal(noKey.status, 401);
  // the engine shared secret must not open a device route.
  const sharedAsDevice = await app.request('/api/vault/login-requests', {
    method: 'POST',
    headers: { authorization: 'Bearer test-shared', 'content-type': 'application/json' },
    body: JSON.stringify(createBody('mf-vault-login-scope-4')),
  });
  assert.equal(sharedAsDevice.status, 401);
  // and a device key must not open a shell route (requireAuth).
  const deviceAsShell = await app.request('/api/vault/login-requests', { headers: DEVICE });
  assert.equal(deviceAsShell.status, 401);
  // shell routes without the shared secret 401 too.
  const noShell = await app.request('/api/vault/login-status');
  assert.equal(noShell.status, 401);
});

test('validation: bad email 400s, missing email 400s, bad code 400s, missing approvedBy 400s, unknown sid 404s', async () => {
  const { app } = makeApp();
  const badEmail = await app.request('/api/vault/login-requests', {
    method: 'POST',
    headers: { ...DEVICE, 'content-type': 'application/json' },
    body: JSON.stringify({ ...createBody('mf-vault-login-val-1'), email: 'not-an-email' }),
  });
  assert.equal(badEmail.status, 400);
  assert.match(((await badEmail.json()) as { error: string }).error, /not an email address/);
  const noEmail = await app.request('/api/vault/login-requests', {
    method: 'POST',
    headers: { ...DEVICE, 'content-type': 'application/json' },
    body: JSON.stringify({ ...createBody('mf-vault-login-val-2'), email: undefined }),
  });
  assert.equal(noEmail.status, 400);
  assert.match(((await noEmail.json()) as { error: string }).error, /email is required/);
  const badCode = await app.request('/api/vault/login-requests', {
    method: 'POST',
    headers: { ...DEVICE, 'content-type': 'application/json' },
    body: JSON.stringify({ ...createBody('mf-vault-login-val-3'), code: '12' }),
  });
  assert.equal(badCode.status, 400);
  assert.match(((await badCode.json()) as { error: string }).error, /4-digit/);
  await createAndApprove(app, 'mf-vault-login-val-4');
  const noApprover = await app.request('/api/vault/login-requests/mf-vault-login-val-4/ciphertext', {
    method: 'POST',
    headers: { ...SHELL, 'content-type': 'application/json' },
    body: JSON.stringify({ ciphertext: CIPHERTEXT }),
  });
  assert.equal(noApprover.status, 400);
  assert.match(((await noApprover.json()) as { error: string }).error, /approvedBy is required/);
  const unknown = await app.request('/api/vault/login-requests/mf-vault-login-nope', { headers: SHELL });
  assert.equal(unknown.status, 404);
  const unknownApprove = await app.request('/api/vault/login-requests/mf-vault-login-nope/ciphertext', {
    method: 'POST',
    headers: { ...SHELL, 'content-type': 'application/json' },
    body: JSON.stringify({ ciphertext: CIPHERTEXT, approvedBy: 'operator@example.com' }),
  });
  assert.equal(unknownApprove.status, 404);
  const unknownFetch = await app.request('/api/vault/login-requests/mf-vault-login-nope/ciphertext', { headers: DEVICE });
  assert.equal(unknownFetch.status, 404);
});

test('expiry: past the window the request is expired -- approve 409s, fetch 410s', async () => {
  const store = new MemoryVaultLoginStore();
  const t0 = new Date('2026-12-11T15:00:00.000Z');
  const input = validateCreateVaultLoginRequest(createBody('mf-vault-login-exp-1'));
  assert.equal(input.ok, true);
  if (!input.ok) throw new Error('unreachable');
  const created = await createVaultLoginRequest(store, input.input, 'mk_test_device', t0);
  assert.equal(created.status, 201);
  // inside the window it is still pending and approvable.
  const late = new Date(t0.getTime() + 6 * 60_000);
  const fetch = await fetchVaultLoginCiphertextOnce(store, 'mf-vault-login-exp-1', late);
  assert.equal(fetch.status, 410);
  assert.match(fetch.error, /expired/);
  const approve = await approveVaultLoginRequest(store, 'mf-vault-login-exp-1', CIPHERTEXT, 'operator@example.com', late);
  assert.equal(approve.status, 409);
  assert.match(approve.error, /expired/);
  // the lazy expiry flipped the row itself.
  const row = await store.get('mf-vault-login-exp-1');
  assert.equal(row?.status, 'expired');
  const counts = await store.countByStatus();
  assert.equal(counts.expired, 1);
  assert.equal(counts.pending, 0);
});

test('expiry sweep: expirePending flips stale rows and counts them', async () => {
  const store = new MemoryVaultLoginStore();
  const t0 = new Date('2026-12-11T15:00:00.000Z');
  const input = validateCreateVaultLoginRequest(createBody('mf-vault-login-sweep-1'));
  assert.equal(input.ok, true);
  if (!input.ok) throw new Error('unreachable');
  await createVaultLoginRequest(store, input.input, 'mk_test_device', t0);
  assert.equal(await store.expirePending(t0), 0, 'nothing stale inside the window');
  assert.equal(await store.expirePending(new Date(t0.getTime() + 6 * 60_000)), 1);
  assert.equal((await store.get('mf-vault-login-sweep-1'))?.status, 'expired');
});

// ---- the email pin ----------------------------------------------------------

test('email pin: the first completed login pins the device -- a later request for a different email is a 409', async () => {
  const { app, store } = makeApp();
  await createAndApprove(app, 'mf-vault-login-pin-1', 'first@example.com');
  // the fetch completes the login and pins the email.
  const fetched = await app.request('/api/vault/login-requests/mf-vault-login-pin-1/ciphertext', { headers: DEVICE });
  assert.equal(fetched.status, 200);
  assert.equal(await store.getPinnedEmail('device-a'), 'first@example.com');

  // same email again: allowed.
  const same = await app.request('/api/vault/login-requests', {
    method: 'POST',
    headers: { ...DEVICE, 'content-type': 'application/json' },
    body: JSON.stringify(createBody('mf-vault-login-pin-2', 'device-a', 'first@example.com')),
  });
  assert.equal(same.status, 201);
  await app.request('/api/vault/login-requests/mf-vault-login-pin-2/deny', { method: 'POST', headers: SHELL });

  // a different email: refused at create, naming the pinned one.
  const other = await app.request('/api/vault/login-requests', {
    method: 'POST',
    headers: { ...DEVICE, 'content-type': 'application/json' },
    body: JSON.stringify(createBody('mf-vault-login-pin-3', 'device-a', 'second@example.com')),
  });
  assert.equal(other.status, 409);
  const otherBody = (await other.json()) as { error: string; fix: string };
  assert.match(otherBody.error, /pinned to first@example\.com/);
  assert.match(otherBody.fix, /vault_login_device_emails/);

  // another device is not pinned by this one.
  const otherDevice = await app.request('/api/vault/login-requests', {
    method: 'POST',
    headers: { ...DEVICE, 'content-type': 'application/json' },
    body: JSON.stringify(createBody('mf-vault-login-pin-4', 'device-b', 'second@example.com')),
  });
  assert.equal(otherDevice.status, 201);
});

test('email pin: case-insensitive -- the same mailbox in other casing still logs in', async () => {
  const store = new MemoryVaultLoginStore();
  const t0 = new Date('2026-12-11T15:00:00.000Z');
  const input = validateCreateVaultLoginRequest(createBody('mf-vault-login-pin-ci-1', 'device-a', 'First@Example.com'));
  assert.equal(input.ok, true);
  if (!input.ok) throw new Error('unreachable');
  const created = await createVaultLoginRequest(store, input.input, 'mk_test_device', t0);
  assert.equal(created.status, 201);
  await approveVaultLoginRequest(store, 'mf-vault-login-pin-ci-1', CIPHERTEXT, 'operator@example.com', t0);
  const fetched = await fetchVaultLoginCiphertextOnce(store, 'mf-vault-login-pin-ci-1', t0);
  assert.equal(fetched.status, 200);
  assert.equal(await store.getPinnedEmail('device-a'), 'First@Example.com');
  // the same mailbox, all lowercase: allowed.
  const input2 = validateCreateVaultLoginRequest(createBody('mf-vault-login-pin-ci-2', 'device-a', 'first@example.com'));
  assert.equal(input2.ok, true);
  if (!input2.ok) throw new Error('unreachable');
  const second = await createVaultLoginRequest(store, input2.input, 'mk_test_device', t0);
  assert.equal(second.status, 201);
});

test('email pin: a denied or expired request pins nothing', async () => {
  const { app, store } = makeApp();
  // denied first request for email A...
  const first = await app.request('/api/vault/login-requests', {
    method: 'POST',
    headers: { ...DEVICE, 'content-type': 'application/json' },
    body: JSON.stringify(createBody('mf-vault-login-pin-nopin-1', 'device-a', 'first@example.com')),
  });
  assert.equal(first.status, 201);
  await app.request('/api/vault/login-requests/mf-vault-login-pin-nopin-1/deny', { method: 'POST', headers: SHELL });
  assert.equal(await store.getPinnedEmail('device-a'), null, 'a denied request must not pin');
  // ...so a request for email B is still allowed.
  const second = await app.request('/api/vault/login-requests', {
    method: 'POST',
    headers: { ...DEVICE, 'content-type': 'application/json' },
    body: JSON.stringify(createBody('mf-vault-login-pin-nopin-2', 'device-a', 'second@example.com')),
  });
  assert.equal(second.status, 201);
  // and an expired one pins nothing either: let it lapse, then ask as C.
  // the creates above went through HTTP on the real clock, so the lapse
  // must be measured from real now -- a hardcoded date here rots into a
  // 409 (the "expired" request is still pending) once real time passes it.
  const late = new Date(Date.now() + 6 * 60_000);
  await store.expirePending(late);
  assert.equal(await store.getPinnedEmail('device-a'), null, 'an expired request must not pin');
  const third = await app.request('/api/vault/login-requests', {
    method: 'POST',
    headers: { ...DEVICE, 'content-type': 'application/json' },
    body: JSON.stringify(createBody('mf-vault-login-pin-nopin-3', 'device-a', 'third@example.com')),
  });
  assert.equal(third.status, 201);
});

test('createDeviceKeyVerifier rejects a malformed key before touching the database', async () => {
  const verify = createDeviceKeyVerifier(stubDb);
  const bad = await verify('not-a-key', '/api/vault/login-requests', 'POST');
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.equal(bad.status, 401);
});
