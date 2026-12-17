import assert from 'node:assert/strict';
import test from 'node:test';
import { loadConfig, type EngineConfig } from '../src/config.js';
import type { Db } from '../src/db/client.js';
import type { GraphClient } from '../src/microsoft.js';
import { buildApp } from '../src/server.js';
import type { SyncEngine } from '../src/sync.js';

/**
 * enrollment must land the browser on the shell's main page -- a
 * redirect, never the bare html stub the engine used to serve from its
 * own host. the stub kept coming back, so this test pins the real
 * callback response for both providers: success is a 302 with
 * ?enrolled=<address>, and only after the grant is stored; refusal,
 * a missing code, and an exchange failure are 302s with
 * ?enroll_error=<detail> and nothing stored.
 *
 * the app is built with stubbed db/sync/graph and a stubbed global fetch
 * (the oauth exchanges answer fake tokens, google answers a canned
 * profile). no network, no database, no boot -- importing server.ts
 * does not start main().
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

function stubFetch() {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (url === 'https://oauth2.googleapis.com/token' || url.includes('login.microsoftonline.com')) {
      return new Response(JSON.stringify({ access_token: 'at-1', refresh_token: 'rt-1' }), { status: 200 });
    }
    if (url === 'https://gmail.googleapis.com/gmail/v1/users/me/profile') {
      return new Response(JSON.stringify({ emailAddress: 'Enrolled@Example.com' }), { status: 200 });
    }
    throw new Error(`unexpected fetch in enroll test: ${url}`);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

function stubDb() {
  const inserted: unknown[] = [];
  const db = {
    insert: () => ({
      values: (v: unknown) => {
        inserted.push(v);
        return { onConflictDoUpdate: async () => [{}] };
      },
    }),
  } as unknown as Db;
  return { db, inserted };
}

const sync = { syncAccount: async () => {} } as unknown as SyncEngine;
const graph = { fetchProfileEmail: async () => 'ms-user@example.com' } as unknown as GraphClient;

test('google enroll success redirects to the shell main page, after storing the grant', async () => {
  const restore = stubFetch();
  try {
    const { db, inserted } = stubDb();
    const app = buildApp({ cfg: baseCfg, db, sync, graph });
    const res = await app.request('/oauth/callback?code=fake-code');
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), 'https://shell.example.com/?enrolled=enrolled%40example.com');
    assert.equal(inserted.length, 1, 'the grant is stored before the redirect');
  } finally {
    restore();
  }
});

test('microsoft enroll success redirects the same way', async () => {
  const restore = stubFetch();
  try {
    const { db, inserted } = stubDb();
    // no secret: the public-client flow needs only its id + the
    // callback, and the PKCE verifier rides the sealed cookie.
    const msCfg: EngineConfig = {
      ...baseCfg,
      msClientId: 'ms-client',
      msRedirectUri: 'https://engine.example.com/oauth/ms/callback',
    };
    const app = buildApp({ cfg: msCfg, db, sync, graph });
    // step 1: the enroll button starts the flow -- a 302 to
    // microsoft's consumers authorize with the PKCE challenge, and
    // the sealed session cookie the callback reads back.
    const enroll = await app.request('/enroll/microsoft');
    assert.equal(enroll.status, 302);
    const authUrl = new URL(enroll.headers.get('location') ?? '');
    assert.equal(authUrl.hostname, 'login.microsoftonline.com');
    assert.equal(authUrl.pathname, '/consumers/oauth2/v2.0/authorize');
    assert.equal(authUrl.searchParams.get('client_id'), 'ms-client');
    assert.equal(authUrl.searchParams.get('redirect_uri'), 'https://engine.example.com/oauth/ms/callback');
    assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(authUrl.searchParams.get('code_challenge'), 'a PKCE challenge is sent');
    const state = authUrl.searchParams.get('state');
    assert.ok(state, 'a state is sent');
    const setCookie = enroll.headers.get('set-cookie') ?? '';
    assert.match(setCookie, /ms_pkce=/);
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Lax/i);
    assert.match(setCookie, /Path=\/oauth\/ms\/callback/i);
    const cookie = (setCookie.split(';')[0] ?? '').trim();
    // step 2: the callback, with the cookie and the echoed state.
    const res = await app.request(`/oauth/ms/callback?code=fake-code&state=${state}`, { headers: { cookie } });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), 'https://shell.example.com/?enrolled=ms-user%40example.com');
    assert.equal(inserted.length, 1, 'the grant is stored before the redirect');
    assert.equal(
      (inserted[0] as { msClientId?: string }).msClientId,
      'ms-client',
      'the grant remembers the public client that minted it, so refresh keeps answering to it',
    );
  } finally {
    restore();
  }
});

test('microsoft enroll without a client id serves the explainer, never a redirect', async () => {
  const { db } = stubDb();
  const app = buildApp({ cfg: baseCfg, db, sync, graph });
  const res = await app.request('/enroll/microsoft');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('location'), null);
  const body = await res.text();
  assert.match(body, /not ready yet/);
  assert.ok(!body.includes('/outlook-import'), 'the dead device-code page is not linked');
});

test('microsoft enroll with the old confidential client still configured serves the explainer', async () => {
  const { db } = stubDb();
  // render still holds the dead app's id + secret from the original
  // setup: the route must not 302 to microsoft on that id (it would
  // land on AADSTS700016), it stays on the explainer until the env
  // holds the new public id with no secret.
  const oldCfg: EngineConfig = {
    ...baseCfg,
    msClientId: 'c4912836-old',
    msClientSecret: 'sekret',
    msRedirectUri: 'https://engine.example.com/oauth/ms/callback',
  };
  const app = buildApp({ cfg: oldCfg, db, sync, graph });
  const res = await app.request('/enroll/microsoft');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('location'), null);
  const body = await res.text();
  assert.match(body, /OLD confidential client/);
  assert.ok(!body.includes('login.microsoftonline.com'), 'no redirect target leaks into the page');
});

test('a microsoft callback without the sign-in session stores nothing', async () => {
  const restore = stubFetch();
  try {
    const { db, inserted } = stubDb();
    const msCfg: EngineConfig = {
      ...baseCfg,
      msClientId: 'ms-client',
      msRedirectUri: 'https://engine.example.com/oauth/ms/callback',
    };
    const app = buildApp({ cfg: msCfg, db, sync, graph });
    const res = await app.request('/oauth/ms/callback?code=fake-code&state=whatever');
    assert.equal(res.status, 302);
    assert.match(errorParam(res), /sign-in session is missing/);
    assert.match(errorParam(res), /nothing was stored/);
    assert.equal(inserted.length, 0);
  } finally {
    restore();
  }
});

test('a microsoft callback with a mismatched state stores nothing', async () => {
  const restore = stubFetch();
  try {
    const { db, inserted } = stubDb();
    const msCfg: EngineConfig = {
      ...baseCfg,
      msClientId: 'ms-client',
      msRedirectUri: 'https://engine.example.com/oauth/ms/callback',
    };
    const app = buildApp({ cfg: msCfg, db, sync, graph });
    const enroll = await app.request('/enroll/microsoft');
    const cookie = ((enroll.headers.get('set-cookie') ?? '').split(';')[0] ?? '').trim();
    const res = await app.request('/oauth/ms/callback?code=fake-code&state=deadbeefdeadbeefdeadbeefdeadbeef', {
      headers: { cookie },
    });
    assert.equal(res.status, 302);
    assert.match(errorParam(res), /state does not match/);
    assert.match(errorParam(res), /nothing was stored/);
    assert.equal(inserted.length, 0);
  } finally {
    restore();
  }
});

test('the redirect honors a configured SHELL_BASE_URL', async () => {
  const restore = stubFetch();
  try {
    const { db } = stubDb();
    const app = buildApp({ cfg: { ...baseCfg, shellBaseUrl: 'https://other.example.com' }, db, sync, graph });
    const res = await app.request('/oauth/callback?code=fake-code');
    assert.equal(res.headers.get('location'), 'https://other.example.com/?enrolled=enrolled%40example.com');
  } finally {
    restore();
  }
});

function errorParam(res: Response): string {
  const location = res.headers.get('location');
  assert.ok(location, 'a Location header was sent');
  return new URL(location).searchParams.get('enroll_error') ?? '';
}

test('a google refusal redirects to the shell with the error, storing nothing', async () => {
  const restore = stubFetch();
  try {
    const { db, inserted } = stubDb();
    const app = buildApp({ cfg: baseCfg, db, sync, graph });
    const res = await app.request('/oauth/callback?error=access_denied');
    assert.equal(res.status, 302);
    const detail = errorParam(res);
    assert.match(detail, /google refused the enrollment \(access_denied\)/);
    assert.match(detail, /nothing was stored/);
    assert.equal(inserted.length, 0, 'a refused enrollment stores no grant');
  } finally {
    restore();
  }
});

test('a google callback without a code redirects to the shell with the error', async () => {
  const restore = stubFetch();
  try {
    const { db, inserted } = stubDb();
    const app = buildApp({ cfg: baseCfg, db, sync, graph });
    const res = await app.request('/oauth/callback');
    assert.equal(res.status, 302);
    assert.match(errorParam(res), /without an authorization code/);
    assert.equal(inserted.length, 0);
  } finally {
    restore();
  }
});

test('a microsoft refusal redirects the same way', async () => {
  const restore = stubFetch();
  try {
    const { db, inserted } = stubDb();
    const app = buildApp({ cfg: baseCfg, db, sync, graph });
    const res = await app.request('/oauth/ms/callback?error=access_denied');
    assert.equal(res.status, 302);
    assert.match(errorParam(res), /microsoft refused the enrollment \(access_denied\)/);
    assert.equal(inserted.length, 0);
  } finally {
    restore();
  }
});

test('a failing token exchange redirects to the shell instead of a bare error page', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 })) as typeof fetch;
  try {
    const { db, inserted } = stubDb();
    const app = buildApp({ cfg: baseCfg, db, sync, graph });
    const res = await app.request('/oauth/callback?code=bad-code');
    assert.equal(res.status, 302);
    assert.match(errorParam(res), /nothing was stored/);
    assert.equal(inserted.length, 0);
  } finally {
    globalThis.fetch = original;
  }
});

test('a very long error detail is capped at 300 chars in the redirect', async () => {
  const restore = stubFetch();
  try {
    const { db } = stubDb();
    const app = buildApp({ cfg: baseCfg, db, sync, graph });
    const res = await app.request(`/oauth/callback?error=${'x'.repeat(500)}`);
    assert.equal(res.status, 302);
    const detail = errorParam(res);
    assert.equal(detail.length, 303, '300 chars + the ellipsis');
    assert.ok(detail.endsWith('...'));
  } finally {
    restore();
  }
});

const REQUIRED_ENV: Record<string, string> = {
  DATABASE_URL: 'postgres://unused',
  TOKEN_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64'),
  GOOGLE_CLIENT_ID: 'test-client',
  GOOGLE_CLIENT_SECRET: 'test-secret',
  GOOGLE_REDIRECT_URI: 'https://engine.example.com/oauth/callback',
  PUBSUB_TOPIC: 'projects/test/topics/gmail-push',
  PUBSUB_VERIFICATION_TOKEN: 'test-token',
  ENGINE_SHARED_SECRET: 'test-shared',
};

function withEnv(vars: Record<string, string | undefined>, fn: () => void): void {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys({ ...REQUIRED_ENV, ...vars })) {
    saved[k] = process.env[k];
  }
  for (const [k, v] of Object.entries(REQUIRED_ENV)) process.env[k] = v;
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('loadConfig defaults shellBaseUrl to wopr.vercel.app', () => {
  withEnv({ SHELL_BASE_URL: undefined }, () => {
    assert.equal(loadConfig().shellBaseUrl, 'https://wopr.vercel.app');
  });
});

test('loadConfig strips a trailing slash from SHELL_BASE_URL', () => {
  withEnv({ SHELL_BASE_URL: 'https://shell.example.com/' }, () => {
    assert.equal(loadConfig().shellBaseUrl, 'https://shell.example.com');
  });
});
