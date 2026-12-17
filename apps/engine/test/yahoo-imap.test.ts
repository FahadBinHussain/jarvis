import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { AuthenticationFailure, type ImapFlow } from 'imapflow';
import type { EngineConfig } from '../src/config.js';
import { decryptToken, encryptToken } from '../src/crypto.js';
import type { Db } from '../src/db/client.js';
import { accounts, messages, syncState, yahooCredentials } from '../src/db/schema.js';
import type { MessageRow } from '../src/envelope.js';
import type { GmailClient } from '../src/gmail.js';
import type { GraphClient } from '../src/microsoft.js';
import { buildApp } from '../src/server.js';
import { SyncEngine } from '../src/sync.js';
import {
  YAHOO_APP_PASSWORD_LENGTH,
  pickTextParts,
  toYahooRow,
  type YahooBodyStructure,
  type YahooFetchedMessage,
} from '../src/yahoo-envelope.js';
import {
  YAHOO_IMAP_HOST,
  YAHOO_IMAP_PORT,
  YahooCredentialsMissingError,
  YahooImap,
  type YahooStoredCredentials,
} from '../src/yahoo-imap.js';

/**
 * the yahoo reader: the engine logs into imap.mail.yahoo.com with a
 * per-account app password, reads the INBOX over IMAP, and ingests
 * through the same upsert the proton path uses. these tests pin the
 * whole path -- credentials encrypt/restore, the UID cursor
 * (first-run window, incremental search, UIDVALIDITY reset), the
 * envelope mapping + body-part picking, headers-only on download
 * failure, the loud failure modes (missing credentials, auth
 * failure, connect failure, undecryptable password), the
 * already-running guard, strictly sequential syncAll, and the sync
 * route's 202 + background run.
 *
 * the fake db is this file's own in-memory drizzle surface, modeled
 * on test/proton-sidecar.test.ts's (same sqlParams walker), extended
 * with the yahoo_credentials table. the IMAP server is a mock client:
 * each test scripts a mailbox (uidValidity, uidNext, messages with
 * envelopes + structures + downloadable parts), and the mock records
 * every call so the tests can assert the login used the decrypted
 * password, the search range was the cursor + 1, no body fetch ran
 * for a mirrored UID, and the connection was closed. no postgres, no
 * network, no real yahoo -- the throwing provider clients prove no
 * gmail/graph call happens either.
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
const YAHOO = 'y1@example';
const YAHOO2 = 'y2@example';
const GMAIL = 'g1@example';
/** a 16-char fixture app password -- never a real one. */
const APP_PASSWORD = 'abcdefghijklmnop';
const APP_PASSWORD2 = '0123456789abcdef';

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

type FakeMessage = MessageRow & { accountEmail: string; bodyFetchedAt: Date | null; createdAt: Date };

interface FakeSyncState {
  accountEmail: string;
  lastOutcome: string;
  lastError: string | null;
  consecutiveFailures: number;
  totalSyncs: number;
}

interface FakeCredentials {
  accountEmail: string;
  passwordEnc: string;
  lastUid: number | null;
  uidValidity: number | null;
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

/** one scripted mailbox message: the envelope + structure the fetch
 *  returns, and the downloadable parts (part number -> decoded text).
 *  failParts makes download() throw for those parts. */
interface MockMsg {
  uid: number;
  flags?: string[];
  date?: string;
  internalDate?: string;
  subject?: string;
  messageId?: string;
  from?: { name?: string; address?: string }[];
  to?: { name?: string; address?: string }[];
  structure?: YahooBodyStructure;
  parts?: Record<string, string>;
  failParts?: string[];
}

function toFetchObject(m: MockMsg): YahooFetchedMessage {
  return {
    uid: m.uid,
    flags: new Set(m.flags ?? []),
    internalDate: m.internalDate ? new Date(m.internalDate) : undefined,
    envelope: {
      date: m.date,
      subject: m.subject,
      messageId: m.messageId,
      from: m.from,
      to: m.to,
    },
    bodyStructure: m.structure,
  };
}

class MockClient {
  mailbox = { uidValidity: 1, uidNext: 1, exists: 0 };
  messages: MockMsg[] = [];
  connectError: Error | null = null;
  events: string[] = [];
  searchCalls: string[] = [];
  fetchCalls: (string | number[])[] = [];
  downloadCalls: { uid: number; part: string }[] = [];
  loggedOut = false;

