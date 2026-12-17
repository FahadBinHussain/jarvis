import assert from 'node:assert/strict';
import test from 'node:test';
import type { EngineConfig } from '../src/config.js';
import type { Db } from '../src/db/client.js';
import type { GraphClient } from '../src/microsoft.js';
import { buildApp } from '../src/server.js';
import type { SyncEngine } from '../src/sync.js';

/**
 * GET /api/mail provider + account filters (shell tabs / dropdown,
 * 2026-11-16): ?provider= narrows to accounts of that
 * provider via a subquery on the accounts table, ?account= to one
 * mailbox. both compose with ?folder= and ?q= (search drops the folder
 * label, never these two). an unknown provider is a loud 400; an
 * unknown account is an empty list, not an error. these tests pin the
 * WHERE clause itself via a stub db that captures it -- a filter that
 * silently stops filtering fails here instead of shipping.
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

const AUTH = { authorization: 'Bearer test-shared' };

/** rows across two providers, newest first (the handler trusts the db's date order). */
const ROWS = [
  { gmailId: 'm3', accountEmail: 'p@proton.me', threadId: 't2', subject: 'proton note', fromName: 'Pam', fromAddr: 'pam@proton.me', internalDate: 3000, labelIds: ['INBOX'], hasAttachment: false, snippet: 'hello proton' },
  { gmailId: 'm2', accountEmail: 'g@example.com', threadId: 't1', subject: 'gmail note', fromName: 'Gus', fromAddr: 'gus@example.com', internalDate: 2000, labelIds: ['INBOX', 'UNREAD'], hasAttachment: false, snippet: 'hello gmail' },
  { gmailId: 'm1', accountEmail: 'g@example.com', threadId: 't1', subject: 'gmail note', fromName: 'Gus', fromAddr: 'gus@example.com', internalDate: 1000, labelIds: ['INBOX'], hasAttachment: true, snippet: 'first' },
];

/** serialize a drizzle SQL object: string chunks are its literal text,
 *  anything else is a bound param (shown quoted). nested SQL recurses. */
function sqlText(s: unknown): string {
  const chunks = (s as { queryChunks?: unknown[] } | null | undefined)?.queryChunks ?? [];
  return chunks
    .map((c) => {
      if (typeof c === 'string') return `'${c}'`;
      if (c && typeof c === 'object' && 'value' in c) return String((c as { value: unknown }).value);
      if (c && typeof c === 'object' && 'queryChunks' in c) return sqlText(c);
      return String(c);
    })
    .join('');
}

function build() {
  let capturedWhere: unknown = undefined;
  const chain: Record<string, (...args: unknown[]) => unknown> = {
    from: () => chain,
    where: (w: unknown) => {
      capturedWhere = w;
      return chain;
    },
    orderBy: () => chain,
    limit: () => ROWS,
  };
  const db = {
    select: () => chain,
    query: {
      accounts: {
        findFirst: async () => ({ email: 'g@example.com' }),
        findMany: async () => [
          { email: 'g@example.com', provider: 'gmail', lastSyncError: null },
          { email: 'p@proton.me', provider: 'proton', lastSyncError: null },
        ],
      },
    },
  } as unknown as Db;
  const sync = {} as unknown as SyncEngine;
  const graph = {} as unknown as GraphClient;
  return { app: buildApp({ cfg, db, sync, graph }), where: () => capturedWhere };
}

test('?provider=gmail narrows the WHERE to that provider via the accounts subquery', async () => {
  const { app, where } = build();
  const res = await app.request('/api/mail?provider=gmail', { headers: AUTH });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { provider: string | null };
  assert.equal(body.provider, 'gmail');
  const sql = sqlText(where());
  assert.ok(sql.includes('SELECT'), `provider must subquery accounts, got: ${sql}`);
  assert.ok(sql.includes("'gmail'"), `provider must be a bound param, got: ${sql}`);
});

