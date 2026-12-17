import assert from 'node:assert/strict';
import test from 'node:test';
import type { EngineConfig } from '../src/config.js';
import { encryptToken } from '../src/crypto.js';
import type { Db } from '../src/db/client.js';
import { accounts, messages, syncState } from '../src/db/schema.js';
import type { MessageRow } from '../src/envelope.js';
import type { GmailClient } from '../src/gmail.js';
import type { GraphClient } from '../src/microsoft.js';
import {
  MAX_PROTON_INGEST_BATCH,
  toProtonRow,
  validateProtonIngestBody,
  validateProtonSeedBody,
} from '../src/proton-envelope.js';
import { buildApp, loadAccountGrant } from '../src/server.js';
import { SyncEngine } from '../src/sync.js';

/**
 * proton ingest: the laptop's proton-cli decrypts, this engine only
 * validates, maps and stores. these tests pin the whole path --
 * envelope mapping, loud validation, the ingest + seed routes, the
 * auto-created account rows, and the proof that no provider path ever
 * touches a proton row (sync skips it, fetch-on-miss refuses it, the
 * token resolver refuses to decrypt a token that does not exist).
 *
 * the fake db is a small in-memory drizzle surface: it applies the
 * inserts/updates the code under test issues (upsert merge included)
 * and answers findFirst/select from its own maps, reading the queried
 * email + ids out of the drizzle SQL params the way
 * test/mail-search.test.ts already serializes them. no postgres, no
 * network -- the throwing provider clients are the proof no provider
 * call happens: any touch throws, and the touch is recorded.
 */

const KEY = Buffer.alloc(32, 7);

