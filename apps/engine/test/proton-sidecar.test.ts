import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import type { EngineConfig } from '../src/config.js';
import { decryptToken, encryptToken } from '../src/crypto.js';
import type { Db } from '../src/db/client.js';
import { accounts, messages, protonSessions, syncState } from '../src/db/schema.js';
import type { MessageRow } from '../src/envelope.js';
import type { GmailClient } from '../src/gmail.js';
import type { GraphClient } from '../src/microsoft.js';
import { validateProtonSessionBody } from '../src/proton-envelope.js';
import {
  PROTON_SIDECAR_PROFILE,
  ProtonCliMissingError,
  ProtonSidecar,
  findVerifyUrl,
  messageDateMs,
  type ProtonCliResult,
  type ProtonCliRunner,
} from '../src/proton-sidecar.js';
import { buildApp } from '../src/server.js';
import { SyncEngine } from '../src/sync.js';

/**
 * the proton sidecar: the engine shells out to proton-cli with a
 * session restored from proton_sessions, lists the inbox, fetches
 * bodies for new ids, and ingests through the same upsert the
 * laptop's POST /api/proton/ingest used. these tests pin the whole
 * path -- session encrypt/restore/rotation, the list + body CLI
 * surface, the mirror-as-cursor, the headers-only + backfill rules,
 * the loud failure modes (dead session, human verification,
 * transient, missing binary), the already-running guard, and both
 * new routes.
 *
 * the fake db is this file's own in-memory drizzle surface, modeled
 * on test/proton.test.ts's (same sqlParams walker), extended with
 * the proton_sessions table and a full-row select the backfill pass
 * needs. the CLI is a stub runner: each test scripts what proton
 * would answer, and the stub records every call (args + env) so the
 * tests can assert the session file was restored 0600, the env
 * carried PROTON_NO_INPUT, and no body fetch ran for a mirrored id.
 * no postgres, no network, no real proton-cli -- the throwing
 * provider clients prove no gmail/graph call happens either.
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
const PROTON2 = 'p2@example';
const GMAIL = 'g1@example';
const SESSION_JSON = JSON.stringify({ uid: 'u-1', accessToken: 'at-1', refreshToken: 'rt-1' });
const SESSION_ROTATED = JSON.stringify({ uid: 'u-1', accessToken: 'at-2', refreshToken: 'rt-2' });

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

interface FakeSession {
  accountEmail: string;
  sessionEnc: string;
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

interface CliCall {
  args: string[];
  env: Record<string, string>;
}

function buildFake() {
  const state = {
    accounts: new Map<string, FakeAccount>(),
    messages: new Map<string, FakeMessage>(),
    syncState: new Map<string, FakeSyncState>(),
    sessions: new Map<string, FakeSession>(),
  };
  const touched = { gmail: false, graph: false };
  const calls: CliCall[] = [];
  let handler: ProtonCliRunner = async () => ({ code: 1, stdout: '', stderr: 'no handler scripted' });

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
        // full-row select (the backfill pass): filter by the account
        // when the where names one, newest first, then the limit.
        const rows = [...state.messages.values()].sort((a, b) => b.internalDate - a.internalDate);
        const email = emailParam(whereClause);
        const found = email ? rows.filter((r) => r.accountEmail === email) : rows;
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
          } else if (table === protonSessions) {
            const key = v['accountEmail'] as string;
            state.sessions.set(key, { accountEmail: key, sessionEnc: v['sessionEnc'] as string });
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
      protonSessions: {
        findFirst: async ({ where }: { where: unknown }) => {
          const email = emailParam(where);
          return email ? state.sessions.get(email) : undefined;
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
          throw new Error(`${name} client must never be called for a proton account (touched ${String(prop)})`);
        },
      },
    );
  const gmail = throwing('gmail') as unknown as GmailClient;
  const graph = throwing('graph') as unknown as GraphClient;
  const sync = new SyncEngine(cfg, db, gmail, graph);
  const runCli: ProtonCliRunner = async (args, env) => {
    calls.push({ args, env });
    return handler(args, env);
  };
  const sidecar = new ProtonSidecar({ cfg, db, sync, runCli, sleep: async () => {} });
  const app = buildApp({ cfg, db, sync, graph, proton: sidecar });
  const setHandler = (h: ProtonCliRunner) => {
    handler = h;
  };
  return { state, touched, calls, db, sync, sidecar, app, setHandler };
}

function seedProtonAccount(f: ReturnType<typeof buildFake>, email = PROTON): void {
  f.state.accounts.set(email, accountRow(email, 'proton', null));
}

async function seedSession(f: ReturnType<typeof buildFake>, email = PROTON, json = SESSION_JSON): Promise<void> {
  await f.sidecar.saveSession(email, json);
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
    createdAt: new Date(),
    ...overrides,
  };
  f.state.messages.set(`${row.accountEmail}:${row.gmailId}`, row);
}

/** one list item, the shape proton-cli sends: snake_case keys, the
 *  date in unix SECONDS under `time`, no recipient field. */
