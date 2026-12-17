import assert from 'node:assert/strict';
import test from 'node:test';
import type { EngineConfig } from '../src/config.js';
import { decryptToken, encryptToken } from '../src/crypto.js';
import type { Db } from '../src/db/client.js';
import { accounts, messages, syncState, yahooCredentials } from '../src/db/schema.js';
import type { MessageRow } from '../src/envelope.js';
import type { GmailClient } from '../src/gmail.js';
import type { GraphClient } from '../src/microsoft.js';
import { buildApp, loadAccountGrant } from '../src/server.js';
import { SyncEngine } from '../src/sync.js';
import { validateYahooCredentialsBody, validateYahooSeedBody } from '../src/yahoo-envelope.js';
import { YahooImap } from '../src/yahoo-imap.js';

/**
 * the yahoo envelope validators + the yahoo routes + the yahoo
 * branches of the shared paths (mirror-only writes, the sweep skip,
 * the no-oauth-token refusal). the IMAP reader itself is pinned by
 * test/yahoo-imap.test.ts; here the reader is a recording stub for
 * the sync route (the route only has to accept + hand off) and the
 * real class for the credentials route (saveCredentials touches only
 * the db). the fake db is the minimal drizzle surface these paths
 * need -- accounts + sync_state + yahoo_credentials + messages --
 * modeled on test/proton-sidecar.test.ts's walker.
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

function buildFake() {
  const state = {
    accounts: new Map<string, FakeAccount>(),
    messages: new Map<string, FakeMessage>(),
    syncState: new Map<string, FakeSyncState>(),
    credentials: new Map<string, FakeCredentials>(),
  };
  const touched = { gmail: false, graph: false };
  const yahooCalls: { method: string; email?: string }[] = [];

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
  // the real reader for the credentials route (saveCredentials only
  // touches the db); the sync route gets a recording stub instead,
  // so no IMAP runs in this file at all.
  const reader = new YahooImap({ cfg, db, sync });
  const stubYahoo = {
    syncAccount: async (email: string) => {
      yahooCalls.push({ method: 'syncAccount', email });
      return { account: email, skipped: false, listed: 0, inserted: 0, duplicates: 0, headersOnly: [], validityChanged: false };
    },
    syncAll: async () => {
      yahooCalls.push({ method: 'syncAll' });
      return [];
    },
    saveCredentials: (email: string, appPassword: string) => reader.saveCredentials(email, appPassword),
  } as unknown as YahooImap;
  const app = buildApp({ cfg, db, sync, graph, yahoo: stubYahoo });
  return { state, touched, yahooCalls, db, sync, reader, app };
}

function seedYahooAccount(f: ReturnType<typeof buildFake>, email = YAHOO): void {
  f.state.accounts.set(email, accountRow(email, 'yahoo', null));
}

function seedMessage(f: ReturnType<typeof buildFake>, gmailId: string, labelIds: string[] = ['INBOX', 'UNREAD']): void {
  f.state.messages.set(`${YAHOO}:${gmailId}`, {
    accountEmail: YAHOO,
    gmailId,
    threadId: gmailId,
    internalDate: 1_800_000_000_000,
    fromAddr: 'sender@example',
    fromName: 'Sender',
    toAddr: YAHOO,
    subject: 'hello',
    snippet: 'hi',
    labelIds,
    hasAttachment: false,
    bodyText: 'body',
    bodyHtml: null,
    bodyFetchedAt: new Date(),
    createdAt: new Date(),
  });
}

async function post(app: ReturnType<typeof buildFake>['app'], path: string, body: unknown, auth = true) {
  return app.request(path, {
    method: 'POST',
    headers: { ...(auth ? AUTH : {}), 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/* --- validators ----------------------------------------------------------- */