const cfg: EngineConfig = {
  port: 0,
  databaseUrl: 'postgres://unused',
  tokenEncryptionKey: KEY,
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
/** fixtures use a bare @example host (no TLD) on purpose: the repo's
 *  sanitize gate flags any dotted email shape, and these addresses
 *  are arbitrary fixtures -- the engine only ever requires an '@'. */
const PROTON = 'p1@example';
const GMAIL = 'g1@example';

/** the bound params of a drizzle SQL object, nested SQL recursed.
 *  three chunk shapes, and they must not be confused: a Param with a
 *  STRING value is a bound value (an email, an id); a Param with an
 *  ARRAY value is sql string text ([" = "], ["("]) -- not a param at
 *  all; and an inArray value list lands as a BARE array chunk of Param
 *  objects. the first version of this walker took the ["("] text
 *  chunk for the id list, which made every lookup miss. */
function sqlParams(
  s: unknown,
  out: { strings: string[]; arrays: unknown[][] } = { strings: [], arrays: [] },
): { strings: string[]; arrays: unknown[][] } {
  const chunks = (s as { queryChunks?: unknown[] } | null | undefined)?.queryChunks ?? [];
  for (const c of chunks) {
    if (Array.isArray(c)) out.arrays.push(c);
    else if (c && typeof c === 'object' && 'value' in c) {
      const v = (c as { value: unknown }).value;
      if (typeof v === 'string') out.strings.push(v);
    } else if (c && typeof c === 'object' && 'queryChunks' in c) sqlParams(c, out);
  }
  return out;
}

/** a drizzle SQL object is a counter bump (recordOutcome's +1), not a
 *  literal -- the fake applies it as one. */
function isSqlExpr(v: unknown): boolean {
  return !!v && typeof v === 'object' && 'queryChunks' in (v as Record<string, unknown>);
}

interface FakeAccount {
  email: string;
  provider: string;
  refreshTokenEnc: string | null;
  msClientId: string | null;
  historyId: string | null;
  deltaLink: string | null;
  watchExpiration: number | null;
  watchHistoryId: string | null;
  lastSyncAt: Date | null;
  lastSyncError: string | null;
}

type FakeMessage = MessageRow & { accountEmail: string; bodyFetchedAt: Date | null };

interface FakeSyncState {
  accountEmail: string;
  lastOutcome: string;
  lastError: string | null;
  consecutiveFailures: number;
  totalSyncs: number;
}

function accountRow(email: string, provider: string, refreshTokenEnc: string | null): FakeAccount {
  return {
    email,
    provider,
    refreshTokenEnc,
    msClientId: null,
    historyId: null,
    deltaLink: null,
    watchExpiration: null,
    watchHistoryId: null,
    lastSyncAt: null,
    lastSyncError: null,
  };
}

function buildFake() {
  const state = {
    accounts: new Map<string, FakeAccount>(),
    messages: new Map<string, FakeMessage>(),
    syncState: new Map<string, FakeSyncState>(),
  };
  const touched = { gmail: false, graph: false };
  let capturedWhere: unknown = undefined;

  const emailParam = (where: unknown): string | undefined =>
    sqlParams(where).strings.find((p) => p.includes('@'));

  const idParams = (where: unknown): string[] => {
    const params = sqlParams(where);
    for (const arr of params.arrays) {
      const vals = arr
        .map((p) => (p && typeof p === 'object' && 'value' in p ? (p as { value: unknown }).value : p))
        .filter((p): p is string => typeof p === 'string');
      if (vals.length > 0) return vals;
    }
    return params.strings.filter((p) => !p.includes('@'));
  };

  const applySet = (row: Record<string, unknown>, set: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(set)) {
      if (isSqlExpr(v)) row[k] = ((row[k] as number | undefined) ?? 0) + 1;
      else row[k] = v;
    }
  };

  function selectChain(cols: Record<string, unknown> | undefined) {
    let whereClause: unknown = undefined;
    const chain: Record<string, (...args: unknown[]) => unknown> = {
      from: () => chain,
      where: (w: unknown) => {
        whereClause = w;
        capturedWhere = w;
        return chain;
      },
      orderBy: () => chain,
      limit: (n: unknown) => {
        // list mode: a where naming an account + ids is a single-row
        // lookup (getMessageBody); anything else is the mail list.
        const rows = [...state.messages.values()].sort((a, b) => b.internalDate - a.internalDate);
        const email = emailParam(whereClause);
        const ids = idParams(whereClause);
        const found =
          email && ids.length > 0
            ? rows.filter((r) => r.accountEmail === email && ids.includes(r.gmailId))
            : rows;
        return found.slice(0, n as number);
      },
      then: (...args: unknown[]) => {
        const resolve = args[0] as (v: unknown) => void;
        const reject = args[1] as (e: unknown) => void;
        try {
          if (cols && 'gmailId' in cols) {
            const email = emailParam(whereClause);
            const ids = new Set(idParams(whereClause));
            resolve(
              [...state.messages.values()]
                .filter((r) => r.accountEmail === email && ids.has(r.gmailId))
                .map((r) => ({ gmailId: r.gmailId })),
            );
          } else if (cols && 'max' in cols) {
            const email = emailParam(whereClause);
            const max = [...state.messages.values()]
              .filter((r) => r.accountEmail === email)
              .reduce((m, r) => Math.max(m, r.internalDate), 0);
            resolve([{ max: max === 0 ? null : max }]);
          } else {
            resolve([]);
          }
        } catch (e) {
          reject(e);
        }
      },
    };
    return chain;
  }

  const db = {
    execute: async () => [],
    select: (cols?: Record<string, unknown>) => selectChain(cols),
    insert: (table: unknown) => ({
      values: (v: Record<string, unknown>) => ({
        onConflictDoUpdate: async ({ set }: { set: Record<string, unknown> }) => {
          if (table === messages) {
            const key = `${v['accountEmail'] as string}:${v['gmailId'] as string}`;
            const prev = state.messages.get(key);
            if (prev) applySet(prev as unknown as Record<string, unknown>, set);
            else {
              state.messages.set(key, {
                ...(v as unknown as FakeMessage),
                bodyFetchedAt: (v['bodyFetchedAt'] as Date | null) ?? null,
              });
            }
          } else if (table === syncState) {
            const key = v['accountEmail'] as string;
            const prev = state.syncState.get(key);
            if (prev) applySet(prev as unknown as Record<string, unknown>, set);
            else {
              state.syncState.set(key, {
                accountEmail: key,
                lastOutcome: (v['lastOutcome'] as string) ?? 'never',
                lastError: (v['lastError'] as string | null) ?? null,
                consecutiveFailures: (v['consecutiveFailures'] as number) ?? 0,
                totalSyncs: (v['totalSyncs'] as number) ?? 0,
              });
            }
          }
          return [{}];
        },
        onConflictDoNothing: async () => {
          if (table === accounts) {
            const email = v['email'] as string;
            if (!state.accounts.has(email)) {
              state.accounts.set(
                email,
                accountRow(email, (v['provider'] as string) ?? 'gmail', (v['refreshTokenEnc'] as string | null) ?? null),
              );
            }
          } else if (table === syncState) {
            const key = v['accountEmail'] as string;
            if (!state.syncState.has(key)) {
              state.syncState.set(key, {
                accountEmail: key,
                lastOutcome: 'never',
                lastError: null,
                consecutiveFailures: 0,
                totalSyncs: 0,
              });
            }
          }
          return [{}];
        },
      }),
    }),
    update: (table: unknown) => ({
      set: (v: Record<string, unknown>) => ({
        where: async (w: unknown) => {
          if (table === accounts) {
            const email = emailParam(w);
            const row = email ? state.accounts.get(email) : undefined;
            if (row) Object.assign(row, v);
          } else if (table === messages) {
            // the proton mirror-only writes (updateProtonLabels): one row
            // per (account, id), the set applied in place.
            const email = emailParam(w);
            const ids = new Set(idParams(w));
            for (const row of state.messages.values()) {
              if (row.accountEmail === email && ids.has(row.gmailId)) Object.assign(row, v);
            }
          }
          return [{}];
        },
      }),
    }),
    query: {
      accounts: {
        findFirst: async ({ where }: { where: unknown }) => {
          const email = emailParam(where);
          return email ? state.accounts.get(email) : undefined;
        },
        findMany: async () => [...state.accounts.values()].sort((a, b) => a.email.localeCompare(b.email)),
      },
    },
  } as unknown as Db;

  /** any touch throws AND records itself: syncAccount catches errors,
   *  so a throw alone would hide as a recorded error outcome -- the
   *  flag is what proves the client was never reached at all. */
  const throwing = (name: 'gmail' | 'graph') =>
    new Proxy(
      {},
      {
        get(_t, prop) {
          touched[name] = true;
          throw new Error(`${name} client must never be called for a proton account (touched ${String(prop)})`);
        },
      },
    );
  const gmail = throwing('gmail') as unknown as GmailClient;
  const graph = throwing('graph') as unknown as GraphClient;
  const sync = new SyncEngine(cfg, db, gmail, graph);
  const app = buildApp({ cfg, db, sync, graph });
  return { state, touched, db, sync, app, where: () => capturedWhere };
}

