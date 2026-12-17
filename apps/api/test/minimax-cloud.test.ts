// runner: unit
/**
 * the MiniMax cloud runner (minimax-cloud.ts), against a mock MiniMax
 * on a local http server. no database, no real network, no token
 * ever leaves the test process.
 *
 * what is pinned here:
 *  - the crypto format is the engine's: the api's encrypt decrypts
 *    with the engine's decrypt and vice versa (a drift fails here
 *    instead of silently writing rows the other side cannot read).
 *  - the refresh grant: an expired token rotates once, the new head
 *    is saved, a fresh token is never refreshed, and a refresh that
 *    answers without a new refresh_token keeps the old one.
 *  - the panel: exactly 7 days, one today, one claimable max -- a
 *    malformed panel fails the row, never the run.
 *  - the claim: claim_result 1 grants, 2 is already-claimed, and two
 *    concurrent claims for one account serialize (one rotation, the
 *    second answers AlreadyClaimed).
 *  - invalid_grant flags the row grant-dead and is never presented
 *    again; a laptop-only row is refused without any network call.
 *  - an empty table fails loudly naming the import, never an empty panel.
 *
 * secrets in this file are TEST-ONLY values, generated here, never
 * the vault's. the key below is random per run.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { encryptToken as engineEncrypt, decryptToken as engineDecrypt } from '../../engine/src/crypto.js';
import {
  claimMinimaxSigninCloud,
  encryptCredential,
  readMinimaxSigninCloud,
  MinimaxGrantDeadError,
  type MinimaxCloudAccount,
  type MinimaxCloudDeps,
  type MinimaxCloudStore,
  type MinimaxCredential,
} from '../src/minimax-cloud.js';
import { encryptToken, decryptToken } from '../src/crypto.js';
import { MinimaxError } from '../src/minimax.js';

process.env['TOKEN_ENCRYPTION_KEY'] = randomBytes(32).toString('base64');

function makeCred(overrides: Partial<MinimaxCredential> = {}): MinimaxCredential {
  return {
    schemaVersion: 1,
    accessToken: 'access-fresh',
    refreshToken: 'refresh-good',
    tokenType: 'Bearer',
    clientId: 'mcode-public',
    scopes: ['agent.default'],
    audience: 'agent-backend',
    expiresAtMs: Date.now() + 3600_000,
    generation: 3,
    loginEpoch: 'epoch-1',
    ...overrides,
  };
}

function makeRow(email: string, cred: MinimaxCredential | null, overrides: Partial<MinimaxCloudAccount> = {}): MinimaxCloudAccount {
  return {
    email,
    owner: 'cloud',
    isLive: false,
    credentialEnc: cred ? encryptCredential(cred) : null,
    expiresAtMs: cred ? cred.expiresAtMs : null,
    generation: cred ? cred.generation : null,
    loginEpoch: cred ? cred.loginEpoch : null,
    emailSource: 'stated',
    displayName: null,
    realUserId: '572977847218962441',
    buildEnv: 'prod',
    region: 'en',
    grantDead: false,
    grantDeadReason: null,
    switchedAt: null,
    savedAt: new Date().toISOString(),
    ...overrides,
  };
}

class FakeStore implements MinimaxCloudStore {
  readonly rows = new Map<string, MinimaxCloudAccount>();
  readonly locks = new Map<string, Promise<unknown>>();
  grantDeadMarked: string[] = [];

  constructor(rows: MinimaxCloudAccount[]) {
    for (const r of rows) this.rows.set(r.email, r);
  }

  async listAccounts(): Promise<MinimaxCloudAccount[]> {
    return [...this.rows.values()].sort((a, b) => a.email.localeCompare(b.email));
  }

  async findAccount(email: string): Promise<MinimaxCloudAccount | null> {
    return this.rows.get(email) ?? null;
  }

  async withAccountLock<T>(
    email: string,
    fn: (row: MinimaxCloudAccount, save: (cred: MinimaxCredential) => Promise<void>) => Promise<T>,
  ): Promise<T> {
    const prev = this.locks.get(email) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.locks.set(email, prev.then(() => gate));
    await prev;
    try {
      const row = this.rows.get(email);
      if (!row) throw new MinimaxError(`no cloud account row for ${email}`, 'never imported.');
      const save = async (cred: MinimaxCredential): Promise<void> => {
        this.rows.set(email, {
          ...row,
          credentialEnc: encryptCredential(cred),
          expiresAtMs: cred.expiresAtMs,
          generation: cred.generation,
          loginEpoch: cred.loginEpoch,
        });
      };
      return await fn({ ...row }, save);
    } finally {
      release();
    }
  }

  async markGrantDead(email: string, reason: string): Promise<void> {
    const row = this.rows.get(email);
    if (row) this.rows.set(email, { ...row, grantDead: true, grantDeadReason: reason });
    this.grantDeadMarked.push(email);
  }

  async updateCredential(email: string, cred: MinimaxCredential): Promise<void> {
    const row = this.rows.get(email);
    if (!row) throw new MinimaxError(`no cloud account row for ${email}`, 'the profile was never imported -- import it first.');
    this.rows.set(email, {
      ...row,
      credentialEnc: encryptCredential(cred),
      expiresAtMs: cred.expiresAtMs,
      generation: cred.generation,
      loginEpoch: cred.loginEpoch,
      grantDead: false,
      grantDeadReason: null,
    });
  }

  async setLiveAccount(email: string): Promise<void> {
    for (const [key, row] of this.rows) {
      if (row.isLive) this.rows.set(key, { ...row, isLive: false });
    }
    const row = this.rows.get(email);
    if (!row) throw new MinimaxError(`no cloud account row for ${email}`, 'the profile was never imported -- import it first.');
    this.rows.set(email, { ...row, isLive: true, switchedAt: new Date().toISOString() });
  }

  async getLiveAccount(): Promise<MinimaxCloudAccount | null> {
    for (const row of this.rows.values()) {
      if (row.isLive) return row;
    }
    return null;
  }

  async syncLiveHead(email: string, cred: MinimaxCredential): Promise<boolean> {
    const row = this.rows.get(email);
    if (!row) return false;
    const applies =
      row.credentialEnc === null ||
      (row.generation !== null && row.generation <= cred.generation && row.loginEpoch === cred.loginEpoch);
    if (!applies) return false;
    for (const [key, r] of this.rows) {
      if (r.isLive && key !== email) this.rows.set(key, { ...r, isLive: false });
    }
    this.rows.set(email, {
      ...row,
      credentialEnc: encryptCredential(cred),
      expiresAtMs: cred.expiresAtMs,
      generation: cred.generation,
      loginEpoch: cred.loginEpoch,
      owner: 'cloud',
      isLive: true,
      grantDead: false,
      grantDeadReason: null,
      switchedAt: new Date().toISOString(),
    });
    return true;
  }
}

function panelDays(todayStatus: number, todayDayNo = 3): Record<string, unknown>[] {
  const days: Record<string, unknown>[] = [];
  for (let n = 1; n <= 7; n++) {
    days.push({
      day_no: n,
      status: n === todayDayNo ? todayStatus : n < todayDayNo ? 3 : 1,
      points: n === 4 || n === 7 ? 1000 : 400,
      bonus_points: 0,
      is_today: n === todayDayNo,
    });
  }
  return days;
}

interface MockCounts {
  token: number;
  status: number;
  claim: number;
  membership: number;
}

function startMock(opts: { claimResult?: number; panelTodayStatus?: number; panelDaysOverride?: Record<string, unknown>[] | null } = {}): Promise<{
  base: string;
  counts: MockCounts;
  close: () => Promise<void>;
}> {
  const counts: MockCounts = { token: 0, status: 0, claim: 0, membership: 0 };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const json = (code: number, payload: unknown): void => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.method === 'POST' && url.pathname === '/oauth2/token') {
        counts.token += 1;
        const params = new URLSearchParams(body);
        const refresh = params.get('refresh_token');
        if (refresh === 'refresh-dead') {
          json(400, { error: 'invalid_grant', error_description: 'this refresh token can no longer be used' });
          return;
        }
        if (refresh === 'refresh-no-rotate') {
          json(200, { access_token: 'access-new', expires_in: 43200, token_type: 'Bearer' });
          return;
        }
        json(200, { access_token: 'access-new', refresh_token: 'refresh-new', expires_in: 43200, token_type: 'Bearer' });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/minimax-cloud/api/v1/signin/status') {
        counts.status += 1;
        if (url.searchParams.get('timezone_id') !== 'Asia/Dhaka') {
          json(200, { base_resp: { status_code: 1406010011, status_msg: 'invalid timezone_id' }, data: null });
          return;
        }
        json(200, {
          base_resp: { status_code: 0, status_msg: 'ok' },
          data: { scene: 1, days: opts.panelDaysOverride ?? panelDays(opts.panelTodayStatus ?? 2) },
        });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/minimax-cloud/api/v1/signin/claim') {
        counts.claim += 1;
        // MiniMax reality: the first claim grants (1), a repeat answers
        // AlreadyClaimed (2). opts.claimResult forces one value for
        // every call when a test needs it.
        const result = opts.claimResult ?? (counts.claim === 1 ? 1 : 2);
        const days = (opts.panelDaysOverride ?? panelDays(opts.panelTodayStatus ?? 2)).map((d) =>
          d['day_no'] === 3 ? { ...d, status: 3 } : d,
        );
        json(200, {
          base_resp: { status_code: 0, status_msg: 'ok' },
          data: {
            claim_id: 'claim-1',
            claim_result: result,
            day_no: 3,
            points: 400,
            panel: { scene: 1, days },
          },
        });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/matrix/api/v1/commerce/get_membership_info') {
        counts.membership += 1;
        json(200, {
          base_resp: { status_code: 0, status_msg: 'ok' },
          op_credit_summary: {
            total_remaining_amount: '1234.5',
            free_remaining_amount: '1000',
            purchased_remaining_amount: '234.5',
          },
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('mock server did not bind');
      const base = `http://127.0.0.1:${address.port}`;
      process.env['MCODE_OAUTH_TOKEN_ENDPOINT'] = `${base}/oauth2/token`;
      process.env['MINIMAX_IDENTITY_ORIGIN'] = base;
      resolve({
        base,
        counts,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

function depsFor(store: FakeStore): MinimaxCloudDeps {
  return { store, sleep: async () => {}, timezoneId: 'Asia/Dhaka' };
}

test('crypto round-trips and matches the engine implementation both ways', () => {
  const key = Buffer.from(process.env['TOKEN_ENCRYPTION_KEY'] as string, 'base64');
  const apiCipher = encryptToken('refresh-token-1', key);
  assert.equal(engineDecrypt(apiCipher, key), 'refresh-token-1');
  const engineCipher = engineEncrypt('refresh-token-2', key);
  assert.equal(decryptToken(engineCipher, key), 'refresh-token-2');
  assert.match(apiCipher, /^v1\./);
});

test('expired token refreshes once, the new head is saved, a fresh token is never refreshed', async () => {
  const mock = await startMock();
  try {
    const expired = makeRow('a@example.com', makeCred({ expiresAtMs: Date.now() - 1000 }));
    const fresh = makeRow('b@example.com', makeCred({ expiresAtMs: Date.now() + 3600_000 }));
    const store = new FakeStore([expired, fresh]);
    const report = await readMinimaxSigninCloud(true, depsFor(store));
    assert.equal(report.rows.length, 2);
    assert.equal(report.rows[0]?.status, 'claimable');
    assert.equal(report.rows[0]?.dayNo, 3);
    assert.equal(report.rows[0]?.points, 400);
    assert.equal(report.rows[0]?.creditsTotal, 1234.5);
    // the mock answers the same claimable panel for every account.
    assert.equal(report.counts.claimable, 2);
    assert.equal(mock.counts.token, 1);
    const saved = store.rows.get('a@example.com');
    assert.ok(saved);
    const cred = JSON.parse(decryptToken(saved.credentialEnc as string, Buffer.from(process.env['TOKEN_ENCRYPTION_KEY'] as string, 'base64'))) as MinimaxCredential;
    assert.equal(cred.refreshToken, 'refresh-new');
    assert.equal(cred.accessToken, 'access-new');
    assert.equal(cred.loginEpoch, 'epoch-1');
    assert.equal(cred.generation, 3);
  } finally {
    await mock.close();
  }
});

test('a refresh that answers without a new refresh_token keeps the old one', async () => {
  const mock = await startMock();
  try {
    const row = makeRow('a@example.com', makeCred({ expiresAtMs: Date.now() - 1000, refreshToken: 'refresh-no-rotate' }));
    const store = new FakeStore([row]);
    const report = await readMinimaxSigninCloud(true, depsFor(store));
    assert.equal(report.rows[0]?.status, 'claimable');
    const saved = store.rows.get('a@example.com');
    const cred = JSON.parse(decryptToken(saved?.credentialEnc as string, Buffer.from(process.env['TOKEN_ENCRYPTION_KEY'] as string, 'base64'))) as MinimaxCredential;
    assert.equal(cred.refreshToken, 'refresh-no-rotate');
    assert.equal(cred.accessToken, 'access-new');
  } finally {
    await mock.close();
  }
});

test('claim grants the reward and a repeat claim is already-claimed', async () => {
  const mock = await startMock();
  try {
    const row = makeRow('a@example.com', makeCred());
    const store = new FakeStore([row]);
    const first = await claimMinimaxSigninCloud('a@example.com', depsFor(store));
    assert.equal(first.alreadyClaimed, false);
    assert.equal(first.dayNo, 3);
    assert.equal(first.points, 400);
    assert.equal(first.row?.status, 'claimed');
    assert.equal(mock.counts.claim, 1);
  } finally {
    await mock.close();
  }
  const mock2 = await startMock({ claimResult: 2 });
  try {
    const row = makeRow('a@example.com', makeCred());
    const store = new FakeStore([row]);
    const second = await claimMinimaxSigninCloud('a@example.com', depsFor(store));
    assert.equal(second.alreadyClaimed, true);
    assert.equal(second.row?.status, 'claimed');
  } finally {
    await mock2.close();
  }
});

test('two concurrent claims for one expired account rotate once; the second answers already-claimed', async () => {
  const mock = await startMock();
  try {
    const row = makeRow('a@example.com', makeCred({ expiresAtMs: Date.now() - 1000 }));
    const store = new FakeStore([row]);
    const d = depsFor(store);
    const [first, second] = await Promise.all([
      claimMinimaxSigninCloud('a@example.com', d),
      claimMinimaxSigninCloud('a@example.com', d),
    ]);
    assert.equal(mock.counts.token, 1);
    assert.equal(first.alreadyClaimed, false);
    assert.equal(second.alreadyClaimed, true);
    assert.equal(mock.counts.claim, 2);
  } finally {
    await mock.close();
  }
});

test('invalid_grant flags the row grant-dead and is never presented again', async () => {
  const mock = await startMock();
  try {
    const row = makeRow('a@example.com', makeCred({ expiresAtMs: Date.now() - 1000, refreshToken: 'refresh-dead' }));
    const store = new FakeStore([row]);
    const report = await readMinimaxSigninCloud(true, depsFor(store));
    assert.equal(report.rows[0]?.status, null);
    assert.match(report.rows[0]?.detail ?? '', /invalid_grant/);
    assert.deepEqual(store.grantDeadMarked, ['a@example.com']);
    const tokenCalls = mock.counts.token;
    const report2 = await readMinimaxSigninCloud(true, depsFor(store));
    assert.equal(report2.rows[0]?.status, null);
    assert.equal(mock.counts.token, tokenCalls);
  } finally {
    await mock.close();
  }
});

test('a laptop-only row is refused without any network call', async () => {
  const mock = await startMock();
  try {
    const row = makeRow('live@example.com', null, { owner: 'laptop' });
    const store = new FakeStore([row]);
    await assert.rejects(
      claimMinimaxSigninCloud('live@example.com', depsFor(store)),
      (err: unknown) => err instanceof MinimaxError && /laptop/.test((err as Error).message),
    );
    const report = await readMinimaxSigninCloud(true, depsFor(store));
    assert.equal(report.rows[0]?.status, null);
    assert.match(report.rows[0]?.detail ?? '', /laptop/);
    assert.equal(mock.counts.token, 0);
    assert.equal(mock.counts.status, 0);
  } finally {
    await mock.close();
  }
});

test('a malformed panel fails the row, never the run', async () => {
  const mock = await startMock({ panelDaysOverride: panelDays(2).slice(0, 6) });
  try {
    const store = new FakeStore([
      makeRow('a@example.com', makeCred()),
      makeRow('b@example.com', makeCred()),
    ]);
    const report = await readMinimaxSigninCloud(true, depsFor(store));
    assert.equal(report.rows.length, 2);
    assert.ok(report.rows.every((r) => r.status === null && r.detail));
    assert.match(report.rows[0]?.detail ?? '', /6 day/);
  } finally {
    await mock.close();
  }
});

test('an empty table fails loudly naming the import', async () => {
  const mock = await startMock();
  try {
    const store = new FakeStore([]);
    await assert.rejects(
      readMinimaxSigninCloud(true, depsFor(store)),
      (err: unknown) => err instanceof MinimaxError && /import/.test((err as Error).message),
    );
  } finally {
    await mock.close();
  }
});

test('a transport failure spends nothing and says so on the row', async () => {
  const store = new FakeStore([makeRow('a@example.com', makeCred({ expiresAtMs: Date.now() - 1000 }))]);
  const throwingFetch = (async () => {
    throw new Error('fetch failed');
  }) as unknown as typeof fetch;
  // the read does not throw: one dead row costs one row, never the run.
  const report = await readMinimaxSigninCloud(true, { ...depsFor(store), fetchFn: throwingFetch });
  assert.equal(report.rows[0]?.status, null);
  assert.match(report.rows[0]?.detail ?? '', /could not reach/);
  // the saved refresh token is untouched: the row still holds the old head.
  const saved = store.rows.get('a@example.com');
  const cred = JSON.parse(decryptToken(saved?.credentialEnc as string, Buffer.from(process.env['TOKEN_ENCRYPTION_KEY'] as string, 'base64'))) as MinimaxCredential;
  assert.equal(cred.refreshToken, 'refresh-good');
});

test('grant-dead rows are never presented to MiniMax', async () => {
  const mock = await startMock();
  try {
    const row = makeRow('a@example.com', makeCred(), { grantDead: true, grantDeadReason: 'invalid_grant once before' });
    const store = new FakeStore([row]);
    const report = await readMinimaxSigninCloud(true, depsFor(store));
    assert.equal(report.rows[0]?.status, null);
    assert.match(report.rows[0]?.detail ?? '', /invalid_grant once before/);
    assert.equal(mock.counts.token, 0);
    assert.equal(mock.counts.status, 0);
  } finally {
    await mock.close();
  }
});
