// runner: unit
/**
 * the phase-2 auth gate, against mock requests (no server needed).
 *
 * what is pinned here:
 *  - the public path list: health + login/auth/logout/session + the shell
 *    itself are public; every data route and /embed/* is gated.
 *  - requireAuth: no credential -> 401; the machine bearer -> in; a
 *    session (bearer or cookie) -> in; a tampered/forgotten session -> 401;
 *    logout invalidates. an api restart clears only the in-memory cache:
 *    with a db the session still verifies from monitor_sessions
 *    (auth-persist.test.ts proves it with a mocked pool); without one
 *    (this file's env) the cleared cache is the whole store, so the
 *    session dies -- the old phase-2 behaviour, kept for dev/test.
 *  - password login: right password -> 200 + token + HttpOnly cookie;
 *    wrong password/email -> 401 with the SAME message; unset hash -> 503.
 *  - google: the login start 302s to accounts.google.com with the right
 *    params; id_token verification (local RSA keypair, no network) accepts
 *    a good token and rejects a bad signature, wrong audience, expiry,
 *    unverified email, non-allowlist email, and a wrong nonce.
 *  - proxy: authorization + cookie never reach upstream.
 *  - engine passthrough: /health + /pubsub are public (isPublicPath) and
 *    proxy to the engine beside the api; the engine itself 401s a push
 *    with a bad token, the api adds no credential of its own.
 *
 * secrets in this file are TEST-ONLY values, generated here, never the
 * vault's. the bcrypt hash below is a hash of the test password.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { hashSync as bcryptHashSync } from 'bcryptjs';

import {
  authenticate,
  createSession,
  destroySession,
  isPublicPath,
  mountAuthRoutes,
  requireAuth,
  resetSessionsForTests,
  verifyGoogleIdToken,
  GoogleTokenError,
} from '../src/auth.js';
import { requestHeaders } from '../src/proxy.js';
import { mountEnginePassthroughRoutes } from '../src/engine-passthrough.js';

const TEST_PASSWORD = 'test-admin-password-not-the-vault-one';
process.env['MONITOR_SESSION_SECRET'] = 'test-session-secret-that-is-long-enough';
process.env['MONITOR_API_TOKEN'] = 'test-api-token-that-is-long-enough';
process.env['MONITOR_ADMIN_PASSWORD_HASH'] = bcryptHashSync(TEST_PASSWORD, 10);
process.env['MONITOR_ALLOWED_EMAILS'] = 'owner@example.com';
process.env['AUTH_GOOGLE_ID'] = 'test-client-id.apps.googleusercontent.com';
process.env['AUTH_GOOGLE_SECRET'] = 'test-google-secret';
process.env['AUTH_REDIRECT_URL'] = 'http://127.0.0.1:8200/api/auth/callback';

// ---- mock http -------------------------------------------------------------

interface MockRes {
  res: ServerResponse;
  status: () => number;
  body: () => string;
  header: (name: string) => string | string[] | undefined;
}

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
    end(chunk?: string) {
      if (chunk !== undefined) body += chunk;
    },
  } as unknown as ServerResponse;
  return { res, status: () => status, body: () => body, header: (n: string) => headers[n.toLowerCase()] };
}

function unauthenticatedSectionsReq(): IncomingMessage {
  return mockReq({ method: 'GET', url: '/api/sections', headers: { host: '127.0.0.1:8200' } });
}

// ---- public paths ----------------------------------------------------------

test('public paths: health, login, auth, logout, session, and the shell', () => {
  for (const p of ['/api/health', '/health', '/pubsub', '/outlook-webhook', '/api/login', '/api/login/google', '/api/auth/callback', '/api/logout', '/api/session', '/', '/index.html', '/assets/index-abc123.js']) {
    assert.equal(isPublicPath(p), true, `${p} must be public`);
  }
});

test('gated paths: every data route and every embed', () => {
  for (const p of ['/api/sections', '/api/proton/sync', '/api/yahoo/sync', '/api/vault/status', '/api/sections/x/logs', '/embed/youtube/', '/api/loginx', '/api/sessionx', '/other']) {
    assert.equal(isPublicPath(p), false, `${p} must be gated`);
  }
});

// ---- requireAuth -----------------------------------------------------------

test('requireAuth: no credential on a data route -> 401, body names the fix', async () => {
  const res = mockRes();
  assert.equal(await requireAuth(unauthenticatedSectionsReq(), res.res), false);
  assert.equal(res.status(), 401);
  assert.match(res.body(), /sign in first/);
});

test('requireAuth: the machine bearer token opens a data route', async () => {
  const req = mockReq({ method: 'GET', url: '/api/sections', headers: { host: '127.0.0.1:8200', authorization: 'Bearer test-api-token-that-is-long-enough' } });
  const res = mockRes();
  assert.equal(await requireAuth(req, res.res), true);
});

test('requireAuth: a wrong bearer -> 401', async () => {
  const req = mockReq({ method: 'GET', url: '/api/sections', headers: { host: '127.0.0.1:8200', authorization: 'Bearer nope' } });
  const res = mockRes();
  assert.equal(await requireAuth(req, res.res), false);
  assert.equal(res.status(), 401);
});

test('requireAuth: a session works as bearer and as cookie; tampering fails', async () => {
  resetSessionsForTests();
  const token = await createSession('owner@example.com', 'google');
  const bearerReq = mockReq({ method: 'GET', url: '/api/sections', headers: { host: '127.0.0.1:8200', authorization: `Bearer ${token}` } });
  assert.equal(await requireAuth(bearerReq, mockRes().res), true);
  const cookieReq = mockReq({ method: 'GET', url: '/api/sections', headers: { host: '127.0.0.1:8200', cookie: `monitor-session=${encodeURIComponent(token)}` } });
  assert.equal(await requireAuth(cookieReq, mockRes().res), true);
  const tampered = `${token.slice(0, -1)}${token.endsWith('0') ? '1' : '0'}`;
  const badReq = mockReq({ method: 'GET', url: '/api/sections', headers: { host: '127.0.0.1:8200', authorization: `Bearer ${tampered}` } });
  assert.equal(await requireAuth(badReq, mockRes().res), false);
});

test('requireAuth: a session dies when the store is cleared and there is no db (this file has no DATABASE_URL, so the cache IS the store)', async () => {
  resetSessionsForTests();
  const token = await createSession('owner@example.com', 'google');
  const req = mockReq({ method: 'GET', url: '/api/sections', headers: { host: '127.0.0.1:8200', authorization: `Bearer ${token}` } });
  assert.equal(await requireAuth(req, mockRes().res), true);
  resetSessionsForTests();
  assert.equal(await requireAuth(req, mockRes().res), false);
  assert.equal((await authenticate(req)).kind, 'none');
});

// ---- password login ---------------------------------------------------------

async function login(email: string, password: string): Promise<MockRes> {
  const req = mockReq({
    method: 'POST',
    url: '/api/login',
    headers: { host: '127.0.0.1:8200', 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const res = mockRes();
  assert.equal(await mountAuthRoutes(req, res.res), true);
  return res;
}

test('password login: right password -> 200, token, HttpOnly Lax cookie', async () => {
  resetSessionsForTests();
  const res = await login('ako@monitor.local', TEST_PASSWORD);
  assert.equal(res.status(), 200);
  const payload = JSON.parse(res.body()) as { ok: boolean; email: string; token: string };
  assert.equal(payload.ok, true);
  assert.equal(payload.email, 'ako@monitor.local');
  assert.match(payload.token, /^[0-9a-f]{64}\.[0-9a-f]{64}$/);
  const cookie = res.header('set-cookie');
  assert.match(String(cookie), /monitor-session=/);
  assert.match(String(cookie), /HttpOnly/);
  assert.match(String(cookie), /SameSite=Lax/);
  // the token from login gates routes immediately.
  const req = mockReq({ method: 'GET', url: '/api/sections', headers: { host: '127.0.0.1:8200', authorization: `Bearer ${payload.token}` } });
  assert.equal(await requireAuth(req, mockRes().res), true);
});

test('password login: wrong password and wrong email -> 401, same message', async () => {
  const badPw = await login('ako@monitor.local', 'wrong-password');
  assert.equal(badPw.status(), 401);
  const badEmail = await login('someone@example.com', TEST_PASSWORD);
  assert.equal(badEmail.status(), 401);
  assert.equal(JSON.parse(badPw.body()).error, JSON.parse(badEmail.body()).error);
});

test('password login: unset hash -> 503 naming the var', async () => {
  const saved = process.env['MONITOR_ADMIN_PASSWORD_HASH'];
  process.env['MONITOR_ADMIN_PASSWORD_HASH'] = '';
  try {
    const res = await login('ako@monitor.local', TEST_PASSWORD);
    assert.equal(res.status(), 503);
    assert.match(res.body(), /MONITOR_ADMIN_PASSWORD_HASH/);
  } finally {
    process.env['MONITOR_ADMIN_PASSWORD_HASH'] = saved;
  }
});

test('session endpoint: 401 unauthenticated, 200 + email + token when authed', async () => {
  resetSessionsForTests();
  const anon = mockReq({ method: 'GET', url: '/api/session', headers: { host: '127.0.0.1:8200' } });
  const anonRes = mockRes();
  assert.equal(await mountAuthRoutes(anon, anonRes.res), true);
  assert.equal(anonRes.status(), 401);
  assert.equal((JSON.parse(anonRes.body()) as { authenticated: boolean }).authenticated, false);

  const token = await createSession('owner@example.com', 'google');
  const authed = mockReq({ method: 'GET', url: '/api/session', headers: { host: '127.0.0.1:8200', cookie: `monitor-session=${encodeURIComponent(token)}` } });
  const authedRes = mockRes();
  assert.equal(await mountAuthRoutes(authed, authedRes.res), true);
  assert.equal(authedRes.status(), 200);
  const payload = JSON.parse(authedRes.body()) as { authenticated: boolean; email: string; token: string };
  assert.equal(payload.authenticated, true);
  assert.equal(payload.email, 'owner@example.com');
  assert.equal(payload.token, token);
});

test('logout invalidates the session (cookie and bearer both die)', async () => {
  resetSessionsForTests();
  const token = await createSession('owner@example.com', 'google');
  const req = mockReq({ method: 'POST', url: '/api/logout', headers: { host: '127.0.0.1:8200', cookie: `monitor-session=${encodeURIComponent(token)}` } });
  const res = mockRes();
  assert.equal(await mountAuthRoutes(req, res.res), true);
  assert.equal(res.status(), 200);
  assert.match(String(res.header('set-cookie')), /Max-Age=0/);
  const gated = mockReq({ method: 'GET', url: '/api/sections', headers: { host: '127.0.0.1:8200', authorization: `Bearer ${token}` } });
  assert.equal(await requireAuth(gated, mockRes().res), false);
  await destroySession(token); // no-op on an already-dead session, must not throw
});

// ---- google -----------------------------------------------------------------

test('google start: 302 to accounts.google.com with the right params', async () => {
  const req = mockReq({ method: 'GET', url: '/api/login/google', headers: { host: '127.0.0.1:8200' } });
  const res = mockRes();
  assert.equal(await mountAuthRoutes(req, res.res), true);
  assert.equal(res.status(), 302);
  const location = String(res.header('location'));
  const target = new URL(location);
  assert.equal(`${target.origin}${target.pathname}`, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(target.searchParams.get('client_id'), 'test-client-id.apps.googleusercontent.com');
  assert.equal(target.searchParams.get('redirect_uri'), 'http://127.0.0.1:8200/api/auth/callback');
  assert.equal(target.searchParams.get('response_type'), 'code');
  assert.match(target.searchParams.get('scope') ?? '', /openid/);
  assert.match(target.searchParams.get('scope') ?? '', /email/);
  assert.ok(target.searchParams.get('state'));
  assert.ok(target.searchParams.get('nonce'));
});

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function makeIdToken(opts: {
  privateKey: ReturnType<typeof createPrivateKey>;
  kid: string;
  alg?: string;
  aud?: string;
  email?: string;
  emailVerified?: boolean;
  exp?: number;
  nonce?: string;
  iss?: string;
}): string {
  const header = { alg: opts.alg ?? 'RS256', typ: 'JWT', kid: opts.kid };
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: opts.iss ?? 'https://accounts.google.com',
    aud: opts.aud ?? 'test-client-id.apps.googleusercontent.com',
    sub: '12345',
    email: opts.email ?? 'owner@example.com',
    email_verified: opts.emailVerified ?? true,
    exp: opts.exp ?? now + 3600,
    iat: now,
    nonce: opts.nonce ?? 'test-nonce',
  };
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const signature = opts.alg === 'HS256'
    ? Buffer.from('not-a-real-signature')
    : cryptoSign('sha256', Buffer.from(signingInput, 'utf8'), opts.privateKey);
  return `${signingInput}.${b64url(signature)}`;
}

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid: 'test-kid-1' } as { kid: string; kty: string; [k: string]: unknown };
const otherKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;

test('google id_token: a good token verifies, email comes back', async () => {
  const token = makeIdToken({ privateKey, kid: 'test-kid-1' });
  const out = await verifyGoogleIdToken(token, {
    clientId: 'test-client-id.apps.googleusercontent.com',
    allowlist: ['owner@example.com'],
    expectedNonce: 'test-nonce',
    fetchKeys: async () => [jwk],
  });
  assert.equal(out.email, 'owner@example.com');
});

test('google id_token: bad signature, wrong aud, expiry, unverified, non-allowlist, wrong nonce, wrong alg all deny', async () => {
  const base = { clientId: 'test-client-id.apps.googleusercontent.com', allowlist: ['owner@example.com'], expectedNonce: 'test-nonce', fetchKeys: async () => [jwk] };
  const cases: Array<[string, string]> = [
    ['bad signature', makeIdToken({ privateKey: otherKey, kid: 'test-kid-1' })],
    ['wrong aud', makeIdToken({ privateKey, kid: 'test-kid-1', aud: 'someone-else.apps.googleusercontent.com' })],
    ['expired', makeIdToken({ privateKey, kid: 'test-kid-1', exp: Math.floor(Date.now() / 1000) - 10 })],
    ['unverified email', makeIdToken({ privateKey, kid: 'test-kid-1', emailVerified: false })],
    ['non-allowlist email', makeIdToken({ privateKey, kid: 'test-kid-1', email: 'intruder@example.com' })],
    ['wrong nonce', makeIdToken({ privateKey, kid: 'test-kid-1', nonce: 'someone-elses-nonce' })],
    ['wrong alg', makeIdToken({ privateKey, kid: 'test-kid-1', alg: 'HS256' })],
  ];
  for (const [name, token] of cases) {
    await assert.rejects(verifyGoogleIdToken(token, base), GoogleTokenError, name);
  }
  // unknown kid: no key at all.
  await assert.rejects(
    verifyGoogleIdToken(makeIdToken({ privateKey, kid: 'no-such-kid' }), base),
    GoogleTokenError,
  );
});

// ---- proxy strip -----------------------------------------------------------

test('proxy: authorization and cookie never reach upstream, other headers do', () => {
  const req = mockReq({
    method: 'GET',
    url: '/embed/youtube/',
    headers: {
      host: '127.0.0.1:8200',
      authorization: 'Bearer test-api-token-that-is-long-enough',
      cookie: 'monitor-session=secret',
      'x-custom': 'keep-me',
      accept: 'text/html',
    },
  });
  const headers = requestHeaders(req);
  assert.equal(headers['authorization'], undefined);
  assert.equal(headers['cookie'], undefined);
  assert.equal(headers['x-custom'], 'keep-me');
  assert.equal(headers['accept'], 'text/html');
});

// ---- engine passthrough ----------------------------------------------------

test('engine passthrough: /health + /pubsub proxy to the engine, unauthenticated', async () => {
  const stub = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'stub-engine' }));
      return;
    }
    if (req.method === 'POST' && (url.pathname === '/api/proton/sync' || url.pathname === '/api/yahoo/sync')) {
      if (req.headers.authorization !== 'Bearer test-engine-secret') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'bad engine secret' }));
        return;
      }
      res.writeHead(202, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, accepted: url.pathname }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/outlook-webhook') {
      const vt = url.searchParams.get('validationToken');
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(vt ?? 'notified');
      return;
    }
    if (req.method === 'POST' && url.pathname === '/pubsub') {
      const given = req.headers['x-pubsub-token'] ?? url.searchParams.get('token') ?? '';
      if (given !== 'test-pubsub-token') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'bad pub/sub verification token' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, acked: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
  const port = (stub.address() as { port: number }).port;
  process.env['ENGINE_BASE_URL'] = `http://127.0.0.1:${port}`;
  process.env['ENGINE_SHARED_SECRET'] = 'test-engine-secret';
  try {
    // /health passes with no credential at all.
    const healthRes = mockRes();
    assert.equal(
      await mountEnginePassthroughRoutes(mockReq({ method: 'GET', url: '/health' }), healthRes.res),
      true,
    );
    assert.equal(healthRes.status(), 200);
    assert.match(healthRes.body(), /stub-engine/);

    // /pubsub without the token reaches the engine, which 401s it.
    const noTokenRes = mockRes();
    assert.equal(
      await mountEnginePassthroughRoutes(
        mockReq({ method: 'POST', url: '/pubsub', body: '{}' }),
        noTokenRes.res,
      ),
      true,
    );
    assert.equal(noTokenRes.status(), 401);

    // /pubsub with the token is acked.
    const okRes = mockRes();
    assert.equal(
      await mountEnginePassthroughRoutes(
        mockReq({
          method: 'POST',
          url: '/pubsub',
          headers: { 'x-pubsub-token': 'test-pubsub-token' },
          body: '{}',
        }),
        okRes.res,
      ),
      true,
    );
    assert.equal(okRes.status(), 200);
    assert.match(okRes.body(), /acked/);

    // sync triggers: the caller's monitor token is swapped for the
    // engine secret -- the stub only accepts the engine secret, and
    // the 202 passes through untouched.
    for (const p of ['/api/proton/sync', '/api/yahoo/sync']) {
      const syncRes = mockRes();
      assert.equal(
        await mountEnginePassthroughRoutes(
          mockReq({ method: 'POST', url: p, headers: { authorization: 'Bearer test-api-token-that-is-long-enough' }, body: '{}' }),
          syncRes.res,
        ),
        true,
      );
      assert.equal(syncRes.status(), 202, p);
      assert.match(syncRes.body(), /accepted/);
    }

    // outlook webhook: validation handshake echoes verbatim.
    const hookRes = mockRes();
    assert.equal(
      await mountEnginePassthroughRoutes(
        mockReq({ method: 'POST', url: '/outlook-webhook?validationToken=abc123', body: '' }),
        hookRes.res,
      ),
      true,
    );
    assert.equal(hookRes.status(), 200);
    assert.equal(hookRes.body(), 'abc123');

    // anything else is not the mount's business.
    assert.equal(
      await mountEnginePassthroughRoutes(mockReq({ method: 'GET', url: '/api/sections' }), mockRes().res),
      false,
    );
  } finally {
    await new Promise<void>((resolve) => stub.close(() => resolve()));
    delete process.env['ENGINE_BASE_URL'];
    delete process.env['ENGINE_SHARED_SECRET'];
  }
});