/** serialize a drizzle SQL object the way mail-search.test.ts does. */
function sqlText(s: unknown): string {
  const chunks = (s as { queryChunks?: unknown[] } | null | undefined)?.queryChunks ?? [];
  return chunks
    .map((c) => {
      if (typeof c === 'string') return c;
      if (c && typeof c === 'object' && 'value' in c) return String((c as { value: unknown }).value);
      if (c && typeof c === 'object' && 'queryChunks' in c) return sqlText(c);
      return String(c);
    })
    .join('');
}

function seedProtonAccount(f: ReturnType<typeof buildFake>, email = PROTON): void {
  f.state.accounts.set(email, accountRow(email, 'proton', null));
}

function seedMessage(
  f: ReturnType<typeof buildFake>,
  overrides: Partial<FakeMessage> & { gmailId: string },
): void {
  const row: FakeMessage = {
    accountEmail: PROTON,
    threadId: overrides.gmailId,
    internalDate: 1_800_000_000_000,
    fromAddr: 'sender@example',
    fromName: 'Sender',
    toAddr: PROTON,
    subject: 'hello',
    snippet: 'hi',
    labelIds: ['INBOX'],
    hasAttachment: false,
    bodyText: null,
    bodyHtml: null,
    bodyFetchedAt: null,
    ...overrides,
  };
  f.state.messages.set(`${row.accountEmail}:${row.gmailId}`, row);
}

/* --- envelope mapping ------------------------------------------------- */

