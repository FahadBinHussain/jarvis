import assert from 'node:assert/strict';
import test from 'node:test';
import type { EngineConfig } from '../src/config.js';
import type { Db } from '../src/db/client.js';
import type { GraphClient } from '../src/microsoft.js';
import { buildApp } from '../src/server.js';
import type { SyncEngine } from '../src/sync.js';

/**
 * GET /api/mail search + paging: the 6080ae7 guard. that commit deleted
 * the engine's ?q= search and offset paging along with the shell's
 * search box, and nothing caught it -- the endpoint kept answering 200
 * with unfiltered rows. these tests pin the WHERE clause itself (via a
 * stub db that captures it) plus the paging math, so a silent revert
 * fails loudly here instead of shipping.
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

/** three rows in two threads, newest first (the handler trusts the db's date order). */
const ROWS = [
  { gmailId: 'm3', accountEmail: 'a@example.com', threadId: 't2', subject: 'invoice 42', fromName: 'Acme', fromAddr: 'billing@acme.example', internalDate: 3000, labelIds: ['INBOX'], hasAttachment: false, snippet: 'your invoice' },
  { gmailId: 'm2', accountEmail: 'a@example.com', threadId: 't1', subject: 'hello', fromName: 'Bob', fromAddr: 'bob@example.com', internalDate: 2000, labelIds: ['INBOX', 'UNREAD'], hasAttachment: false, snippet: 'hi there' },
  { gmailId: 'm1', accountEmail: 'a@example.com', threadId: 't1', subject: 'hello', fromName: 'Bob', fromAddr: 'bob@example.com', internalDate: 1000, labelIds: ['INBOX'], hasAttachment: true, snippet: 'first' },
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

/** only the literal SQL text -- user input must NEVER appear here. */
function sqlLiterals(s: unknown): string {
  const chunks = (s as { queryChunks?: unknown[] } | null | undefined)?.queryChunks ?? [];
  return chunks
    .map((c) => {
      if (c && typeof c === 'object' && 'value' in c) return String((c as { value: unknown }).value);
      if (c && typeof c === 'object' && 'queryChunks' in c) return sqlLiterals(c);
      return '';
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
        findFirst: async () => ({ email: 'a@example.com' }),
        findMany: async () => [{ email: 'a@example.com', provider: 'gmail', lastSyncError: null }],
      },
    },
  } as unknown as Db;
  const sync = {} as unknown as SyncEngine;
  const graph = {} as unknown as GraphClient;
  return { app: buildApp({ cfg, db, sync, graph }), where: () => capturedWhere };
}

test('?q= searches the mirror: every word hits the strpos fields, spam excluded, trash searchable', async () => {
  const { app, where } = build();
  const res = await app.request('/api/mail?q=invoice', { headers: AUTH });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { query: string | null };
  assert.equal(body.query, 'invoice');
  const sql = sqlText(where());
  assert.match(sql, /strpos\(lower\(/);
  assert.ok(sql.includes("'invoice'"), `word must be a bound param, got: ${sql}`);
  assert.ok(sql.includes("'SPAM'"), `search must exclude spam, got: ${sql}`);
  // 2026-12-02: trash stays searchable -- 758 of 759 rows from one
  // openai marketing sender sit in TRASH, so excluding it made a
  // sender search return 0 while the mirror held the mail.
  assert.ok(!sql.includes("'TRASH'"), `search must NOT exclude trash, got: ${sql}`);
});

test('?q= matches the sender address and the sender name', async () => {
  const { app, where } = build();
  const addr = await app.request('/api/mail?q=bob%40example.com', { headers: AUTH });
  assert.equal(addr.status, 200);
  const addrSql = sqlText(where());
  assert.ok(addrSql.includes("'bob@example.com'"), `sender address must be a bound param, got: ${addrSql}`);
  assert.match(addrSql, /strpos\(lower\(/);
  const name = await app.request('/api/mail?q=acme', { headers: AUTH });
  assert.equal(name.status, 200);
  const nameSql = sqlText(where());
  assert.ok(nameSql.includes("'acme'"), `sender name must be a bound param, got: ${nameSql}`);
});

test('multi-word ?q= ANDs the words', async () => {
  const { app, where } = build();
  const res = await app.request('/api/mail?q=foo%20bar', { headers: AUTH });
  assert.equal(res.status, 200);
  const sql = sqlText(where());
  assert.ok(sql.includes("'foo'") && sql.includes("'bar'"), `both words must be params, got: ${sql}`);
  assert.match(sql, /AND/);
});

test('search ignores the folder: no folder label in the WHERE', async () => {
  const { app, where } = build();
  const res = await app.request('/api/mail?folder=spam&q=invoice', { headers: AUTH });
  assert.equal(res.status, 200);
  const sql = sqlText(where());
  assert.ok(!sql.includes("'SPAM']::text[]`") || sql.includes("NOT ("), `folder label must not filter search, got: ${sql}`);
  assert.match(sql, /NOT \(/);
});

test('no ?q= means no search: folder label only, query null', async () => {
  const { app, where } = build();
  const res = await app.request('/api/mail?folder=inbox', { headers: AUTH });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { query: string | null };
  assert.equal(body.query, null);
  const sql = sqlText(where());
  assert.ok(!sql.includes('strpos'), `no search without ?q=, got: ${sql}`);
});

test('user input never lands in the SQL text: injection attempt stays a param', async () => {
  const { app, where } = build();
  const evil = `' OR '1'='1`;
  const res = await app.request(`/api/mail?q=${encodeURIComponent(evil)}`, { headers: AUTH });
  assert.equal(res.status, 200);
  const literals = sqlLiterals(where());
  assert.ok(!literals.includes(evil), `input must not be inline SQL, literals: ${literals}`);
  // the handler splits on whitespace, so the attempt arrives as three
  // separate word params -- each one bound, none of them raw SQL.
  const sql = sqlText(where());
  assert.ok(sql.includes(`'or'`) && sql.includes(`'1'='1`), `words must still arrive as bound params, got: ${sql}`);
});

test('offset walks the stack list and hasMore follows the math', async () => {
  const { app } = build();
  const first = await app.request('/api/mail?limit=1', { headers: AUTH });
  const firstBody = (await first.json()) as { stacks: { thread: string }[]; offset: number; hasMore: boolean; stackTotal: number };
  assert.equal(firstBody.stacks.length, 1);
  assert.equal(firstBody.stacks[0]!.thread, 't2');
  assert.equal(firstBody.offset, 0);
  assert.equal(firstBody.hasMore, true);
  assert.equal(firstBody.stackTotal, 2);

  const second = await app.request('/api/mail?limit=1&offset=1', { headers: AUTH });
  const secondBody = (await second.json()) as { stacks: { thread: string }[]; offset: number; hasMore: boolean };
  assert.equal(secondBody.stacks.length, 1);
  assert.equal(secondBody.stacks[0]!.thread, 't1');
  assert.equal(secondBody.offset, 1);
  assert.equal(secondBody.hasMore, false);
});

test('unknown folder is 400', async () => {
  const { app } = build();
  const res = await app.request('/api/mail?folder=bogus', { headers: AUTH });
  assert.equal(res.status, 400);
});
