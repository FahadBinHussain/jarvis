// runner: unit
/**
 * the durable session store: sessions survive an api restart.
 *
 * the bug (2026-12-07): phase 2 kept sessions in a module-level Map,
 * so every Render deploy / restart / sleep logged the operator out --
 * the cookie survived (30-day Max-Age) but the new process had never
 * seen the id. sessions now live in monitor_sessions (migration
 * 0011) and the map is only a cache. this file proves it with a
 * mocked pg pool (no live db): resetSessionsForTests() clears the
 * cache -- exactly what a restart does -- and the session still
 * verifies from the "db" afterwards; logout deletes the row, so the
 * token dies everywhere at once.
 *
 * the mock cannot leak into auth.test.ts. the store is pointed at the
 * fake pool through the setSessionDbForTests seam (never set in
 * production), so no module mocking is needed -- mock.module is not
 * available under this repo's tsx test runner.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';

process.env['MONITOR_SESSION_SECRET'] = 'test-session-secret-that-is-long-enough';
process.env['MONITOR_API_TOKEN'] = 'test-api-token-that-is-long-enough';
process.env['DATABASE_URL'] = 'postgres://mocked/mocked';

// ---- fake pg pool, backed by a Map ---------------------------------------

interface Row {
  id: string;
  email: string;
  method: string;
  name: string | null;
  picture: string | null;
  created_at_ms: number;
  expires_at_ms: number;
}

const rows = new Map<string, Row>();

const fakePool = {
  async query(text: string, params: unknown[]): Promise<{ rows: Row[] }> {
    if (text.includes('INSERT INTO monitor_sessions')) {
      const [id, email, method, name, picture, createdAt, expiresAt] = params as [
        string, string, string, string | null, string | null, number, number,
      ];
      const prev = rows.get(id);
      rows.set(id, {
        id,
        email,
        method,
        name,
        picture,
        created_at_ms: prev?.created_at_ms ?? createdAt,
        expires_at_ms: expiresAt,
      });
      return { rows: [] };
    }
    if (text.includes('DELETE FROM monitor_sessions')) {
      rows.delete(params[0] as string);
      return { rows: [] };
    }
    if (text.includes('SELECT') && text.includes('FROM monitor_sessions WHERE id')) {
      const row = rows.get(params[0] as string);
      return { rows: row ? [row] : [] };
    }
    throw new Error(`unexpected query in fake pool: ${text.slice(0, 60)}`);
  },
};

import {
  authenticate,
  createSession,
  destroySession,
  requireAuth,
  resetSessionsForTests,
  setSessionDbForTests,
} from '../src/auth.js';

setSessionDbForTests(fakePool);

// ---- mock http (same shape as auth.test.ts) --------------------------------

function mockReq(opts: { method?: string; url?: string; headers?: Record<string, string> }): IncomingMessage {
  const stream = new Readable({ read() {} });
  stream.push(null);
  const req = stream as unknown as IncomingMessage;
  req.method = opts.method ?? 'GET';
  req.url = opts.url ?? '/';
  req.headers = opts.headers ?? {};
  (req as unknown as { socket: { remoteAddress: string } }).socket = { remoteAddress: '127.0.0.1' };
  return req;
}

function mockRes(): ServerResponse {
  const headers: Record<string, string | string[]> = {};
  let status = 200;
  return {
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
    end() {},
  } as unknown as ServerResponse;
}

function gatedReq(token: string): IncomingMessage {
  return mockReq({
    method: 'GET',
    url: '/api/sections',
    headers: { host: '127.0.0.1:8200', authorization: `Bearer ${token}` },
  });
}

// ---- the persistence proof ---------------------------------------------------

test('a session is written to the db at login and survives a cache clear (restart)', async () => {
  rows.clear();
  resetSessionsForTests();
  const token = await createSession('owner@example.com', 'google', {
    name: 'Test User',
    picture: 'https://example.com/pic.png',
  });
  const id = token.slice(0, token.indexOf('.'));
  assert.equal(rows.has(id), true, 'createSession must write the row before returning the token');
  assert.equal(rows.get(id)?.email, 'owner@example.com');

  // the restart: drop the whole in-memory cache, db untouched.
  resetSessionsForTests();
  assert.equal(rows.has(id), true, 'the restart must not touch the db row');
  const res = mockRes();
  assert.equal(await requireAuth(gatedReq(token), res), true, 'the session must verify from the db after a restart');
  const auth = await authenticate(gatedReq(token));
  assert.equal(auth.kind, 'session');
  if (auth.kind === 'session') {
    assert.equal(auth.session.email, 'owner@example.com');
    assert.equal(auth.session.name, 'Test User');
    assert.equal(auth.session.picture, 'https://example.com/pic.png');
  }
});

test('logout deletes the row, so the token dies everywhere at once', async () => {
  rows.clear();
  resetSessionsForTests();
  const token = await createSession('owner@example.com', 'google');
  const id = token.slice(0, token.indexOf('.'));
  assert.equal(rows.has(id), true);
  await destroySession(token);
  assert.equal(rows.has(id), false, 'logout must delete the db row, not just the cache');
  resetSessionsForTests();
  assert.equal(await requireAuth(gatedReq(token), mockRes()), false);
});

test('an expired row is deleted on sight, never revived', async () => {
  rows.clear();
  resetSessionsForTests();
  const token = await createSession('owner@example.com', 'google');
  const id = token.slice(0, token.indexOf('.'));
  const row = rows.get(id);
  assert.ok(row);
  row.expires_at_ms = Date.now() - 1000;
  resetSessionsForTests();
  assert.equal(await requireAuth(gatedReq(token), mockRes()), false);
  assert.equal(rows.has(id), false, 'the expired row must be cleaned up');
});