test('toProtonRow maps the proton shape onto the mirror row', () => {
  const row = toProtonRow({
    id: 'p-1',
    conversationId: 'c-9',
    date: 1_791_234_567_890,
    from: 'Ada Lovelace <ada@example>',
    to: 'me@proton',
    subject: 'notes',
    snippet: 'first lines',
    labels: ['INBOX', 'UNREAD'],
    hasAttachment: true,
    bodyText: 'plain',
    bodyHtml: '<p>rich</p>',
  });
  assert.equal(row.gmailId, 'p-1');
  assert.equal(row.threadId, 'c-9');
  assert.equal(row.internalDate, 1_791_234_567_890);
  assert.equal(row.fromAddr, 'ada@example');
  assert.equal(row.fromName, 'Ada Lovelace');
  assert.equal(row.toAddr, 'me@proton');
  assert.equal(row.subject, 'notes');
  assert.equal(row.snippet, 'first lines');
  assert.deepEqual(row.labelIds, ['INBOX', 'UNREAD']);
  assert.equal(row.hasAttachment, true);
  assert.equal(row.bodyText, 'plain');
  assert.equal(row.bodyHtml, '<p>rich</p>');
});

test('toProtonRow defaults thread to the id and labels to INBOX', () => {
  const row = toProtonRow({ id: 'p-2', date: 1_791_234_567_890 });
  assert.equal(row.threadId, 'p-2');
  assert.deepEqual(row.labelIds, ['INBOX']);
  assert.equal(row.hasAttachment, false);
  assert.equal(row.bodyText, null);
  assert.equal(row.bodyHtml, null);
  assert.equal(row.fromAddr, '');
});

test('toProtonRow uppercases, trims and dedupes labels', () => {
  const row = toProtonRow({ id: 'p-3', date: 1_791_234_567_890, labels: ['inbox', ' unread ', 'INBOX', 'starred', ''] });
  assert.deepEqual(row.labelIds, ['INBOX', 'UNREAD', 'STARRED']);
});

test('toProtonRow translates proton numeric folder ids to gmail names', () => {
  // the exact shape proton-cli sent on 2026-11-16: every row carried
  // ['0','5','15','24'] and the inbox tab showed none of them, because
  // the numerics were stored verbatim.
  const row = toProtonRow({ id: 'p-4', date: 1_791_234_567_890, labels: ['0', '5', '15', '24'] });
  assert.deepEqual(row.labelIds, ['INBOX']);
});

test('toProtonRow maps sent, trash and spam ids', () => {
  assert.deepEqual(toProtonRow({ id: 'p-5', date: 1_791_234_567_890, labels: ['2'] }).labelIds, ['SENT']);
  assert.deepEqual(toProtonRow({ id: 'p-6', date: 1_791_234_567_890, labels: ['3'] }).labelIds, ['TRASH']);
  assert.deepEqual(toProtonRow({ id: 'p-7', date: 1_791_234_567_890, labels: ['4'] }).labelIds, ['SPAM']);
});

test('toProtonRow keeps archive-only mail out of the inbox', () => {
  // '6' drops away and the empty list stays empty -- no INBOX default
  // here, or archived mail would resurrect into the inbox tab.
  const row = toProtonRow({ id: 'p-8', date: 1_791_234_567_890, labels: ['6'] });
  assert.deepEqual(row.labelIds, []);
});

/* --- validation: loud, naming the problem ----------------------------- */

test('validateProtonIngestBody normalizes the account and passes a good batch', () => {
  const out = validateProtonIngestBody({
    account: '  P1@example ',
    messages: [{ id: 'm1', date: 1_791_234_567_890 }],
  });
  assert.equal(out.account, 'p1@example');
  assert.equal(out.messages.length, 1);
});

test('validateProtonIngestBody rejects a non-object body and a missing account', () => {
  assert.throws(() => validateProtonIngestBody(null), /must be a JSON object/);
  assert.throws(() => validateProtonIngestBody({ messages: [] }), /account is required/);
  assert.throws(() => validateProtonIngestBody({ account: 'not-an-email', messages: [] }), /not an email address/);
  assert.throws(() => validateProtonIngestBody({ account: PROTON }), /messages must be an array/);
});

test('validateProtonIngestBody rejects a message without an id, or a repeated id', () => {
  assert.throws(
    () => validateProtonIngestBody({ account: PROTON, messages: [{ date: 1_791_234_567_890 }] }),
    /messages\[0\] has no id/,
  );
  assert.throws(
    () =>
      validateProtonIngestBody({
        account: PROTON,
        messages: [
          { id: 'dup', date: 1_791_234_567_890 },
          { id: 'dup', date: 1_791_234_567_891 },
        ],
      }),
    /repeats id "dup" already seen at messages\[0\]/,
  );
});