test('validateYahooSeedBody accepts, lowercases, dedupes; rejects bad input loudly', () => {
  assert.deepEqual(validateYahooSeedBody({ emails: [' Y1@example ', 'y2@example', 'y1@example'] }), ['y1@example', 'y2@example']);
  assert.throws(() => validateYahooSeedBody(null), /must be a JSON object/);
  assert.throws(() => validateYahooSeedBody({}), /emails must be an array/);
  assert.throws(() => validateYahooSeedBody({ emails: [] }), /must not be empty/);
  assert.throws(() => validateYahooSeedBody({ emails: ['no-at'] }), /not an email address/);
  assert.throws(() => validateYahooSeedBody({ emails: [42] }), /not an email address/);
});

test('validateYahooCredentialsBody accepts a spaced 16-char password, stripping the spaces', () => {
  const out = validateYahooCredentialsBody({ account: ' Y1@example ', appPassword: 'abcd efgh ijkl mnop' });
  assert.deepEqual(out, { account: 'y1@example', appPassword: 'abcdefghijklmnop' });
  const plain = validateYahooCredentialsBody({ account: YAHOO, appPassword: APP_PASSWORD });
  assert.deepEqual(plain, { account: YAHOO, appPassword: APP_PASSWORD });
});

test('validateYahooCredentialsBody rejects bad accounts and bad passwords, naming the rule', () => {
  assert.throws(() => validateYahooCredentialsBody(null), /must be a JSON object/);
  assert.throws(() => validateYahooCredentialsBody({ appPassword: APP_PASSWORD }), /account is required/);
  assert.throws(() => validateYahooCredentialsBody({ account: 'no-at', appPassword: APP_PASSWORD }), /not an email address/);
  assert.throws(() => validateYahooCredentialsBody({ account: YAHOO }), /appPassword is required/);
  assert.throws(() => validateYahooCredentialsBody({ account: YAHOO, appPassword: '' }), /appPassword is required/);
  assert.throws(
    () => validateYahooCredentialsBody({ account: YAHOO, appPassword: 'short' }),
    /exactly 16 letters\/digits/,
  );
  assert.throws(
    () => validateYahooCredentialsBody({ account: YAHOO, appPassword: 'abcdefghijklmnopq' }),
    /exactly 16 letters\/digits/,
  );
  assert.throws(
    () => validateYahooCredentialsBody({ account: YAHOO, appPassword: 'abcd-efgh-ijkl-mnop' }),
    /exactly 16 letters\/digits/,
  );
});

/* --- seed route ------------------------------------------------------------ */

test('POST /api/yahoo/seed creates yahoo rows, re-seed reports existing, conflict is 400', async () => {
  const f = buildFake();
  const noAuth = await post(f.app, '/api/yahoo/seed', { emails: [YAHOO] }, false);
  assert.equal(noAuth.status, 401);

  const bad = await post(f.app, '/api/yahoo/seed', { emails: ['no-at'] });
  assert.equal(bad.status, 400);
  assert.match(((await bad.json()) as { error: string }).error, /not an email address/);

  const first = await post(f.app, '/api/yahoo/seed', { emails: [YAHOO, YAHOO2] });
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), {
    ok: true,
    seeded: 2,
    existing: 0,
    created: [YAHOO, YAHOO2],
    existingAccounts: [],
  });
  assert.equal(f.state.accounts.get(YAHOO)?.provider, 'yahoo');
  assert.equal(f.state.accounts.get(YAHOO)?.refreshTokenEnc, null, 'a yahoo row carries no oauth token');
  assert.ok(f.state.syncState.has(YAHOO), 'the sync_state row was created too');

  const again = await post(f.app, '/api/yahoo/seed', { emails: [YAHOO] });
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), {
    ok: true,
    seeded: 0,
    existing: 1,
    created: [],
    existingAccounts: [YAHOO],
  });

  f.state.accounts.set(GMAIL, accountRow(GMAIL, 'gmail', encryptToken('rt-1', KEY)));
  const conflict = await post(f.app, '/api/yahoo/seed', { emails: [GMAIL] });
  assert.equal(conflict.status, 400);
  assert.match(((await conflict.json()) as { error: string }).error, /enrolled as gmail, not yahoo/);
});

/* --- credentials route ------------------------------------------------------ */