  constructor(public email: string) {}

  async connect(): Promise<void> {
    this.events.push(`connect:${this.email}`);
    if (this.connectError) throw this.connectError;
  }

  async logout(): Promise<void> {
    this.events.push(`logout:${this.email}`);
    this.loggedOut = true;
  }

  async mailboxOpen(_path: string): Promise<{ uidValidity: bigint; uidNext: number; exists: number }> {
    return { uidValidity: BigInt(this.mailbox.uidValidity), uidNext: this.mailbox.uidNext, exists: this.mailbox.exists };
  }

  async search(query: { uid?: string }): Promise<number[]> {
    const range = query.uid ?? '1:*';
    this.searchCalls.push(range);
    const m = /^(\d+):\*$/.exec(range);
    const from = m ? Number(m[1]) : 1;
    return this.messages
      .filter((x) => x.uid >= from)
      .map((x) => x.uid)
      .sort((a, b) => a - b);
  }

  async fetchAll(range: string | number[]): Promise<YahooFetchedMessage[]> {
    this.fetchCalls.push(range);
    let uids: number[];
    if (typeof range === 'string') {
      const m = /^(\d+):\*$/.exec(range);
      const from = m ? Number(m[1]) : 1;
      uids = this.messages.filter((x) => x.uid >= from).map((x) => x.uid);
    } else {
      uids = range;
    }
    return this.messages
      .filter((x) => uids.includes(x.uid))
      .sort((a, b) => a.uid - b.uid)
      .map(toFetchObject);
  }