function listItem(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'm-new',
    conversation_id: 'c-1',
    subject: 'fresh mail',
    from_address: 'ada@example',
    from_name: 'Ada',
    time: 1_791_234_567,
    unread: true,
    num_attachments: 0,
    labels: ['0'],
    size: 123,
    ...overrides,
  };
}

function listOut(items: Record<string, unknown>[]): ProtonCliResult {
  return { code: 0, stdout: JSON.stringify({ messages: items, total: items.length }), stderr: '' };
}

/** the session file path inside the temp dir a call ran with. */
function sessionPathOf(call: CliCall): string {
  return join(call.env['XDG_CONFIG_HOME'] as string, 'proton-cli', 'sessions', `${PROTON_SIDECAR_PROFILE}.json`);
}

/* --- small pure helpers ------------------------------------------------ */

test('validateProtonSessionBody accepts an object or a JSON string, and rejects bad input', () => {
  const obj = validateProtonSessionBody({ account: ' P1@example ', session: { uid: 'u-1' } });
  assert.equal(obj.account, 'p1@example');
  assert.equal(obj.sessionJson, JSON.stringify({ uid: 'u-1' }));
  const str = validateProtonSessionBody({ account: PROTON, session: '{"uid":"u-1"}' });
  assert.equal(str.sessionJson, JSON.stringify({ uid: 'u-1' }));
  assert.throws(() => validateProtonSessionBody(null), /must be a JSON object/);
  assert.throws(() => validateProtonSessionBody({ session: {} }), /account is required/);
  assert.throws(() => validateProtonSessionBody({ account: 'no-at', session: {} }), /not an email address/);
  assert.throws(() => validateProtonSessionBody({ account: PROTON }), /session is required/);
  assert.throws(() => validateProtonSessionBody({ account: PROTON, session: '' }), /must not be an empty string/);
  assert.throws(() => validateProtonSessionBody({ account: PROTON, session: 'not json{' }), /not valid JSON/);
  assert.throws(() => validateProtonSessionBody({ account: PROTON, session: [] }), /must be a JSON object/);
  assert.throws(() => validateProtonSessionBody({ account: PROTON, session: 42 }), /must be a JSON object/);
});

test('findVerifyUrl extracts the verify page URL, or null', () => {
  assert.equal(
    findVerifyUrl('human verification required: https://verify.proton.me/v1/abc?token=xyz please solve'),
    'https://verify.proton.me/v1/abc?token=xyz',
  );
  assert.equal(findVerifyUrl('all clear, no url here'), null);
});

test('messageDateMs converts seconds, passes ms through, parses RFC 3339, refuses to guess', () => {
  assert.equal(messageDateMs({ time: 1_791_234_567 }), 1_791_234_567_000);
  assert.equal(messageDateMs({ time: 1_791_234_567_000 }), 1_791_234_567_000);
  assert.equal(messageDateMs({ received_time: '2026-11-16T07:00:00Z' }), Date.parse('2026-11-16T07:00:00Z'));
  assert.equal(messageDateMs({ subject: 'no date here' }), null);
  assert.equal(messageDateMs({ time: 'not a date' }), null);
});