test('POST /api/yahoo/credentials stores the password encrypted, re-seed replaces it, unseeded is 400', async () => {
  const f = buildFake();
  const noAuth = await post(
    f.app,
    '/api/yahoo/credentials',
    { account: YAHOO, appPassword: APP_PASSWORD },
    false,
  );
  assert.equal(noAuth.status, 401);

  const bad = await post(f.app, '/api/yahoo/credentials', { account: YAHOO, appPassword: 'short' });
  assert.equal(bad.status, 400);
  assert.match(((await bad.json()) as { error: string }).error, /exactly 16 letters\/digits/);

  // the account row must exist first -- no phantom enrollment here.
  const unseeded = await post(f.app, '/api/yahoo/credentials', { account: YAHOO, appPassword: APP_PASSWORD });
  assert.equal(unseeded.status, 400);
  assert.match(((await unseeded.json()) as { error: string }).error, /not enrolled -- seed it first/);

  seedYahooAccount(f);
  const first = await post(f.app, '/api/yahoo/credentials', { account: YAHOO, appPassword: 'abcd efgh ijkl mnop' });
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { ok: true, account: YAHOO, stored: true });
  const stored = f.state.credentials.get(YAHOO);
  assert.ok(stored);
  assert.equal(decryptToken(stored.passwordEnc, KEY), 'abcdefghijklmnop', 'the spaced password was stored stripped');

  const reseed = await post(f.app, '/api/yahoo/credentials', { account: YAHOO, appPassword: '0123456789abcdef' });
  assert.equal(reseed.status, 200);
  assert.equal(decryptToken(f.state.credentials.get(YAHOO)?.passwordEnc as string, KEY), '0123456789abcdef');

  f.state.accounts.set(GMAIL, accountRow(GMAIL, 'gmail', encryptToken('rt-1', KEY)));
  const conflict = await post(f.app, '/api/yahoo/credentials', { account: GMAIL, appPassword: APP_PASSWORD });
  assert.equal(conflict.status, 400);
  assert.match(((await conflict.json()) as { error: string }).error, /enrolled as gmail, not yahoo/);
});

/* --- sync route ------------------------------------------------------------- */