  async download(uid: number, part: string): Promise<{ content?: Readable }> {
    this.downloadCalls.push({ uid, part });
    const msg = this.messages.find((x) => x.uid === uid);
    if (!msg) return {};
    if (msg.failParts?.includes(part)) throw new Error(`mock download boom for part ${part}`);
    const text = msg.parts?.[part];
    if (text === undefined) return {};
    return { content: Readable.from([Buffer.from(text, 'utf8')]) };
  }
}

function buildFake() {
  const state = {
    accounts: new Map<string, FakeAccount>(),
    messages: new Map<string, FakeMessage>(),
    syncState: new Map<string, FakeSyncState>(),
    credentials: new Map<string, FakeCredentials>(),
  };
  const touched = { gmail: false, graph: false };
  const created: { email: string; appPassword: string }[] = [];
  const clients = new Map<string, MockClient>();
  const sleeps: number[] = [];
  const events: string[] = [];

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
        return chain;
      },
      orderBy: () => chain,
      limit: (n: unknown) => {
        // full-row select (mirror-only writes): filter by the account
        // + ids when the where names them, newest first, then limit.
        const rows = [...state.messages.values()].sort((a, b) => b.internalDate - a.internalDate);
        const email = emailParam(whereClause);
        const ids = new Set(idParams(whereClause));
        const found = rows.filter(
          (r) => (!email || r.accountEmail === email) && (ids.size === 0 || ids.has(r.gmailId)),
        );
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
                createdAt: new Date(),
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
          } else if (table === yahooCredentials) {
            const key = v['accountEmail'] as string;
            const prev = state.credentials.get(key);
            if (prev) applySet(prev as unknown as Record<string, unknown>, set);
            else {
              state.credentials.set(key, {
                accountEmail: key,
                passwordEnc: v['passwordEnc'] as string,
                lastUid: null,
                uidValidity: null,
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
            const email = emailParam(w);
            const ids = new Set(idParams(w));
            for (const row of state.messages.values()) {
              if (row.accountEmail === email && ids.has(row.gmailId)) Object.assign(row, v);
            }
          } else if (table === yahooCredentials) {
            const email = emailParam(w);
            const row = email ? state.credentials.get(email) : undefined;
            if (row) Object.assign(row, v);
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
      yahooCredentials: {
        findFirst: async ({ where }: { where: unknown }) => {
          const email = emailParam(where);
          return email ? state.credentials.get(email) : undefined;
        },
      },
    },
  } as unknown as Db;

  const throwing = (name: 'gmail' | 'graph') =>
    new Proxy(
      {},
      {
        get(_t, prop) {
          touched[name] = true;
          throw new Error(`${name} client must never be called for a yahoo account (touched ${String(prop)})`);
        },
      },
    );
  const gmail = throwing('gmail') as unknown as GmailClient;
  const graph = throwing('graph') as unknown as GraphClient;
  const sync = new SyncEngine(cfg, db, gmail, graph);
  const clientFor = (email: string): MockClient => {
    let c = clients.get(email);
    if (!c) {
      c = new MockClient(email);
      // share the event log so syncAll ordering asserts across accounts.
      c.events = events;
      clients.set(email, c);
    }
    return c;
  };
  const reader = new YahooImap({
    cfg,
    db,
    sync,
    createClient: (email, appPassword) => {
      created.push({ email, appPassword });
      return clientFor(email) as unknown as ImapFlow;
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  const app = buildApp({ cfg, db, sync, graph, yahoo: reader });
  return { state, touched, created, clients, sleeps, events, db, sync, reader, app, clientFor };
}

function seedYahooAccount(f: ReturnType<typeof buildFake>, email = YAHOO): void {
  f.state.accounts.set(email, accountRow(email, 'yahoo', null));
}

async function seedCredentials(
  f: ReturnType<typeof buildFake>,
  email = YAHOO,
  password = APP_PASSWORD,
  cursor?: { lastUid: number | null; uidValidity: number | null },
): Promise<void> {
  await f.reader.saveCredentials(email, password);
  if (cursor) {
    const row = f.state.credentials.get(email);
    if (row) Object.assign(row, cursor);
  }
}

/** a plain single-part text message: no part numbers on the root. */
function textMessage(overrides: Partial<MockMsg> & { uid: number }): MockMsg {
  const uid = overrides.uid;
  return {
    flags: [],
    date: 'Mon, 16 Nov 2026 07:00:00 +0000',
    internalDate: '2026-11-16T07:00:00.000Z',
    subject: `subject ${uid}`,
    messageId: `<msg-${uid}@example>`,
    from: [{ name: 'Ada', address: 'ada@example' }],
    to: [{ address: YAHOO }],
    structure: { type: 'text/plain' },
    parts: { '1': `body of message ${uid}` },
    ...overrides,
  };
}

/** a multipart/alternative message: text + html leaves. */
function altMessage(uid: number): MockMsg {
  return {
    uid,
    flags: [],
    date: 'Mon, 16 Nov 2026 08:00:00 +0000',
    internalDate: '2026-11-16T08:00:00.000Z',
    subject: `alt ${uid}`,
    messageId: `<alt-${uid}@example>`,
    from: [{ name: 'Bob', address: 'bob@example' }],
    to: [{ address: YAHOO }],
    structure: {
      type: 'multipart/alternative',
      childNodes: [
        { part: '1', type: 'text/plain' },
        { part: '2', type: 'text/html' },
      ],
    },
    parts: { '1': `plain ${uid}`, '2': `<p>html ${uid}</p>` },
  };
}

function seedMailbox(f: ReturnType<typeof buildFake>, email: string, msgs: MockMsg[], uidValidity = 1): void {
  const c = f.clientFor(email);
  c.messages = msgs;
  c.mailbox.exists = msgs.length;
  c.mailbox.uidNext = msgs.length > 0 ? Math.max(...msgs.map((m) => m.uid)) + 1 : 1;
  c.mailbox.uidValidity = uidValidity;
}

/* --- pure mapping -------------------------------------------------------- */

test('pickTextParts: single-part root has no number, so its body is part 1', () => {
  const out = pickTextParts({ type: 'text/plain' });
  assert.deepEqual(out, { textPart: '1', htmlPart: null, hasAttachment: false });
});

test('pickTextParts: multipart/alternative picks first text + first html, attachments flagged', () => {
  const out = pickTextParts({
    type: 'multipart/mixed',
    childNodes: [
      {
        type: 'multipart/alternative',
        part: '1',
        childNodes: [
          { part: '1.1', type: 'text/plain' },
          { part: '1.2', type: 'text/html' },
        ],
      },
      { part: '2', type: 'application/pdf', disposition: 'attachment', dispositionParameters: { filename: 'a.pdf' } },
      { part: '3', type: 'image/png', disposition: 'attachment' },
    ],
  });
  assert.deepEqual(out, { textPart: '1.1', htmlPart: '1.2', hasAttachment: true });
});

test('pickTextParts: message/rfc822 is an attachment, never descended into', () => {
  const out = pickTextParts({
    type: 'multipart/mixed',
    childNodes: [
      { part: '1', type: 'text/plain' },
      {
        part: '2',
        type: 'message/rfc822',
        childNodes: [{ part: '2', type: 'text/plain' }],
      },
    ],
  });
  assert.deepEqual(out, { textPart: '1', htmlPart: null, hasAttachment: true });
});

test('pickTextParts: text/calendar is not body text', () => {
  const out = pickTextParts({
    type: 'multipart/mixed',
    childNodes: [
      { part: '1', type: 'text/plain' },
      { part: '2', type: 'text/calendar' },
    ],
  });
  assert.deepEqual(out, { textPart: '1', htmlPart: null, hasAttachment: true });
});

test('toYahooRow maps the envelope, flags, and bodies into a mirror row', () => {
  const msg: YahooFetchedMessage = {
    uid: 42,
    flags: new Set<string>(),
    internalDate: new Date('2026-11-16T07:00:00.000Z'),
    envelope: {
      date: 'Mon, 16 Nov 2026 07:00:00 +0000',
      subject: 'hello',
      messageId: '<m-42@example>',
      from: [{ name: 'Ada', address: 'ada@example' }],
      to: [{ address: 'y1@example' }],
    },
    bodyStructure: { type: 'text/plain' },
  };
  const row = toYahooRow(msg, 7, { text: 'body here', html: null });
  assert.equal(row.gmailId, 'yahoo:7:42');
  assert.equal(row.threadId, '<m-42@example>');
  assert.equal(row.internalDate, Date.parse('2026-11-16T07:00:00.000Z'));
  assert.equal(row.fromAddr, 'ada@example');
  assert.equal(row.fromName, 'Ada');
  assert.equal(row.toAddr, 'y1@example');
  assert.equal(row.subject, 'hello');
  assert.equal(row.snippet, 'body here');
  assert.deepEqual(row.labelIds, ['INBOX', 'UNREAD']);
  assert.equal(row.hasAttachment, false);
  assert.equal(row.bodyText, 'body here');
  assert.equal(row.bodyHtml, null);
});

test('toYahooRow: a \\Seen message has no UNREAD, a missing Message-ID threads on its own id', () => {
  const row = toYahooRow(
    { uid: 1, flags: new Set(['\\Seen']), envelope: { subject: 's' } },
    1,
    { text: null, html: null },
  );
  assert.deepEqual(row.labelIds, ['INBOX']);
  assert.equal(row.threadId, 'yahoo:1:1');
  assert.equal(row.internalDate, 0, 'no date anywhere is 0, never a guessed date');
});

/* --- credentials store ---------------------------------------------------- */

test('saveCredentials encrypts at rest and loadCredentials round-trips, re-seed keeps the cursor', async () => {
  const f = buildFake();
  seedYahooAccount(f);
  await f.reader.saveCredentials(YAHOO, APP_PASSWORD);
  const stored = f.state.credentials.get(YAHOO);
  assert.ok(stored, 'a credentials row was written');
  assert.notEqual(stored.passwordEnc, APP_PASSWORD, 'the stored value is not the plaintext');
  assert.ok(stored.passwordEnc.startsWith('v1.'), 'same v1 AES-256-GCM format as refresh tokens');
  assert.equal(decryptToken(stored.passwordEnc, KEY), APP_PASSWORD);
  const loaded: YahooStoredCredentials | null = await f.reader.loadCredentials(YAHOO);
  assert.deepEqual(loaded, { appPassword: APP_PASSWORD, lastUid: null, uidValidity: null });
  assert.equal(await f.reader.loadCredentials('nobody@example'), null);

  // a cursor + a re-seed: the password rotates, the cursor survives.
  Object.assign(stored, { lastUid: 99, uidValidity: 3 });
  await f.reader.saveCredentials(YAHOO, APP_PASSWORD2);
  const after = f.state.credentials.get(YAHOO);
  assert.equal(decryptToken(after?.passwordEnc as string, KEY), APP_PASSWORD2);
  assert.equal(after?.lastUid, 99, 're-seeding a password must not re-list the mailbox');
  assert.equal(after?.uidValidity, 3);
});

test('saveCredentials refuses an empty password', async () => {
  const f = buildFake();
  seedYahooAccount(f);
  await assert.rejects(f.reader.saveCredentials(YAHOO, ''), /refusing to store an empty yahoo app password/);
  assert.equal(f.state.credentials.size, 0, 'nothing was stored');
});

test('YAHOO_APP_PASSWORD_LENGTH is 16 -- the app-password rule the validator pins', () => {
  assert.equal(YAHOO_APP_PASSWORD_LENGTH, 16);
});

/* --- one account, one run -------------------------------------------------- */

test('syncAccount first run: newest 25, bodies downloaded, rows ingested, cursor advanced, logged out', async () => {
  const f = buildFake();
  seedYahooAccount(f);
  await seedCredentials(f);
  seedMailbox(f, YAHOO, [textMessage({ uid: 101, flags: [] }), altMessage(102), textMessage({ uid: 103, flags: ['\\Seen'] })]);

  const res = await f.reader.syncAccount(YAHOO);
  assert.equal(res.skipped, false);
  assert.equal(res.listed, 3);
  assert.equal(res.inserted, 3);
  assert.equal(res.duplicates, 0);
  assert.deepEqual(res.headersOnly, []);
  assert.equal(res.validityChanged, false);
  assert.equal(res.error, undefined);

  // the login used the decrypted app password, against yahoo's IMAP host.
  assert.deepEqual(f.created, [{ email: YAHOO, appPassword: APP_PASSWORD }]);
  assert.equal(YAHOO_IMAP_HOST, 'imap.mail.yahoo.com');
  assert.equal(YAHOO_IMAP_PORT, 993);

  const row101 = f.state.messages.get(`${YAHOO}:yahoo:1:101`);
  assert.ok(row101, 'the first message landed under yahoo:<validity>:<uid>');
  assert.equal(row101.subject, 'subject 101');
  assert.equal(row101.fromAddr, 'ada@example');
  assert.equal(row101.fromName, 'Ada');
  assert.deepEqual(row101.labelIds, ['INBOX', 'UNREAD']);
  assert.equal(row101.bodyText, 'body of message 101');
  assert.ok(row101.bodyFetchedAt, 'a body-carrying row stamps body_fetched_at');
  const row102 = f.state.messages.get(`${YAHOO}:yahoo:1:102`);
  assert.equal(row102?.bodyText, 'plain 102');
  assert.equal(row102?.bodyHtml, '<p>html 102</p>');
  const row103 = f.state.messages.get(`${YAHOO}:yahoo:1:103`);
  assert.deepEqual(row103?.labelIds, ['INBOX'], 'a \\Seen message carries no UNREAD');

  // the single-part message downloaded part '1'; the multipart one its leaves.
  const c = f.clientFor(YAHOO);
  assert.deepEqual(
    c.downloadCalls,
    [
      { uid: 101, part: '1' },
      { uid: 102, part: '1' },
      { uid: 102, part: '2' },
      { uid: 103, part: '1' },
    ],
    'one download per body part, nothing else',
  );
  assert.equal(c.loggedOut, true, 'the connection is closed after the run');
  const creds = f.state.credentials.get(YAHOO);
  assert.equal(creds?.lastUid, 103, 'the cursor advanced to the highest fetched UID');
  assert.equal(creds?.uidValidity, 1);
  assert.equal(f.state.syncState.get(YAHOO)?.lastOutcome, 'ingest');
  assert.deepEqual(f.touched, { gmail: false, graph: false }, 'no provider client was touched');
});

test('syncAccount skips known UIDs: the search starts above the cursor, the second run fetches nothing new', async () => {
  const f = buildFake();
  seedYahooAccount(f);
  await seedCredentials(f, YAHOO, APP_PASSWORD, { lastUid: 100, uidValidity: 1 });
  seedMailbox(f, YAHOO, [textMessage({ uid: 100 }), textMessage({ uid: 101 }), textMessage({ uid: 102 })]);

  const res = await f.reader.syncAccount(YAHOO);
  assert.equal(res.listed, 2, 'only UIDs above the cursor');
  assert.equal(res.inserted, 2);
  assert.equal(f.state.messages.has(`${YAHOO}:yahoo:1:100`), false, 'the mirrored UID was never fetched');
  const c = f.clientFor(YAHOO);
  assert.deepEqual(c.searchCalls, ['101:*'], 'the search range is cursor + 1');
  assert.deepEqual(c.fetchCalls, [[101, 102]], 'only the new UIDs were fetched');
  assert.equal(f.state.credentials.get(YAHOO)?.lastUid, 102);

  // second run: nothing above the cursor, still an ok outcome.
  c.searchCalls = [];
  c.fetchCalls = [];
  const again = await f.reader.syncAccount(YAHOO);
  assert.equal(again.listed, 0);
  assert.equal(again.inserted, 0);
  assert.equal(again.error, undefined);
  assert.deepEqual(c.searchCalls, ['103:*']);
  assert.deepEqual(c.fetchCalls, [], 'no fetch ran with no new UIDs');
  assert.equal(f.state.syncState.get(YAHOO)?.lastOutcome, 'ok');
});

test('syncAccount on an empty inbox is ok, and stores the validity for the next run', async () => {
  const f = buildFake();
  seedYahooAccount(f);
  await seedCredentials(f);
  seedMailbox(f, YAHOO, [], 9);
  const res = await f.reader.syncAccount(YAHOO);
  assert.equal(res.listed, 0);
  assert.equal(res.error, undefined);
  assert.equal(f.state.syncState.get(YAHOO)?.lastOutcome, 'ok');
  assert.equal(f.state.credentials.get(YAHOO)?.uidValidity, 9);
  assert.equal(f.state.credentials.get(YAHOO)?.lastUid, null);
  assert.equal(f.clientFor(YAHOO).loggedOut, true);
});

test('syncAccount with no stored credentials fails loudly naming the credentials endpoint', async () => {
  const f = buildFake();
  seedYahooAccount(f);
  const res = await f.reader.syncAccount(YAHOO);
  assert.match(res.error ?? '', /no yahoo app password stored/);
  assert.match(res.error ?? '', /POST \/api\/yahoo\/credentials/);
  assert.equal(f.created.length, 0, 'no IMAP client was created without credentials');
  assert.equal(f.state.syncState.get(YAHOO)?.lastOutcome, 'error');
  assert.match(f.state.syncState.get(YAHOO)?.lastError ?? '', /no yahoo app password stored/);
  assert.match(f.state.accounts.get(YAHOO)?.lastSyncError ?? '', /no yahoo app password stored/);
});

test('syncAccount on auth failure names the re-creation page and does not retry', async () => {
  const f = buildFake();
  seedYahooAccount(f);
  await seedCredentials(f);
  const c = f.clientFor(YAHOO);
  c.connectError = new AuthenticationFailure('Authentication failed');
  const res = await f.reader.syncAccount(YAHOO);
  assert.match(res.error ?? '', /yahoo auth failed/);
  assert.match(res.error ?? '', /login\.yahoo\.com\/account\/security/);
  assert.match(res.error ?? '', /no retry loop/);
  assert.equal(c.events.filter((e) => e.startsWith('connect:')).length, 1, 'one login attempt, no retry loop');
  assert.equal(f.state.syncState.get(YAHOO)?.lastOutcome, 'error');
  assert.match(f.state.accounts.get(YAHOO)?.lastSyncError ?? '', /yahoo auth failed/);
});

test('syncAccount on a non-auth connect failure says transient and retries next run', async () => {
  const f = buildFake();
  seedYahooAccount(f);
  await seedCredentials(f);
  f.clientFor(YAHOO).connectError = new Error('connect ECONNREFUSED');
  const res = await f.reader.syncAccount(YAHOO);
  assert.match(res.error ?? '', /yahoo connect failed/);
  assert.match(res.error ?? '', /transient/);
  assert.match(res.error ?? '', /next run retries/);
});

test('syncAccount on an undecryptable stored password fails loudly naming re-seed', async () => {
  const f = buildFake();
  seedYahooAccount(f);
  await seedCredentials(f);
  const row = f.state.credentials.get(YAHOO);
  if (row) row.passwordEnc = 'v1.corrupt.corrupt.corrupt';
  const res = await f.reader.syncAccount(YAHOO);
  assert.match(res.error ?? '', /will not decrypt/);
  assert.match(res.error ?? '', /re-seed it with POST \/api\/yahoo\/credentials/);
  assert.equal(f.created.length, 0, 'no login was attempted with a corrupt password');
});

test('syncAccount on a UIDVALIDITY change re-lists from UID 1 and stores the new validity', async () => {
  const f = buildFake();
  seedYahooAccount(f);
  await seedCredentials(f, YAHOO, APP_PASSWORD, { lastUid: 102, uidValidity: 1 });
  // the mailbox was rebuilt: new validity, UIDs reassigned from 1.
  seedMailbox(f, YAHOO, [textMessage({ uid: 1 }), textMessage({ uid: 2 })], 2);
  const res = await f.reader.syncAccount(YAHOO);
  assert.equal(res.validityChanged, true);
  assert.equal(res.listed, 2);
  assert.equal(res.inserted, 2);
  const c = f.clientFor(YAHOO);
  assert.deepEqual(c.searchCalls, ['1:*'], 'the reset re-lists from UID 1');
  assert.ok(f.state.messages.has(`${YAHOO}:yahoo:2:1`), 'the re-listed mail lands under the NEW validity');
  const creds = f.state.credentials.get(YAHOO);
  assert.equal(creds?.uidValidity, 2);
  assert.equal(creds?.lastUid, 2);
});

test('a body that fails to download goes up headers-only, the run still succeeds', async () => {
  const f = buildFake();
  seedYahooAccount(f);
  await seedCredentials(f);
  const bad = textMessage({ uid: 101, failParts: ['1'] });
  seedMailbox(f, YAHOO, [bad, textMessage({ uid: 102 })]);
  const res = await f.reader.syncAccount(YAHOO);
  assert.deepEqual(res.headersOnly, ['yahoo:1:101']);
  assert.equal(res.inserted, 2, 'the headers still land');
  assert.equal(res.error, undefined);
  const row = f.state.messages.get(`${YAHOO}:yahoo:1:101`);
  assert.equal(row?.bodyText, null);
  assert.equal(row?.bodyFetchedAt, null);
  assert.equal(f.state.messages.get(`${YAHOO}:yahoo:1:102`)?.bodyText, 'body of message 102');
});

test('a second concurrent syncAccount for the same account is skipped', async () => {
  const f = buildFake();
  seedYahooAccount(f);
  await seedCredentials(f);
  seedMailbox(f, YAHOO, [textMessage({ uid: 101 })]);
  const c = f.clientFor(YAHOO);
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const origFetch = c.fetchAll.bind(c);
  c.fetchAll = async (...args: [string | number[]]) => {
    await gate;
    return origFetch(...args);
  };
  const first = f.reader.syncAccount(YAHOO);
  await new Promise((r) => setTimeout(r, 10));
  const second = await f.reader.syncAccount(YAHOO);
  assert.equal(second.skipped, true, 'the overlapping run collapses onto the first');
  release();
  const firstRes = await first;
  assert.equal(firstRes.skipped, false);
  assert.equal(c.fetchCalls.length, 1, 'the fetch ran once');
});

/* --- all accounts -------------------------------------------------------- */

test('syncAll runs yahoo accounts strictly sequentially, reports the one without credentials, never touches gmail', async () => {
  const f = buildFake();
  seedYahooAccount(f, YAHOO);
  seedYahooAccount(f, YAHOO2);
  f.state.accounts.set(GMAIL, accountRow(GMAIL, 'gmail', encryptToken('rt-1', KEY)));
  await seedCredentials(f, YAHOO);
  seedMailbox(f, YAHOO, [textMessage({ uid: 5 })]);
  seedMailbox(f, YAHOO2, [textMessage({ uid: 7 })]);

  const results = await f.reader.syncAll();
  assert.equal(results.length, 2, 'both yahoo accounts, not the gmail one');
  const byAccount = new Map(results.map((r) => [r.account, r]));
  assert.equal(byAccount.get(YAHOO)?.error, undefined);
  assert.match(byAccount.get(YAHOO2)?.error ?? '', /no yahoo app password stored/);
  assert.equal(f.state.syncState.get(YAHOO2)?.lastOutcome, 'error');
  // strictly sequential: the first account's connection closed before
  // the second account's client was even created.
  const createdOrder = f.created.map((c) => c.email);
  assert.deepEqual(createdOrder, [YAHOO], 'only the credentialed account got a client');
  assert.deepEqual(
    f.events,
    [`connect:${YAHOO}`, `logout:${YAHOO}`],
    'one connection, opened and closed, before anything else',
  );
  assert.ok(f.sleeps.includes(2000), '2s between accounts');
  assert.deepEqual(f.touched, { gmail: false, graph: false });
});

test('syncAll with two credentialed accounts connects to the second only after the first logged out', async () => {
  const f = buildFake();
  seedYahooAccount(f, YAHOO);
  seedYahooAccount(f, YAHOO2);
  await seedCredentials(f, YAHOO);
  await seedCredentials(f, YAHOO2, APP_PASSWORD2);
  seedMailbox(f, YAHOO, [textMessage({ uid: 5 })]);
  seedMailbox(f, YAHOO2, [textMessage({ uid: 7 })]);
  const results = await f.reader.syncAll();
  assert.equal(results.length, 2);
  assert.equal(results.every((r) => r.error === undefined), true);
  assert.deepEqual(f.events, [
    `connect:${YAHOO}`,
    `logout:${YAHOO}`,
    `connect:${YAHOO2}`,
    `logout:${YAHOO2}`,
  ]);
  // the second account logged in with ITS password, not the first's.
  assert.deepEqual(f.created, [
    { email: YAHOO, appPassword: APP_PASSWORD },
    { email: YAHOO2, appPassword: APP_PASSWORD2 },
  ]);
});

/* --- routes --------------------------------------------------------------- */

test('POST /api/yahoo/sync without auth is 401, unknown account 400, gmail account 400', async () => {
  const f = buildFake();
  seedYahooAccount(f);
  f.state.accounts.set(GMAIL, accountRow(GMAIL, 'gmail', encryptToken('rt-1', KEY)));
  const noAuth = await f.app.request('/api/yahoo/sync', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(noAuth.status, 401);
  const unknown = await f.app.request('/api/yahoo/sync', {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'nobody@example' }),
  });
  assert.equal(unknown.status, 400);
  assert.match(((await unknown.json()) as { error: string }).error, /unknown account/);
  const gmail = await f.app.request('/api/yahoo/sync', {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json' },
    body: JSON.stringify({ email: GMAIL }),
  });
  assert.equal(gmail.status, 400);
  assert.match(((await gmail.json()) as { error: string }).error, /not yahoo -- use POST \/api\/sync/);
});

test('POST /api/yahoo/sync answers 202 immediately and the background run lands the mail', async () => {
  const f = buildFake();
  seedYahooAccount(f);
  await seedCredentials(f);
  seedMailbox(f, YAHOO, [textMessage({ uid: 101 })]);
  const res = await f.app.request('/api/yahoo/sync', {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json' },
    body: JSON.stringify({ email: YAHOO }),
  });
  assert.equal(res.status, 202);
  assert.deepEqual(await res.json(), { ok: true, accepted: YAHOO });
  // the run happens in the background: poll the mirror until it lands.
  for (let i = 0; i < 100 && !f.state.messages.has(`${YAHOO}:yahoo:1:101`); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(f.state.messages.has(`${YAHOO}:yahoo:1:101`), 'the background sync ingested the mail');

  const all = await f.app.request('/api/yahoo/sync', {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(all.status, 202);
  assert.deepEqual(await all.json(), { ok: true, accepted: 'all yahoo accounts' });
});

test('yahoo routes without a reader are a loud 503, not a silent no-op', async () => {
  const f = buildFake();
  const noReader = buildApp({ cfg, db: f.db, sync: f.sync, graph: f.db as unknown as GraphClient });
  const syncRes = await noReader.request('/api/yahoo/sync', {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(syncRes.status, 503);
  assert.match(((await syncRes.json()) as { error: string }).error, /reader is not configured/);
  const credRes = await noReader.request('/api/yahoo/credentials', {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json' },
    body: JSON.stringify({ account: YAHOO, appPassword: APP_PASSWORD }),
  });
  assert.equal(credRes.status, 503);
});

test('YahooCredentialsMissingError names the account and the endpoint', () => {
  const e = new YahooCredentialsMissingError('y1@example');
  assert.match(e.message, /no yahoo app password stored for y1@example/);
  assert.match(e.message, /POST \/api\/yahoo\/credentials/);
});