test('validateProtonIngestBody rejects a bad date -- and a seconds epoch', () => {
  const bad = (date: unknown, pattern: RegExp) =>
    assert.throws(() => validateProtonIngestBody({ account: PROTON, messages: [{ id: 'm1', date }] }), pattern);
  bad('2026-11-16', /no numeric date/);
  bad(undefined, /no numeric date/);
  bad(0, /must be positive/);
  bad(1_700_000_000, /looks like a seconds epoch -- send milliseconds/);
});

test('validateProtonIngestBody rejects wrongly typed optional fields', () => {
  const one = (msg: Record<string, unknown>, pattern: RegExp) =>
    assert.throws(() => validateProtonIngestBody({ account: PROTON, messages: [{ id: 'm1', date: 1_791_234_567_890, ...msg }] }), pattern);
  one({ labels: 'INBOX' }, /labels must be an array of strings/);
  one({ labels: ['INBOX', 7] }, /labels must be an array of strings/);
  one({ hasAttachment: 'yes' }, /hasAttachment must be a boolean/);
  one({ bodyText: 42 }, /bodyText must be a string or null/);
  one({ subject: 42 }, /subject must be a string/);
});

test('validateProtonIngestBody rejects a batch over the cap', () => {
  const messages = Array.from({ length: MAX_PROTON_INGEST_BATCH + 1 }, (_, i) => ({
    id: `m${i}`,
    date: 1_791_234_567_890,
  }));
  assert.throws(
    () => validateProtonIngestBody({ account: PROTON, messages }),
    new RegExp(`over the ${MAX_PROTON_INGEST_BATCH} cap`),
  );
});

test('validateProtonSeedBody lowercases, trims and dedupes; rejects bad input', () => {
  assert.deepEqual(validateProtonSeedBody({ emails: [' A@example ', 'a@example', 'b@example'] }), [
    'a@example',
    'b@example',
  ]);
  assert.throws(() => validateProtonSeedBody(null), /must be a JSON object/);
  assert.throws(() => validateProtonSeedBody({}), /emails must be an array/);
  assert.throws(() => validateProtonSeedBody({ emails: [] }), /must not be empty/);
  assert.throws(() => validateProtonSeedBody({ emails: ['ok@example', 42] }), /emails\[1\] is not an email address/);
  assert.throws(() => validateProtonSeedBody({ emails: ['no-at-sign'] }), /is not an email address/);
});

/* --- POST /api/proton/ingest ------------------------------------------- */

test('ingest without a bearer, or with the wrong one, is 401', async () => {
  const f = buildFake();
  const body = { account: PROTON, messages: [] };
  const noAuth = await f.app.request('/api/proton/ingest', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal(noAuth.status, 401);
  const wrong = await f.app.request('/api/proton/ingest', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer nope' },
    body: JSON.stringify(body),
  });
  assert.equal(wrong.status, 401);
});