/* --- session store ------------------------------------------------------ */

test('saveSession encrypts at rest and loadSession round-trips the JSON', async () => {
  const f = buildFake();
  seedProtonAccount(f);
  await f.sidecar.saveSession(PROTON, SESSION_JSON);
  const stored = f.state.sessions.get(PROTON);
  assert.ok(stored, 'a session row was written');
  assert.notEqual(stored.sessionEnc, SESSION_JSON, 'the stored value is not the plaintext');
  assert.ok(stored.sessionEnc.startsWith('v1.'), 'same v1 AES-256-GCM format as refresh tokens');
  assert.equal(decryptToken(stored.sessionEnc, KEY), SESSION_JSON);
  assert.equal(await f.sidecar.loadSession(PROTON), SESSION_JSON);
  assert.equal(await f.sidecar.loadSession('nobody@example'), null);
});

test('saveSession refuses empty, non-JSON, and non-object sessions', async () => {
  const f = buildFake();
  seedProtonAccount(f);
  await assert.rejects(f.sidecar.saveSession(PROTON, ''), /refusing to store an empty proton session/);
  await assert.rejects(f.sidecar.saveSession(PROTON, 'not json{'), /not valid JSON/);
  await assert.rejects(f.sidecar.saveSession(PROTON, '[]'), /not a JSON object/);
  assert.equal(f.state.sessions.size, 0, 'nothing was stored');
});

/* --- one account, one run ------------------------------------------------ */

test('syncAccount lists, fetches bodies only for new ids, ingests, and leaves the session alone when unchanged', async () => {
  const f = buildFake();
  seedProtonAccount(f);
  await seedSession(f);
  // already mirrored, WITH a body -- the backfill must skip it too.
  seedMessage(f, { gmailId: 'm-old', bodyText: 'old body', bodyFetchedAt: new Date() });
  let listEnv: Record<string, string> | null = null;
  let sessionMode = -1;
  f.setHandler(async (args, env) => {
    if (args.includes('list')) {
      listEnv = env;
      sessionMode = statSync(sessionPathOf({ args, env })).mode & 0o777;
      const restored = await readFile(sessionPathOf({ args, env }), 'utf8');
      assert.equal(restored, SESSION_JSON, 'the stored session was restored verbatim into the temp profile');
      return listOut([listItem({ id: 'm-new' }), listItem({ id: 'm-old', subject: 'old mail' })]);
    }
    if (args.includes('get')) {
      const id = args[args.indexOf('get') + 1] as string;
      assert.equal(id, 'm-new', 'only the new id gets a body fetch');
      if (args.includes('html')) return { code: 0, stdout: '<p>fresh body</p>', stderr: '' };
      return { code: 0, stdout: 'fresh body', stderr: '' };
    }
    return { code: 1, stdout: '', stderr: `unexpected args: ${args.join(' ')}` };
  });

  const encBefore = f.state.sessions.get(PROTON)?.sessionEnc;
  const res = await f.sidecar.syncAccount(PROTON);
  assert.equal(res.skipped, false);
  assert.equal(res.listed, 2);
  assert.equal(res.inserted, 1);
  assert.equal(res.duplicates, 0);
  assert.deepEqual(res.headersOnly, []);
  assert.equal(res.backfilled, 0);
  assert.equal(res.error, undefined);

  const row = f.state.messages.get(`${PROTON}:m-new`);
  assert.ok(row, 'the new message landed in the mirror');
  assert.equal(row.subject, 'fresh mail');
  assert.equal(row.internalDate, 1_791_234_567_000, 'the seconds epoch became ms');
  assert.equal(row.fromAddr, 'ada@example');
  assert.equal(row.fromName, 'Ada');
  assert.equal(row.toAddr, PROTON, 'no recipient field in list JSON -- the account address is the recipient');
  assert.deepEqual(row.labelIds, ['INBOX'], "proton numeric '0' translated to INBOX");
  assert.equal(row.bodyText, 'fresh body');
  assert.equal(row.bodyHtml, '<p>fresh body</p>');
  assert.ok(row.bodyFetchedAt, 'a body-carrying row stamps body_fetched_at');

  assert.equal(listEnv?.['PROTON_NO_INPUT'], '1', 'the cli never waits on a prompt');
  assert.equal(listEnv?.['PROTON_NO_UPDATE_CHECK'], '1', 'the cli never phones home for an update');
  assert.ok((listEnv?.['HOME'] as string).includes('proton-sidecar-'), 'HOME points at the temp dir');
  assert.ok((listEnv?.['XDG_CONFIG_HOME'] as string).endsWith('.config'), 'XDG_CONFIG_HOME points at the temp config dir');
  // the session file holds the DECRYPTED session, so it must not be
  // world-readable. on POSIX that is the file mode; on windows there are no
  // POSIX mode bits (node's chmod only toggles the read-only flag) and the
  // file inherits the temp dir's ACL - so the mode is asserted where it
  // exists, and the file itself is asserted everywhere.
  if (process.platform === 'win32') {
    assert.ok(sessionMode !== 0, 'the session file exists');
  } else {
    assert.equal(sessionMode, 0o600, 'the restored session file is 0600');
  }
  const listCall = f.calls.find((c) => c.args.includes('list'));
  assert.deepEqual(
    listCall?.args,
    ['--profile', PROTON_SIDECAR_PROFILE, 'mail', 'messages', 'list', '--folder', 'inbox', '--limit', '25', '--output', 'json'],
  );
  const getCalls = f.calls.filter((c) => c.args.includes('get'));
  assert.equal(getCalls.length, 2, 'text + html for the one new id, nothing for the mirrored id');

  assert.equal(f.state.sessions.get(PROTON)?.sessionEnc, encBefore, 'an unchanged session is not re-saved');
  assert.equal(decryptToken(f.state.sessions.get(PROTON)?.sessionEnc as string, KEY), SESSION_JSON);
  assert.equal(f.state.syncState.get(PROTON)?.lastOutcome, 'ingest');
  assert.deepEqual(f.touched, { gmail: false, graph: false }, 'no provider client was touched');
});