test('POST /api/yahoo/sync hands one account to the reader and all accounts to syncAll, both 202', async () => {
  const f = buildFake();
  seedYahooAccount(f);
  const one = await post(f.app, '/api/yahoo/sync', { email: YAHOO });
  assert.equal(one.status, 202);
  assert.deepEqual(await one.json(), { ok: true, accepted: YAHOO });
  for (let i = 0; i < 100 && f.yahooCalls.length === 0; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.deepEqual(f.yahooCalls, [{ method: 'syncAccount', email: YAHOO }]);

  const all = await post(f.app, '/api/yahoo/sync', {});
  assert.equal(all.status, 202);
  assert.deepEqual(await all.json(), { ok: true, accepted: 'all yahoo accounts' });
  for (let i = 0; i < 100 && f.yahooCalls.length < 2; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.deepEqual(f.yahooCalls[1], { method: 'syncAll' });
});

test('POST /api/yahoo/sync without a reader is a loud 503', async () => {
  const f = buildFake();
  const noReader = buildApp({ cfg, db: f.db, sync: f.sync, graph: f.db as unknown as GraphClient });
  const res = await post(noReader, '/api/yahoo/sync', {});
  assert.equal(res.status, 503);
  assert.match(((await res.json()) as { error: string }).error, /reader is not configured/);
  const cred = await post(noReader, '/api/yahoo/credentials', { account: YAHOO, appPassword: APP_PASSWORD });
  assert.equal(cred.status, 503);
});

/* --- shared paths ----------------------------------------------------------- */

test('loadAccountGrant refuses a yahoo row loudly, naming IMAP -- never a decrypt attempt', async () => {
  const f = buildFake();
  seedYahooAccount(f);
  await assert.rejects(
    loadAccountGrant(f.db, KEY, YAHOO),
    /has no oauth refresh token -- yahoo accounts sync by IMAP with an app password/,
  );
});

test('the engine sweep skips yahoo rows: no outcome recorded, no provider client touched', async () => {
  const f = buildFake();
  seedYahooAccount(f);
  await f.sync.syncAccount(YAHOO, 'catchup');
  assert.equal(f.state.syncState.has(YAHOO), false, 'the sweep records no outcome for yahoo rows');
  assert.deepEqual(f.touched, { gmail: false, graph: false });
});

test('yahoo trash/untrash/modify are mirror-only label rewrites, like proton', async () => {
  const f = buildFake();
  seedYahooAccount(f);
  seedMessage(f, 'yahoo:1:101');
  const idMap = await f.sync.trashMessages(YAHOO, ['yahoo:1:101']);
  assert.deepEqual(idMap, {}, 'yahoo ids never change, so the map is empty');
  assert.deepEqual(f.state.messages.get(`${YAHOO}:yahoo:1:101`)?.labelIds, ['UNREAD', 'TRASH']);
  await f.sync.untrashMessages(YAHOO, ['yahoo:1:101']);
  assert.deepEqual(f.state.messages.get(`${YAHOO}:yahoo:1:101`)?.labelIds, ['UNREAD', 'INBOX']);
  await f.sync.modifyMessages(YAHOO, ['yahoo:1:101'], ['starred'], ['unread']);
  assert.deepEqual(f.state.messages.get(`${YAHOO}:yahoo:1:101`)?.labelIds, ['INBOX', 'STARRED']);
  assert.deepEqual(f.touched, { gmail: false, graph: false }, 'no provider call happened');
});

test('yahoo trash of a message not in the mirror fails loudly, like proton', async () => {
  const f = buildFake();
  seedYahooAccount(f);
  await assert.rejects(
    f.sync.trashMessages(YAHOO, ['yahoo:1:999']),
    /is not in the synced mirror/,
  );
});

test('getMessageBody on a bodyless yahoo row refuses loudly instead of calling gmail', async () => {
  const f = buildFake();
  seedYahooAccount(f);
  seedMessage(f, 'yahoo:1:101');
  const row = f.state.messages.get(`${YAHOO}:yahoo:1:101`);
  if (row) {
    row.bodyText = null;
    row.bodyHtml = null;
    row.bodyFetchedAt = null;
  }
  await assert.rejects(
    f.sync.getMessageBody(YAHOO, 'yahoo:1:101'),
    /has no stored body -- its body download failed during the imap sync, and yahoo has no fetch-on-miss yet/,
  );
  assert.deepEqual(f.touched, { gmail: false, graph: false });
});

test('ingestYahoo upserts like ingestProton: metadata refresh never erases a cached body', async () => {
  const f = buildFake();
  seedYahooAccount(f);
  const row: MessageRow = {
    gmailId: 'yahoo:1:101',
    threadId: 'yahoo:1:101',
    internalDate: 1_800_000_000_000,
    fromAddr: 'ada@example',
    fromName: 'Ada',
    toAddr: YAHOO,
    subject: 'first',
    snippet: 'hi',
    labelIds: ['INBOX', 'UNREAD'],
    hasAttachment: false,
    bodyText: 'cached body',
    bodyHtml: null,
  };
  const first = await f.sync.ingestYahoo(YAHOO, [row]);
  assert.deepEqual(first, { received: 1, inserted: 1, duplicates: 0 });
  const again = await f.sync.ingestYahoo(YAHOO, [{ ...row, subject: 'edited', bodyText: null }]);
  assert.deepEqual(again, { received: 1, inserted: 0, duplicates: 1 });
  const stored = f.state.messages.get(`${YAHOO}:yahoo:1:101`);
  assert.equal(stored?.subject, 'edited', 'metadata refreshed');
  assert.equal(stored?.bodyText, 'cached body', 'the cached body survived the metadata-only re-ingest');
  assert.equal(f.state.syncState.get(YAHOO)?.lastOutcome, 'ingest');
});