test('ingest lands the batch, auto-creates the proton account, and counts inserts', async () => {
  const f = buildFake();
  const res = await f.app.request('/api/proton/ingest', {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json' },
    body: JSON.stringify({
      account: PROTON,
      messages: [
        { id: 'p-1', conversationId: 'c-1', date: 1_791_234_567_890, from: 'Ada <ada@example>', subject: 'one', labels: ['INBOX'], bodyText: 'hello' },
        { id: 'p-2', date: 1_791_234_567_891, from: 'bob@example', subject: 'two' },
      ],
    }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, account: PROTON, received: 2, inserted: 2, duplicates: 0 });
  const acct = f.state.accounts.get(PROTON);
  assert.ok(acct, 'the account row was auto-created');
  assert.equal(acct.provider, 'proton');
  assert.equal(acct.refreshTokenEnc, null, 'a proton row carries no refresh token');
  const syncRow = f.state.syncState.get(PROTON);
  assert.ok(syncRow, 'the sync_state row was auto-created');
  assert.equal(syncRow.lastOutcome, 'ingest');
  const withBody = f.state.messages.get(`${PROTON}:p-1`);
  assert.ok(withBody?.bodyFetchedAt, 'a batch that carries a body stamps body_fetched_at');
  assert.equal(withBody?.bodyText, 'hello');
  assert.equal(withBody?.threadId, 'c-1');
  const withoutBody = f.state.messages.get(`${PROTON}:p-2`);
  assert.equal(withoutBody?.bodyFetchedAt, null, 'a metadata-only row stays unfetched');
  assert.deepEqual(withoutBody?.labelIds, ['INBOX']);
  assert.deepEqual(f.touched, { gmail: false, graph: false }, 'no provider client was touched');
});

test('re-ingest counts duplicates, and a metadata-only re-ingest keeps the stored body', async () => {
  const f = buildFake();
  const post = (messages: unknown[]) =>
    f.app.request('/api/proton/ingest', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ account: PROTON, messages }),
    });
  const first = await post([{ id: 'p-1', date: 1_791_234_567_890, subject: 'one', bodyText: 'hello', bodyHtml: '<p>hello</p>' }]);
  assert.deepEqual(await first.json(), { ok: true, account: PROTON, received: 1, inserted: 1, duplicates: 0 });
  const second = await post([{ id: 'p-1', date: 1_791_234_567_890, subject: 'one (edited)' }]);
  assert.equal(second.status, 200);
  assert.deepEqual(await second.json(), { ok: true, account: PROTON, received: 1, inserted: 0, duplicates: 1 });
  const row = f.state.messages.get(`${PROTON}:p-1`);
  assert.equal(row?.subject, 'one (edited)', 'metadata refreshes on re-ingest');
  assert.equal(row?.bodyText, 'hello', 'the cached body survives a metadata-only re-ingest');
  assert.equal(row?.bodyHtml, '<p>hello</p>');
  assert.ok(row?.bodyFetchedAt, 'body_fetched_at survives too');
});

test('ingest with an invalid body is a loud 400 and stores nothing', async () => {
  const f = buildFake();
  const res = await f.app.request('/api/proton/ingest', {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json' },
    body: JSON.stringify({ account: PROTON, messages: [{ id: 'p-1', date: 'not-a-date' }] }),
  });
  assert.equal(res.status, 400);
  const body = (await res.json()) as { error: string };
  assert.match(body.error, /no numeric date/);
  assert.equal(f.state.accounts.size, 0, 'a rejected batch creates no account row');
  assert.equal(f.state.messages.size, 0);
});

test('ingest into an address enrolled as gmail is a loud 400, not an overwrite', async () => {
  const f = buildFake();
  f.state.accounts.set(GMAIL, accountRow(GMAIL, 'gmail', encryptToken('rt-1', KEY)));
  const res = await f.app.request('/api/proton/ingest', {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json' },
    body: JSON.stringify({ account: GMAIL, messages: [{ id: 'p-1', date: 1_791_234_567_890 }] }),
  });
  assert.equal(res.status, 400);
  const body = (await res.json()) as { error: string };
  assert.match(body.error, /enrolled as gmail, not proton/);
  assert.equal(f.state.messages.size, 0);
  assert.equal(f.state.accounts.get(GMAIL)?.provider, 'gmail');
});

/* --- POST /api/proton/seed --------------------------------------------- */

test('seed creates proton rows and is idempotent on re-seed', async () => {
  const f = buildFake();
  const post = (emails: unknown) =>
    f.app.request('/api/proton/seed', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ emails }),
    });
  const first = await post([PROTON, 'p2@example']);
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), {
    ok: true,
    seeded: 2,
    existing: 0,
    created: [PROTON, 'p2@example'],
    existingAccounts: [],
  });
  assert.equal(f.state.accounts.get(PROTON)?.provider, 'proton');
  assert.equal(f.state.accounts.get(PROTON)?.refreshTokenEnc, null);
  assert.ok(f.state.syncState.get(PROTON), 'seed creates the sync_state row');
  const second = await post([PROTON, 'p2@example']);
  assert.deepEqual(await second.json(), {
    ok: true,
    seeded: 0,
    existing: 2,
    created: [],
    existingAccounts: [PROTON, 'p2@example'],
  });
});