test('syncAccount saves the session back when proton-cli rotated it', async () => {
  const f = buildFake();
  seedProtonAccount(f);
  await seedSession(f);
  f.setHandler(async (args, env) => {
    if (args.includes('list')) {
      // the cli rotated its tokens mid-run: the file on disk changed.
      await writeFile(sessionPathOf({ args, env }), SESSION_ROTATED, 'utf8');
      return listOut([]);
    }
    return { code: 1, stdout: '', stderr: 'unexpected call' };
  });
  const res = await f.sidecar.syncAccount(PROTON);
  assert.equal(res.error, undefined);
  assert.equal(decryptToken(f.state.sessions.get(PROTON)?.sessionEnc as string, KEY), SESSION_ROTATED, 'the rotated session was saved back');
  assert.equal(f.state.syncState.get(PROTON)?.lastOutcome, 'ok', 'a run with no new mail still records ok');
});

test('syncAccount with no stored session fails loudly naming the seed endpoint', async () => {
  const f = buildFake();
  seedProtonAccount(f);
  const res = await f.sidecar.syncAccount(PROTON);
  assert.match(res.error ?? '', /no proton session stored/);
  assert.match(res.error ?? '', /POST \/api\/proton\/sessions/);
  assert.equal(f.calls.length, 0, 'the cli never ran without a session');
  assert.equal(f.state.syncState.get(PROTON)?.lastOutcome, 'error');
  assert.match(f.state.syncState.get(PROTON)?.lastError ?? '', /no proton session stored/);
});