test('?provider=proton binds proton, not gmail', async () => {
  const { app, where } = build();
  const res = await app.request('/api/mail?provider=proton', { headers: AUTH });
  assert.equal(res.status, 200);
  const sql = sqlText(where());
  assert.ok(sql.includes("'proton'"), `provider param must be proton, got: ${sql}`);
  assert.ok(!sql.includes("'gmail'"), `no other provider may leak in, got: ${sql}`);
});

test('?account= narrows the WHERE to that one mailbox', async () => {
  const { app, where } = build();
  const res = await app.request('/api/mail?account=g%40example.com', { headers: AUTH });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { account: string | null };
  assert.equal(body.account, 'g@example.com');
  const sql = sqlText(where());
  assert.ok(sql.includes('g@example.com'), `account must be a bound param, got: ${sql}`);
});

test('unknown account is an empty list, not an error', async () => {
  const { app } = build();
  const res = await app.request('/api/mail?account=nobody%40example.com', { headers: AUTH });
  assert.equal(res.status, 200);
});

test('unknown provider is a loud 400 naming the allowed values', async () => {
  const { app } = build();
  const res = await app.request('/api/mail?provider=fastmail', { headers: AUTH });
  assert.equal(res.status, 400);
  const body = (await res.json()) as { error: string };
  assert.match(body.error, /unknown provider "fastmail"/);
  assert.match(body.error, /gmail, outlook, proton, yahoo/);
});

test('provider=yahoo is accepted and filters on the yahoo provider', async () => {
  const { app, where } = build();
  const res = await app.request('/api/mail?provider=yahoo', { headers: AUTH });
  assert.equal(res.status, 200);
  const sql = sqlText(where());
  assert.ok(sql.includes("'yahoo'"), `provider must filter on yahoo, got: ${sql}`);
});

test('provider composes with folder: both conditions in the WHERE', async () => {
  const { app, where } = build();
  const res = await app.request('/api/mail?provider=outlook&folder=spam', { headers: AUTH });
  assert.equal(res.status, 200);
  const sql = sqlText(where());
  assert.ok(sql.includes("'SPAM'"), `folder label must still filter, got: ${sql}`);
  assert.ok(sql.includes("'outlook'"), `provider must still filter, got: ${sql}`);
  assert.match(sql, /AND/);
});

test('provider + account compose: both conditions in the WHERE', async () => {
  const { app, where } = build();
  const res = await app.request('/api/mail?provider=gmail&account=g%40example.com', { headers: AUTH });
  assert.equal(res.status, 200);
  const sql = sqlText(where());
  assert.ok(sql.includes("'gmail'"), `provider must filter, got: ${sql}`);
  assert.ok(sql.includes('g@example.com'), `account must filter, got: ${sql}`);
});

test('search keeps the provider filter but still drops the folder label', async () => {
  const { app, where } = build();
  const res = await app.request('/api/mail?provider=gmail&folder=spam&q=invoice', { headers: AUTH });
  assert.equal(res.status, 200);
  const sql = sqlText(where());
  assert.ok(sql.includes('strpos'), `search must still run, got: ${sql}`);
  assert.ok(sql.includes("'gmail'"), `provider must survive search mode, got: ${sql}`);
  // the search exclusion mentions SPAM exactly once (inside NOT) -- a
  // folder filter would add a second, positive mention.
  assert.equal(sql.split("'SPAM'").length - 1, 1, `folder label must not filter search, got: ${sql}`);
});

test('search keeps the account filter', async () => {
  const { app, where } = build();
  const res = await app.request('/api/mail?account=g%40example.com&q=invoice', { headers: AUTH });
  assert.equal(res.status, 200);
  const sql = sqlText(where());
  assert.ok(sql.includes('strpos'), `search must still run, got: ${sql}`);
  assert.ok(sql.includes('g@example.com'), `account must survive search mode, got: ${sql}`);
});

test('no filter params means no provider/account condition', async () => {
  const { app, where } = build();
  const res = await app.request('/api/mail?folder=inbox', { headers: AUTH });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { provider: string | null; account: string | null };
  assert.equal(body.provider, null);
  assert.equal(body.account, null);
  const sql = sqlText(where());
  assert.ok(!sql.includes('SELECT'), `no subquery without ?provider=, got: ${sql}`);
});