test('seed without auth is 401, with a bad body is 400, on a gmail address is 400', async () => {
  const f = buildFake();
  const noAuth = await f.app.request('/api/proton/seed', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ emails: [PROTON] }),
  });
  assert.equal(noAuth.status, 401);
  const bad = await f.app.request('/api/proton/seed', {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json' },
    body: JSON.stringify({ emails: [] }),
  });
  assert.equal(bad.status, 400);
  assert.match(((await bad.json()) as { error: string }).error, /must not be empty/);
  f.state.accounts.set(GMAIL, accountRow(GMAIL, 'gmail', encryptToken('rt-1', KEY)));
  const conflict = await f.app.request('/api/proton/seed', {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json' },
    body: JSON.stringify({ emails: [GMAIL] }),
  });
  assert.equal(conflict.status, 400);
  assert.match(((await conflict.json()) as { error: string }).error, /enrolled as gmail, not proton/);
});

/* --- proton rows in the read api --------------------------------------- */

test('/api/accounts includes proton rows', async () => {
  const f = buildFake();
  f.state.accounts.set(GMAIL, accountRow(GMAIL, 'gmail', encryptToken('rt-1', KEY)));
  seedProtonAccount(f);
  const res = await f.app.request('/api/accounts', { headers: AUTH });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { accounts: { email: string; provider: string }[] };
  const proton = body.accounts.find((a) => a.email === PROTON);
  assert.ok(proton, 'the proton row is listed');
  assert.equal(proton.provider, 'proton');
  assert.equal(body.accounts.length, 2);
});

test('/api/mail includes proton rows and its WHERE never filters by provider', async () => {
  const f = buildFake();
  seedProtonAccount(f);
  seedMessage(f, { gmailId: 'p-1', subject: 'proton mail' });
  const res = await f.app.request('/api/mail?folder=inbox', { headers: AUTH });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { merged: { id: string; account: string }[] };
  assert.ok(
    body.merged.some((r) => r.id === 'p-1' && r.account === PROTON),
    'the proton row is in the list',
  );
  const sql = sqlText(f.where());
  assert.ok(!sql.toLowerCase().includes('provider'), `no provider filter in the WHERE, got: ${sql}`);
  assert.ok(sql.includes('INBOX'), `the folder filter still applies, got: ${sql}`);
});

/* --- the proof: no provider path ever touches a proton row ------------- */

test('loadAccountGrant refuses a proton row before any decrypt, and decrypts a gmail row', async () => {
  const f = buildFake();
  seedProtonAccount(f);
  f.state.accounts.set(GMAIL, accountRow(GMAIL, 'gmail', encryptToken('rt-secret', KEY)));
  await assert.rejects(loadAccountGrant(f.db, KEY, PROTON), (e: unknown) => {
    assert.match((e as Error).message, /has no oauth refresh token/);
    assert.match((e as Error).message, /proton accounts sync by ingest/);
    return true;
  });
  const grant = await loadAccountGrant(f.db, KEY, GMAIL);
  assert.equal(grant.refreshToken, 'rt-secret');
  assert.equal(grant.msClientId, null);
  await assert.rejects(loadAccountGrant(f.db, KEY, 'nobody@example'), /no enrolled account/);
});

test('syncAccount skips a proton row: no provider call, no error outcome', async () => {
  const f = buildFake();
  seedProtonAccount(f);
  seedMessage(f, { gmailId: 'p-1' });
  await f.sync.syncAccount(PROTON, 'test-sweep');
  assert.deepEqual(f.touched, { gmail: false, graph: false }, 'neither provider client was touched');
  assert.equal(f.state.syncState.has(PROTON), false, 'the skip records no outcome -- ingest owns lastSyncAt');
});

test('sweep over proton-only accounts completes with no provider call', async () => {
  const f = buildFake();
  seedProtonAccount(f);
  seedProtonAccount(f, 'p2@example');
  await f.sync.sweep('test-sweep');
  assert.deepEqual(f.touched, { gmail: false, graph: false });
  assert.equal(f.state.syncState.size, 0);
});