test('syncAccount surfaces human verification with the URL and does not re-save the session', async () => {
  const f = buildFake();
  seedProtonAccount(f);
  await seedSession(f);
  const url = 'https://verify.proton.me/v1/abc?token=tok-1';
  f.setHandler(async (args) => {
    if (args.includes('list')) return { code: 1, stdout: '', stderr: `human verification required: ${url}` };
    return { code: 1, stdout: '', stderr: 'unexpected call' };
  });
  const res = await f.sidecar.syncAccount(PROTON);
  assert.equal(res.verifyUrl, url);
  assert.match(res.error ?? '', /human verification required/);
  assert.match(res.error ?? '', /verify\.proton\.me/);
  assert.equal(decryptToken(f.state.sessions.get(PROTON)?.sessionEnc as string, KEY), SESSION_JSON, 'the session is untouched on HV');
  assert.match(f.state.accounts.get(PROTON)?.lastSyncError ?? '', /human verification required/, 'the URL lands in lastSyncError where the shell shows it');
});

test('syncAccount on exit 2 says the session is dead, on exit 5 says transient', async () => {
  const f = buildFake();
  seedProtonAccount(f);
  await seedSession(f);
  f.setHandler(async () => ({ code: 2, stdout: '', stderr: 'session expired' }));
  const dead = await f.sidecar.syncAccount(PROTON);
  assert.match(dead.error ?? '', /session dead for .* exit 2/);
  assert.match(dead.error ?? '', /re-seed the session/);

  const f2 = buildFake();
  seedProtonAccount(f2);
  await seedSession(f2);
  f2.setHandler(async () => ({ code: 5, stdout: '', stderr: 'rate limited' }));
  const transient = await f2.sidecar.syncAccount(PROTON);
  assert.match(transient.error ?? '', /exit 5 \(transient/);
  assert.match(transient.error ?? '', /next run retries/);
});

test('syncAccount on non-JSON list output fails loudly instead of guessing', async () => {
  const f = buildFake();
  seedProtonAccount(f);
  await seedSession(f);
  f.setHandler(async (args) => {
    if (args.includes('list')) return { code: 0, stdout: 'this is not json', stderr: '' };
    return { code: 1, stdout: '', stderr: 'unexpected call' };
  });
  const res = await f.sidecar.syncAccount(PROTON);
  assert.match(res.error ?? '', /returned non-JSON output/);
  assert.match(res.error ?? '', /fix the parser, do not guess/);
});

test('syncAccount on a missing binary fails loudly naming the binary', async () => {
  const f = buildFake();
  seedProtonAccount(f);
  await seedSession(f);
  const missing = new ProtonCliMissingError('proton', 'spawn proton ENOENT');
  f.setHandler(async () => {
    throw missing;
  });
  const res = await f.sidecar.syncAccount(PROTON);
  assert.match(res.error ?? '', /proton-cli not found at "proton"/);
});

test('a body that fails 3 times goes up headers-only, and the get ran exactly 3 times', async () => {
  const f = buildFake();
  seedProtonAccount(f);
  await seedSession(f);
  let gets = 0;
  f.setHandler(async (args) => {
    if (args.includes('list')) return listOut([listItem({ id: 'm-new' })]);
    if (args.includes('get')) {
      gets++;
      return { code: 1, stdout: '', stderr: 'decrypt boom' };
    }
    return { code: 1, stdout: '', stderr: 'unexpected call' };
  });
  const res = await f.sidecar.syncAccount(PROTON);
  assert.deepEqual(res.headersOnly, ['m-new']);
  assert.equal(res.inserted, 1, 'the headers still land');
  assert.equal(gets, 3, 'three attempts, then headers-only');
  const row = f.state.messages.get(`${PROTON}:m-new`);
  assert.equal(row?.bodyText, null);
  assert.equal(row?.bodyFetchedAt, null);
});

test('backfill retries a recent headers-only row and leaves an old one alone', async () => {
  const f = buildFake();
  seedProtonAccount(f);
  await seedSession(f);
  seedMessage(f, { gmailId: 'm-recent', bodyText: null, bodyFetchedAt: null, createdAt: new Date() });
  seedMessage(f, {
    gmailId: 'm-old',
    bodyText: null,
    bodyFetchedAt: null,
    createdAt: new Date(Date.now() - 3 * 24 * 3_600_000),
  });
  const gotIds: string[] = [];
  f.setHandler(async (args) => {
    if (args.includes('list')) return listOut([]);
    if (args.includes('get')) {
      const id = args[args.indexOf('get') + 1] as string;
      gotIds.push(id);
      if (args.includes('html')) return { code: 0, stdout: '<p>backfilled</p>', stderr: '' };
      return { code: 0, stdout: 'backfilled', stderr: '' };
    }
    return { code: 1, stdout: '', stderr: 'unexpected call' };
  });
  const res = await f.sidecar.syncAccount(PROTON);
  assert.equal(res.backfilled, 1);
  assert.deepEqual([...new Set(gotIds)], ['m-recent'], 'only the recent row was retried');
  const row = f.state.messages.get(`${PROTON}:m-recent`);
  assert.equal(row?.bodyText, 'backfilled');
  assert.equal(row?.bodyHtml, '<p>backfilled</p>');
  assert.ok(row?.bodyFetchedAt, 'the backfilled row stamps body_fetched_at');
  assert.equal(f.state.messages.get(`${PROTON}:m-old`)?.bodyText, null, 'the 3-day-old row was left alone');
});

test('a second concurrent syncAccount for the same account is skipped', async () => {
  const f = buildFake();
  seedProtonAccount(f);
  await seedSession(f);
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  f.setHandler(async (args) => {
    if (args.includes('list')) {
      await gate;
      return listOut([]);
    }
    return { code: 1, stdout: '', stderr: 'unexpected call' };
  });
  const first = f.sidecar.syncAccount(PROTON);
  // let the first call reach the gate before the second starts.
  await new Promise((r) => setTimeout(r, 10));
  const second = await f.sidecar.syncAccount(PROTON);
  assert.equal(second.skipped, true, 'the overlapping run collapses onto the first');
  release();
  const firstRes = await first;
  assert.equal(firstRes.skipped, false);
  assert.equal(f.calls.filter((c) => c.args.includes('list')).length, 1, 'the list ran once');
});

/* --- all accounts -------------------------------------------------------- */

test('syncAll runs every proton account with a session, reports the one without, and never touches gmail', async () => {
  const f = buildFake();
  seedProtonAccount(f, PROTON);
  seedProtonAccount(f, PROTON2);
  f.state.accounts.set(GMAIL, accountRow(GMAIL, 'gmail', encryptToken('rt-1', KEY)));
  await seedSession(f, PROTON);
  f.setHandler(async (args) => {
    if (args.includes('list')) return listOut([]);
    return { code: 1, stdout: '', stderr: 'unexpected call' };
  });
  const results = await f.sidecar.syncAll();
  assert.equal(results.length, 2, 'both proton accounts, not the gmail one');
  const byAccount = new Map(results.map((r) => [r.account, r]));
  assert.equal(byAccount.get(PROTON)?.error, undefined);
  assert.match(byAccount.get(PROTON2)?.error ?? '', /no proton session stored/);
  assert.equal(f.state.syncState.get(PROTON2)?.lastOutcome, 'error');
  assert.equal(f.calls.filter((c) => c.args.includes('list')).length, 1, 'the cli ran only for the account with a session');
  assert.deepEqual(f.touched, { gmail: false, graph: false });
});

/* --- routes --------------------------------------------------------------- */

test('POST /api/proton/sync without auth is 401, unknown account 400, gmail account 400', async () => {
  const f = buildFake();
  seedProtonAccount(f);
  f.state.accounts.set(GMAIL, accountRow(GMAIL, 'gmail', encryptToken('rt-1', KEY)));
  const noAuth = await f.app.request('/api/proton/sync', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(noAuth.status, 401);
  const unknown = await f.app.request('/api/proton/sync', {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'nobody@example' }),
  });
  assert.equal(unknown.status, 400);
  assert.match(((await unknown.json()) as { error: string }).error, /unknown account/);
  const gmail = await f.app.request('/api/proton/sync', {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json' },
    body: JSON.stringify({ email: GMAIL }),
  });
  assert.equal(gmail.status, 400);
  assert.match(((await gmail.json()) as { error: string }).error, /not proton -- use POST \/api\/sync/);
});

