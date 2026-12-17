// runner: unit
/**
 * the device vault LOGIN routes through the api, against a stub engine
 * (no server boot, no database -- the mount is called directly with
 * mock requests, like auth.test.ts does for the passthrough). mirrors
 * vault-device-proxy.test.ts, for the login queue.
 *
 * what is pinned here:
 *  - the gate: POST /api/vault/login-requests + GET
 *    /api/vault/login-requests/:sid/ciphertext pass requireAuth
 *    with a device key and NO shell session/cookie, while the
 *    shell's list (GET /api/vault/login-requests) and approve
 *    (POST /:sid/ciphertext) with the same device key still 401.
 *  - the proxy: the device's Authorization header reaches the stub
 *    engine VERBATIM (the shared secret is never substituted for a
 *    device call); the shell's approve still uses the shared secret.
 *  - the flow: create (device key, with email) -> approve (shell
 *    path) -> one-time fetch through the api returns the ciphertext
 *    -> second fetch 410s; wrong key 401s, no key 401s, fetch while
 *    pending 409s; every non-2xx engine answer keeps the engine's
 *    status + {error, fix} (no 409-turned-502).
 *  - the email pin: the stub pins the device's email on the first
 *    completed login; a create for a different email 409s naming
 *    the pinned one.
 *  - the shell guards survive: GET on the deny route still 405s, and
 *    the relay strips any ciphertext field out of the shell's list.
 *
 * the stub engine is deliberately strict about which credential
 * each route accepts, so a mix-up (device key on approve, shared
 * secret on a device route) fails loudly here instead of in prod.
 * secrets in this file are TEST-ONLY values, never the vault's.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { isDeviceVaultRoute, requireAuth } from '../src/auth.js';
import { mountVaultApprovalRoutes } from '../src/vault-approvals.js';

process.env['MONITOR_SESSION_SECRET'] = 'test-session-secret-that-is-long-enough';
process.env['MONITOR_API_TOKEN'] = 'test-api-token-that-is-long-enough';
process.env['ENGINE_SHARED_SECRET'] = 'test-shared';

const DEVICE_KEY = 'monitor_live_' + 'd'.repeat(43);
const DEVICE = { authorization: `Bearer ${DEVICE_KEY}` };
const CIPHERTEXT = 'vault-test-login-ciphertext-blob-only-the-device-can-decrypt';

// ---- mock http (same shape as auth.test.ts) ------------------------------

function mockReq(opts: { method?: string; url?: string; headers?: Record<string, string>; body?: string }): IncomingMessage {
  const stream = new Readable({ read() {} });
  if (opts.body !== undefined) stream.push(Buffer.from(opts.body, 'utf8'));
  stream.push(null);
  const req = stream as unknown as IncomingMessage;
  req.method = opts.method ?? 'GET';
  req.url = opts.url ?? '/';
  req.headers = opts.headers ?? {};
  (req as unknown as { socket: { remoteAddress: string } }).socket = { remoteAddress: '127.0.0.1' };
  return req;
}

interface MockRes {
  res: ServerResponse;
  status: () => number;
  body: () => string;
}

function mockRes(): MockRes {
  let status = 200;
  let body = '';
  const headers: Record<string, string | string[]> = {};
  const res = {
    statusCode: 200,
    setHeader(name: string, value: string | string[]) {
      headers[name.toLowerCase()] = value;
    },
    getHeader(name: string) {
      return headers[name.toLowerCase()];
    },
    writeHead(s: number, h?: Record<string, string>) {
      status = s;
      if (h) for (const [k, v] of Object.entries(h)) headers[k.toLowerCase()] = v;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) body += chunk.toString('utf8');
    },
  } as unknown as ServerResponse;
  return { res, status: () => status, body: () => body };
}

// server.ts's two gates, mirrored here: the mount takes them as opts,
// and server.ts itself cannot be imported in a unit test (it boots
// the whole api on import). the shapes are the contract.
function requirePost(req: IncomingMessage, res: ServerResponse, route: string, what: string): boolean {
  if ((req.method ?? 'GET') === 'POST') return false;
  const body = JSON.stringify({ ok: false, error: `${what} is POST only`, fix: `send POST ${route} (the panel button does this)` });
  res.writeHead(405, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(Buffer.byteLength(body)) });
  res.end(body);
  return true;
}

function rejectForeignOrigin(): boolean {
  return false;
}

// ---- the gate --------------------------------------------------------------

test('gate: the two login device routes pass requireAuth on a device key alone; the shell routes do not', async () => {
  const deviceAuth = { authorization: `Bearer ${DEVICE_KEY}`, host: '127.0.0.1:8200' };
  assert.equal(isDeviceVaultRoute('POST', '/api/vault/login-requests'), true);
  assert.equal(isDeviceVaultRoute('GET', '/api/vault/login-requests/mf-vault-login-x/ciphertext'), true);
  assert.equal(isDeviceVaultRoute('GET', '/api/vault/login-requests'), false, 'the shell list stays gated');
  assert.equal(isDeviceVaultRoute('GET', '/api/vault/login-requests/mf-vault-login-x'), false, 'the shell single-get stays gated');
  assert.equal(isDeviceVaultRoute('POST', '/api/vault/login-requests/mf-vault-login-x/ciphertext'), false, 'the shell approve stays gated');
  assert.equal(isDeviceVaultRoute('POST', '/api/vault/login-requests/mf-vault-login-x/deny'), false, 'the shell deny stays gated');
  // and the unlock gate is untouched by the login additions.
  assert.equal(isDeviceVaultRoute('POST', '/api/vault/unlock-requests'), true);
  assert.equal(isDeviceVaultRoute('GET', '/api/vault/unlock-requests'), false);

  for (const [method, url] of [
    ['POST', '/api/vault/login-requests'],
    ['GET', '/api/vault/login-requests/mf-vault-login-x/ciphertext'],
  ] as const) {
    const res = mockRes();
    assert.equal(await requireAuth(mockReq({ method, url, headers: deviceAuth }), res.res), true, `${method} ${url} must pass the gate on a device key`);
  }
  for (const [method, url] of [
    ['GET', '/api/vault/login-requests'],
    ['GET', '/api/vault/login-requests/mf-vault-login-x'],
    ['POST', '/api/vault/login-requests/mf-vault-login-x/ciphertext'],
    ['POST', '/api/vault/login-requests/mf-vault-login-x/deny'],
  ] as const) {
    const res = mockRes();
    assert.equal(await requireAuth(mockReq({ method, url, headers: deviceAuth }), res.res), false, `${method} ${url} must NOT pass the gate on a device key`);
    assert.equal(res.status(), 401);
  }
});

// ---- the proxied device flow -----------------------------------------------

test('login device flow through the api: create -> approve (shell) -> fetch once -> 410, with 401s, a 409 and the email pin', async () => {
  // the stub engine: one pending row per device, approve stores the
  // blob, fetch is one-time and pins the device's email. it records
  // which credential each route actually received, so the test can
  // prove the device key was forwarded verbatim and the shared
  // secret was never substituted.
  type Row = { sid: string; deviceId: string; email: string; status: 'pending' | 'approved' | 'completed'; ciphertext: string | null; approvedBy: string | null };
  const rows = new Map<string, Row>();
  const pins = new Map<string, string>();
  const seen: Record<string, string> = {};
  const stub = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const auth = (req.headers.authorization ?? '') as string;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const sendJson = (status: number, payload: unknown) => {
        const body = JSON.stringify(payload);
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
        res.end(body);
      };
      const needDevice = () => {
        if (auth !== `Bearer ${DEVICE_KEY}`) {
          sendJson(401, { error: 'unauthorized', fix: 'send Authorization: Bearer <monitor_live_... device key with the vault:request scope>.' });
          return false;
        }
        return true;
      };
      const needShared = () => {
        if (auth !== 'Bearer test-shared') {
          sendJson(401, { error: 'the engine refused the shell (401) -- ENGINE_SHARED_SECRET does not match.' });
          return false;
        }
        return true;
      };
      const bodyText = Buffer.concat(chunks).toString('utf8');
      const body = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {};

      if (req.method === 'POST' && url.pathname === '/api/vault/login-requests') {
        seen['create'] = auth;
        if (!needDevice()) return;
        const sid = body['sid'];
        const deviceId = body['deviceId'];
        const email = body['email'];
        if (typeof sid !== 'string' || typeof deviceId !== 'string' || typeof email !== 'string') {
          sendJson(400, { error: 'sid, deviceId and email are required', fix: 'send all three.' });
          return;
        }
        const pinned = pins.get(deviceId);
        if (pinned && pinned.toLowerCase() !== email.toLowerCase()) {
          sendJson(409, { error: `device ${deviceId} is pinned to ${pinned} -- it can only log in as that email`, fix: `log in as ${pinned} instead.` });
          return;
        }
        if (rows.has(sid)) {
          sendJson(409, { error: `a request with sid ${sid} already exists`, fix: 'sids are single-use.' });
          return;
        }
        for (const r of rows.values()) {
          if (r.deviceId === deviceId && r.status === 'pending') {
            sendJson(409, { error: `device ${deviceId} already has a pending login request ${r.sid}`, fix: 'wait for it to be approved, denied or expire.' });
            return;
          }
        }
        rows.set(sid, { sid, deviceId, email, status: 'pending', ciphertext: null, approvedBy: null });
        sendJson(201, { ok: true, request: { sid, deviceId, email, status: 'pending', code: body['code'] ?? null } });
        return;
      }

      const fetchMatch = url.pathname.match(/^\/api\/vault\/login-requests\/([^/]+)\/ciphertext$/);
      if (fetchMatch) {
        const sid = fetchMatch[1] as string;
        if (req.method === 'GET') {
          seen['fetch'] = auth;
          if (!needDevice()) return;
          const row = rows.get(sid);
          if (!row) {
            sendJson(404, { error: `unknown login request "${sid}"`, fix: 'the device should post a new request.' });
            return;
          }
          if (row.status === 'pending') {
            sendJson(409, { error: `request ${sid} is still pending -- no ciphertext yet`, fix: 'wait for the operator to approve it.' });
            return;
          }
          if (row.status === 'completed' || row.ciphertext === null) {
            sendJson(410, { error: `ciphertext for ${sid} was already fetched once -- it is single-use`, fix: 'post a new login request.' });
            return;
          }
          row.status = 'completed';
          pins.set(row.deviceId, row.email);
          sendJson(200, { ciphertext: row.ciphertext });
          return;
        }
        // POST = the shell approve (shared secret, never the device key).
        seen['approve'] = auth;
        if (!needShared()) return;
        const row = rows.get(sid);
        if (!row) {
          sendJson(404, { error: `unknown login request "${sid}"`, fix: 'the device should post a new request.' });
          return;
        }
        if (row.status !== 'pending') {
          sendJson(409, { error: `request ${sid} is ${row.status}, not pending`, fix: 'only a pending request can be approved.' });
          return;
        }
        row.status = 'approved';
        row.ciphertext = String(body['ciphertext'] ?? '');
        row.approvedBy = typeof body['approvedBy'] === 'string' ? body['approvedBy'] : null;
        sendJson(200, { ok: true, request: { sid, status: 'approved', approvedBy: row.approvedBy } });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/vault/login-requests') {
        seen['list'] = auth;
        if (!needShared()) return;
        // the list deliberately carries a ciphertext field, so the
        // test proves the relay strips it before the shell sees it.
        sendJson(200, { ok: true, requests: [...rows.values()].map((r) => ({ sid: r.sid, status: r.status, email: r.email, ciphertext: 'must-be-stripped' })) });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/vault/login-status') {
        seen['login-status'] = auth;
        if (!needShared()) return;
        const counts = { pending: 0, approved: 0, denied: 0, expired: 0, completed: 0 };
        for (const r of rows.values()) counts[r.status]++;
        sendJson(200, counts);
        return;
      }

      sendJson(404, { error: 'no such route', fix: 'the stub engine only implements the vault login routes.' });
    });
  });
  await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
  const port = (stub.address() as { port: number }).port;
  process.env['ENGINE_BASE_URL'] = `http://127.0.0.1:${port}`;
  const mountOpts = { sessionEmail: 'operator@example.com', requirePost, rejectForeignOrigin };
  const createBody = (sid: string, deviceId = 'laptop-main', email = 'first@example.com') =>
    JSON.stringify({ sid, code: '4821', publicKey: 'test-public-key', email, host: deviceId, agent: 'test', model: 'test', ctx: 'test', ttlMinutes: 5, deviceId });

  try {
    // create with the device key: 201, and the stub saw the device key verbatim.
    const createdRes = mockRes();
    assert.equal(
      await mountVaultApprovalRoutes(
        mockReq({ method: 'POST', url: '/api/vault/login-requests', headers: { ...DEVICE, 'content-type': 'application/json' }, body: createBody('mf-vault-login-proxy-1') }),
        createdRes.res,
        mountOpts,
      ),
      true,
    );
    assert.equal(createdRes.status(), 201);
    assert.match(createdRes.body(), /mf-vault-login-proxy-1/);
    assert.match(createdRes.body(), /first@example\.com/);
    assert.equal(seen['create'], `Bearer ${DEVICE_KEY}`, 'the engine must receive the device key verbatim, not the shared secret');

    // wrong key / no key: the engine's 401 is forwarded, not a 502.
    for (const headers of [
      { authorization: `Bearer ${'monitor_live_' + 'z'.repeat(43)}`, 'content-type': 'application/json' },
      { 'content-type': 'application/json' },
    ]) {
      const badRes = mockRes();
      await mountVaultApprovalRoutes(
        mockReq({ method: 'POST', url: '/api/vault/login-requests', headers, body: createBody('mf-vault-login-proxy-bad') }),
        badRes.res,
        mountOpts,
      );
      assert.equal(badRes.status(), 401, `create with ${headers.authorization ? 'a wrong key' : 'no key'} must 401`);
      assert.match(badRes.body(), /vault:request/);
    }

    // second create while one is pending: the engine's 409 is forwarded, not a 502.
    const dupRes = mockRes();
    await mountVaultApprovalRoutes(
      mockReq({ method: 'POST', url: '/api/vault/login-requests', headers: { ...DEVICE, 'content-type': 'application/json' }, body: createBody('mf-vault-login-proxy-2') }),
      dupRes.res,
      mountOpts,
    );
    assert.equal(dupRes.status(), 409);
    assert.match(dupRes.body(), /already has a pending login request/);

    // fetch while still pending: 409.
    const pendingFetchRes = mockRes();
    await mountVaultApprovalRoutes(
      mockReq({ method: 'GET', url: '/api/vault/login-requests/mf-vault-login-proxy-1/ciphertext', headers: DEVICE }),
      pendingFetchRes.res,
      mountOpts,
    );
    assert.equal(pendingFetchRes.status(), 409);
    assert.match(pendingFetchRes.body(), /still pending/);

    // approve via the shell path: 200, and the stub saw the SHARED secret there.
    const approveRes = mockRes();
    assert.equal(
      await mountVaultApprovalRoutes(
        mockReq({
          method: 'POST',
          url: '/api/vault/login-requests/mf-vault-login-proxy-1/ciphertext',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ciphertext: CIPHERTEXT }),
        }),
        approveRes.res,
        mountOpts,
      ),
      true,
    );
    assert.equal(approveRes.status(), 200);
    assert.match(approveRes.body(), /approved/);
    assert.match(approveRes.body(), /operator@example.com/);
    assert.equal(seen['approve'], 'Bearer test-shared', 'the shell approve still uses the shared secret');

    // one-time fetch through the api: 200 with the ciphertext, device key forwarded.
    const fetchRes = mockRes();
    assert.equal(
      await mountVaultApprovalRoutes(
        mockReq({ method: 'GET', url: '/api/vault/login-requests/mf-vault-login-proxy-1/ciphertext', headers: DEVICE }),
        fetchRes.res,
        mountOpts,
      ),
      true,
    );
    assert.equal(fetchRes.status(), 200);
    assert.equal((JSON.parse(fetchRes.body()) as { ciphertext: string }).ciphertext, CIPHERTEXT);
    assert.equal(seen['fetch'], `Bearer ${DEVICE_KEY}`, 'the fetch must forward the device key, not the shared secret');

    // second fetch: the engine's 410 is forwarded.
    const fetchAgainRes = mockRes();
    await mountVaultApprovalRoutes(
      mockReq({ method: 'GET', url: '/api/vault/login-requests/mf-vault-login-proxy-1/ciphertext', headers: DEVICE }),
      fetchAgainRes.res,
      mountOpts,
    );
    assert.equal(fetchAgainRes.status(), 410);
    assert.match(fetchAgainRes.body(), /already fetched once/);

    // the fetch pinned the device: a create for a different email 409s naming the pin.
    const pinnedRes = mockRes();
    await mountVaultApprovalRoutes(
      mockReq({ method: 'POST', url: '/api/vault/login-requests', headers: { ...DEVICE, 'content-type': 'application/json' }, body: createBody('mf-vault-login-proxy-3', 'laptop-main', 'second@example.com') }),
      pinnedRes.res,
      mountOpts,
    );
    assert.equal(pinnedRes.status(), 409);
    assert.match(pinnedRes.body(), /pinned to first@example\.com/);

    // fetch with a wrong key / no key: 401.
    for (const headers of [
      { authorization: `Bearer ${'monitor_live_' + 'z'.repeat(43)}` },
      {},
    ]) {
      const badFetchRes = mockRes();
      await mountVaultApprovalRoutes(
        mockReq({ method: 'GET', url: '/api/vault/login-requests/mf-vault-login-proxy-1/ciphertext', headers }),
        badFetchRes.res,
        mountOpts,
      );
      assert.equal(badFetchRes.status(), 401);
    }

    // the shell guards survive: GET on deny still 405s (it is not a device route).
    const denyGetRes = mockRes();
    assert.equal(
      await mountVaultApprovalRoutes(
        mockReq({ method: 'GET', url: '/api/vault/login-requests/mf-vault-login-proxy-1/deny', headers: DEVICE }),
        denyGetRes.res,
        mountOpts,
      ),
      true,
    );
    assert.equal(denyGetRes.status(), 405);

    // the shell list still works through the shared secret -- and the
    // relay strips the ciphertext field the stub engine sent.
    const listRes = mockRes();
    assert.equal(
      await mountVaultApprovalRoutes(
        mockReq({ method: 'GET', url: '/api/vault/login-requests', headers: {} }),
        listRes.res,
        mountOpts,
      ),
      true,
    );
    assert.equal(listRes.status(), 200);
    assert.equal(seen['list'], 'Bearer test-shared');
    assert.equal(listRes.body().includes('must-be-stripped'), false, 'the relay must strip ciphertext from the shell list');
    assert.equal(listRes.body().includes('ciphertext'), false, 'the list must not even name the field');
    assert.match(listRes.body(), /first@example\.com/);

    // the login engine-status relay works through the shared secret.
    const statusRes = mockRes();
    assert.equal(
      await mountVaultApprovalRoutes(
        mockReq({ method: 'GET', url: '/api/vault/login-engine-status', headers: {} }),
        statusRes.res,
        mountOpts,
      ),
      true,
    );
    assert.equal(statusRes.status(), 200);
    assert.equal(seen['login-status'], 'Bearer test-shared');
    assert.deepEqual(JSON.parse(statusRes.body()), { pending: 0, approved: 0, denied: 0, expired: 0, completed: 1 });
  } finally {
    await new Promise<void>((resolve) => stub.close(() => resolve()));
    delete process.env['ENGINE_BASE_URL'];
  }
});