test('/api/message returns the stored proton body without a provider call', async () => {
  const f = buildFake();
  seedProtonAccount(f);
  seedMessage(f, { gmailId: 'p-1', bodyText: 'stored body', bodyHtml: '<p>stored</p>', bodyFetchedAt: new Date() });
  const res = await f.app.request(`/api/message?account=${encodeURIComponent(PROTON)}&id=p-1`, { headers: AUTH });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { ok: boolean; text: string | null; html: string | null };
  assert.equal(body.ok, true);
  assert.equal(body.text, 'stored body');
  assert.equal(body.html, '<p>stored</p>');
  assert.deepEqual(f.touched, { gmail: false, graph: false });
});

test('/api/message for a bodyless proton row is a loud error, never a gmail fetch', async () => {
  const f = buildFake();
  seedProtonAccount(f);
  seedMessage(f, { gmailId: 'p-1' });
  const res = await f.app.request(`/api/message?account=${encodeURIComponent(PROTON)}&id=p-1`, { headers: AUTH });
  assert.equal(res.status, 502);
  const body = (await res.json()) as { ok: boolean; error: string };
  assert.equal(body.ok, false);
  assert.match(body.error, /has no stored body/);
  assert.match(body.error, /re-ingest the message with its body/);
  assert.deepEqual(f.touched, { gmail: false, graph: false }, 'no gmail fetch-on-miss was attempted');
});

/* --- proton writes are mirror-only --------------------------------------
 *  the write side had no proton branch: trash/modify fell through to
 *  the gmail path and died on the null refresh token (measured live
 *  2026-11-16: POST /api/trash on a proton account answered 502). the
 *  engine holds no proton credentials, so these writes just rewrite
 *  the mirrored labels -- the proton mailbox itself is untouched. */

test('trashMessages on a proton account moves the mirror labels to TRASH, no provider call', async () => {
  const f = buildFake();
  seedProtonAccount(f);
  seedMessage(f, { gmailId: 'p-1', labelIds: ['INBOX', 'UNREAD'] });
  const idMap = await f.sync.trashMessages(PROTON, ['p-1']);
  assert.deepEqual(idMap, {}, 'proton ids never change, so the map is empty');
  assert.deepEqual(f.state.messages.get(`${PROTON}:p-1`)?.labelIds, ['UNREAD', 'TRASH']);
  assert.deepEqual(f.touched, { gmail: false, graph: false }, 'no provider client was touched');
});

test('untrashMessages restores INBOX on the mirror row', async () => {
  const f = buildFake();
  seedProtonAccount(f);
  seedMessage(f, { gmailId: 'p-1', labelIds: ['TRASH', 'UNREAD'] });
  await f.sync.untrashMessages(PROTON, ['p-1']);
  assert.deepEqual(f.state.messages.get(`${PROTON}:p-1`)?.labelIds, ['UNREAD', 'INBOX']);
  assert.deepEqual(f.touched, { gmail: false, graph: false });
});

test('modifyMessages applies label add/remove to the mirror row', async () => {
  const f = buildFake();
  seedProtonAccount(f);
  seedMessage(f, { gmailId: 'p-1', labelIds: ['INBOX', 'UNREAD'] });
  await f.sync.modifyMessages(PROTON, ['p-1'], ['starred'], ['UNREAD']);
  assert.deepEqual(f.state.messages.get(`${PROTON}:p-1`)?.labelIds, ['INBOX', 'STARRED']);
  assert.deepEqual(f.touched, { gmail: false, graph: false });
});

test('trashMessages on a proton message missing from the mirror throws loudly', async () => {
  const f = buildFake();
  seedProtonAccount(f);
  await assert.rejects(f.sync.trashMessages(PROTON, ['nope']), /not in the synced mirror/);
  assert.deepEqual(f.touched, { gmail: false, graph: false });
});

test('POST /api/trash on a proton account answers 200 and the row lands in trash', async () => {
  const f = buildFake();
  seedProtonAccount(f);
  seedMessage(f, { gmailId: 'p-1', labelIds: ['INBOX'] });
  const res = await f.app.request('/api/trash', {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json' },
    body: JSON.stringify({ account: PROTON, ids: ['p-1'] }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, account: PROTON, trashed: 1, idMap: {} });
  assert.deepEqual(f.state.messages.get(`${PROTON}:p-1`)?.labelIds, ['TRASH']);
  assert.deepEqual(f.touched, { gmail: false, graph: false });
});