test('POST /api/proton/sync answers 202 immediately and the background run lands the mail', async () => {
  const f = buildFake();
  seedProtonAccount(f);
  await seedSession(f);
  f.setHandler(async (args) => {
    if (args.includes('list')) return listOut([listItem({ id: 'm-new' })]);
    if (args.includes('get')) {
      if (args.includes('html')) return { code: 0, stdout: '<p>b</p>', stderr: '' };
      return { code: 0, stdout: 'b', stderr: '' };
    }
    return { code: 1, stdout: '', stderr: 'unexpected call' };
  });
  const res = await f.app.request('/api/proton/sync', {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json' },
    body: JSON.stringify({ email: PROTON }),
  });
  assert.equal(res.status, 202);
  assert.deepEqual(await res.json(), { ok: true, accepted: PROTON });
  // the run happens in the background: poll the mirror until it lands.
  for (let i = 0; i < 100 && !f.state.messages.has(`${PROTON}:m-new`); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(f.state.messages.has(`${PROTON}:m-new`), 'the background sync ingested the mail');

  const all = await f.app.request('/api/proton/sync', {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(all.status, 202);
  assert.deepEqual(await all.json(), { ok: true, accepted: 'all proton accounts' });
});

test('POST /api/proton/sessions stores the session, re-seed replaces it, bad input is 400', async () => {
  const f = buildFake();
  const noAuth = await f.app.request('/api/proton/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ account: PROTON, session: { uid: 'u-1' } }),
  });
  assert.equal(noAuth.status, 401);
  const bad = await f.app.request('/api/proton/sessions', {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json' },
    body: JSON.stringify({ account: PROTON }),
  });
  assert.equal(bad.status, 400);
  assert.match(((await bad.json()) as { error: string }).error, /session is required/);

  const first = await f.app.request('/api/proton/sessions', {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json' },
    body: JSON.stringify({ account: PROTON, session: JSON.parse(SESSION_JSON) }),
  });
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { ok: true, account: PROTON, stored: true });
  assert.equal(f.state.accounts.get(PROTON)?.provider, 'proton', 'the account row was auto-created');
  assert.equal(decryptToken(f.state.sessions.get(PROTON)?.sessionEnc as string, KEY), SESSION_JSON);

  const reseed = await f.app.request('/api/proton/sessions', {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json' },
    body: JSON.stringify({ account: PROTON, session: SESSION_ROTATED }),
  });
  assert.equal(reseed.status, 200);
  assert.equal(decryptToken(f.state.sessions.get(PROTON)?.sessionEnc as string, KEY), SESSION_ROTATED, 're-seeding replaces the session');

  f.state.accounts.set(GMAIL, accountRow(GMAIL, 'gmail', encryptToken('rt-1', KEY)));
  const conflict = await f.app.request('/api/proton/sessions', {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json' },
    body: JSON.stringify({ account: GMAIL, session: { uid: 'u-1' } }),
  });
  assert.equal(conflict.status, 400);
  assert.match(((await conflict.json()) as { error: string }).error, /enrolled as gmail, not proton/);
});

test('proton routes without a sidecar are a loud 503, not a silent no-op', async () => {
  const f = buildFake();
  const noSidecar = buildApp({ cfg, db: f.db, sync: f.sync, graph: f.db as unknown as GraphClient });
  const syncRes = await noSidecar.request('/api/proton/sync', {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(syncRes.status, 503);
  assert.match(((await syncRes.json()) as { error: string }).error, /sidecar is not configured/);
  const sessRes = await noSidecar.request('/api/proton/sessions', {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json' },
    body: JSON.stringify({ account: PROTON, session: { uid: 'u-1' } }),
  });
  assert.equal(sessRes.status, 503);
});
