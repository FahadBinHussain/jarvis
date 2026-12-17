// runner: unit
/**
 * minimax-live.ts: the cloud switch + live claim, against a fake
 * laptop (in-memory live files) and a fake db store, with a mock
 * MiniMax on a local http server. no real laptop, no real network,
 * no token ever leaves the test process.
 *
 * what is pinned here:
 *  - the switch banks the outgoing head into the db FIRST, flips
 *    is_live, installs with generation = max(live, target) + 1,
 *    and writes current.json -- and the db and the files agree
 *    afterwards.
 *  - the switch refuses when the outgoing sign-in has no db row,
 *    when the live files are torn, and when the target is already
 *    live -- and refuses WITHOUT touching the live files.
 *  - the live claim syncs the head, claims, and writes the new
 *    head back into the live files (generation bumped).
 *  - a read never renews the live row: a lapsed live token answers
 *    "claim to renew" and the token endpoint gets zero calls.
 *  - the one-time live-head sync captures the head and refuses a
 *    second sync when the db head is newer.
 *
 * every credential here is test-only, generated in this file.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { MinimaxError } from '../src/minimax.js';
import {
  claimMinimaxSigninCloud,
  encryptCredential,
  readMinimaxSigninCloud,
  type MinimaxCloudAccount,
  type MinimaxCloudDeps,
  type MinimaxCloudStore,
  type MinimaxCredential,
} from '../src/minimax-cloud.js';
import {
  claimLiveAccount,
  parseLiveSnapshot,
  switchLiveAccount,
  syncLiveHeadToDb,
  type LiveFiles,
  type LiveSnapshot,
} from '../src/minimax-live.js';
import { installLiveScript, minimaxRecordKey, parseInstallResult } from '../src/device-ssh.js';

process.env['TOKEN_ENCRYPTION_KEY'] = randomBytes(32).toString('base64');

const AUTH_HOME = 'C:\\Users\\Admin\\.minimax\\auth';
const LIVE_DIR = AUTH_HOME + '\\prod\\en\\mcode-public';

function makeCred(email: string, overrides: Partial<MinimaxCredential> = {}): MinimaxCredential {
  return {
    schemaVersion: 1,
    accessToken: `access-${email}`,
    refreshToken: `refresh-${email}`,
    tokenType: 'Bearer',
    clientId: 'mcode-public',
    scopes: ['agent.default'],
    audience: 'agent-backend',
    expiresAtMs: Date.now() + 3600_000,
    generation: 3,
    loginEpoch: `epoch-${email}`,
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
          grantDead: false,
          grantDeadReason: null,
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
  }

  async updateCredential(email: string, cred: MinimaxCredential): Promise<void> {
    const row = this.rows.get(email);
    if (!row) throw new MinimaxError(`no cloud account row for ${email}`, 'never imported.');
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
    if (!row) throw new MinimaxError(`no cloud account row for ${email}`, 'never imported.');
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

/** the fake laptop: live files in memory, speaking the same file
 *  shapes as the real app. installLive reuses the real script
 *  builder's payload shapes (record key + generation) and verifies
 *  the join the same way the real install does. */
class FakeLiveFiles implements LiveFiles {
  authJson: string | null = null;
  stateJson: string | null = null;
  current: string | null = null;
  lockHeld = false;
  installs = 0;

  seed(cred: MinimaxCredential, email: string): void {
    const credential = { ...cred };
    this.authJson = JSON.stringify({
      records: { [minimaxRecordKey(AUTH_HOME)]: credential },
      schemaVersion: 1,
    });
    this.stateJson = JSON.stringify({
      scopes: credential.scopes,
      storeKind: 'oauth',
      generation: credential.generation,
      schemaVersion: 1,
      status: 'authenticated',
      audience: credential.audience,
      clientId: credential.clientId,
      buildEnv: 'prod',
      expiresAtMs: credential.expiresAtMs,
      region: 'en',
    });
    this.current = email;
  }

  seedTorn(): void {
    this.authJson = JSON.stringify({ records: {}, schemaVersion: 1 });
    this.stateJson = JSON.stringify({ generation: 9, status: 'authenticated', schemaVersion: 1 });
    this.current = 'a@example.com';
  }

  async readLive(): Promise<LiveSnapshot> {
    return parseLiveSnapshot(
      this.authJson,
      this.stateJson,
      this.current ? JSON.stringify({ profile: this.current }) : null,
    );
  }

  async installLive(cred: MinimaxCredential, generation: number): Promise<{ signedIn: boolean; generation: number; loginEpoch: string | null; appRewrote: boolean }> {
    this.installs += 1;
    // the same payload the real install writes: record keyed by the
    // auth home, generation = the written one.
    const credential = { ...cred, generation };
    this.authJson = JSON.stringify({
      records: { [minimaxRecordKey(AUTH_HOME)]: credential },
      schemaVersion: 1,
    });
    this.stateJson = JSON.stringify({
      scopes: credential.scopes,
      storeKind: 'oauth',
      generation,
      schemaVersion: 1,
      status: 'authenticated',
      audience: credential.audience,
      clientId: credential.clientId,
      buildEnv: 'prod',
      expiresAtMs: credential.expiresAtMs,
      region: 'en',
    });
    const snap = parseLiveSnapshot(this.authJson, this.stateJson, null);
    return {
      signedIn: snap.signedIn && snap.loginEpoch === credential.loginEpoch,
      generation: snap.generation ?? -1,
      loginEpoch: snap.loginEpoch,
      appRewrote: snap.generation !== null && snap.generation !== generation,
    };
  }

  async readCurrent(): Promise<string | null> {
    return this.current;
  }

  async writeCurrent(email: string): Promise<void> {
    this.current = email;
  }

  async acquireLock(): Promise<void> {
    if (this.lockHeld) throw new Error('lock already held');
    this.lockHeld = true;
  }

  async releaseLock(): Promise<void> {
    this.lockHeld = false;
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

function startMock(): Promise<{
  base: string;
  counts: { token: number; status: number; claim: number; membership: number };
  close: () => Promise<void>;
}> {
  const counts = { token: 0, status: 0, claim: 0, membership: 0 };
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
        if (params.get('refresh_token') === 'refresh-dead') {
          json(400, { error: 'invalid_grant', error_description: 'spent' });
          return;
        }
        json(200, { access_token: 'access-new', refresh_token: 'refresh-new', expires_in: 43200, token_type: 'Bearer' });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/minimax-cloud/api/v1/signin/status') {
        counts.status += 1;
        json(200, { base_resp: { status_code: 0, status_msg: 'ok' }, data: { scene: 1, days: panelDays(2) } });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/minimax-cloud/api/v1/signin/claim') {
        counts.claim += 1;
        const result = counts.claim === 1 ? 1 : 2;
        const days = panelDays(2).map((d) => (d['day_no'] === 3 ? { ...d, status: 3 } : d));
        json(200, {
          base_resp: { status_code: 0, status_msg: 'ok' },
          data: { claim_id: 'claim-1', claim_result: result, day_no: 3, points: 400, panel: { scene: 1, days } },
        });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/matrix/api/v1/commerce/get_membership_info') {
        counts.membership += 1;
        json(200, {
          base_resp: { status_code: 0, status_msg: 'ok' },
          op_credit_summary: { total_remaining_amount: '1234.5', free_remaining_amount: '1000', purchased_remaining_amount: '234.5' },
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
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        base: `http://127.0.0.1:${port}`,
        counts,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

function mockDeps(mock: { base: string }, store: FakeStore, liveFiles: FakeLiveFiles): MinimaxCloudDeps & { liveFiles: FakeLiveFiles } {
  process.env['MCODE_OAUTH_TOKEN_ENDPOINT'] = `${mock.base}/oauth2/token`;
  process.env['MINIMAX_IDENTITY_ORIGIN'] = mock.base;
  return {
    store,
    liveFiles,
    sleep: async () => undefined,
    timezoneId: 'Asia/Dhaka',
  };
}

test('the switch banks the outgoing head, flips live, and installs with max+1', async () => {
  const mock = await startMock();
  try {
    const outgoing = makeCred('a@example.com', { generation: 5, loginEpoch: 'epoch-a' });
    const target = makeCred('b@example.com', { generation: 3, loginEpoch: 'epoch-b' });
    const store = new FakeStore([
      makeRow('a@example.com', makeCred('a@example.com', { generation: 4, loginEpoch: 'epoch-a' }), { isLive: true }),
      makeRow('b@example.com', target),
    ]);
    const files = new FakeLiveFiles();
    files.seed(outgoing, 'a@example.com');
    const deps = mockDeps(mock, store, files);
    const result = await switchLiveAccount('b@example.com', deps);
    assert.equal(result.ok, true);
    assert.equal(result.profile, 'b@example.com');
    assert.equal(result.previousProfile, 'a@example.com');
    // generation = max(live 5, target 3) + 1
    assert.equal(result.generation, 6);
    // the db banked the outgoing head (generation 4 -> 5)
    const banked = await store.findAccount('a@example.com');
    assert.equal(banked?.generation, 5);
    assert.equal(banked?.isLive, false);
    const live = await store.getLiveAccount();
    assert.equal(live?.email, 'b@example.com');
    // the files agree: target installed, generation 6, current.json moved
    const snap = await files.readLive();
    assert.equal(snap.signedIn, true);
    assert.equal(snap.generation, 6);
    assert.equal(snap.loginEpoch, 'epoch-b');
    assert.equal(snap.currentProfile, 'b@example.com');
    assert.equal(files.lockHeld, false);
    assert.equal(files.installs, 1);
  } finally {
    await mock.close();
  }
});

test('the switch refuses an unbanked outgoing sign-in without touching the files', async () => {
  const mock = await startMock();
  try {
    const outgoing = makeCred('a@example.com', { generation: 5, loginEpoch: 'epoch-a' });
    const store = new FakeStore([makeRow('b@example.com', makeCred('b@example.com'))]);
    const files = new FakeLiveFiles();
    files.seed(outgoing, 'a@example.com');
    const before = files.authJson;
    await assert.rejects(switchLiveAccount('b@example.com', mockDeps(mock, store, files)), /no row in minimax_accounts/);
    assert.equal(files.authJson, before);
    assert.equal(files.installs, 0);
    assert.equal(files.lockHeld, false);
  } finally {
    await mock.close();
  }
});

test('the switch refuses torn live files without touching them', async () => {
  const mock = await startMock();
  try {
    const store = new FakeStore([
      makeRow('a@example.com', makeCred('a@example.com'), { isLive: true }),
      makeRow('b@example.com', makeCred('b@example.com')),
    ]);
    const files = new FakeLiveFiles();
    files.seedTorn();
    await assert.rejects(switchLiveAccount('b@example.com', mockDeps(mock, store, files)), /torn/);
    assert.equal(files.installs, 0);
  } finally {
    await mock.close();
  }
});

test('the switch refuses a target that is already live', async () => {
  const mock = await startMock();
  try {
    const store = new FakeStore([makeRow('a@example.com', makeCred('a@example.com'), { isLive: true })]);
    const files = new FakeLiveFiles();
    files.seed(makeCred('a@example.com'), 'a@example.com');
    await assert.rejects(switchLiveAccount('a@example.com', mockDeps(mock, store, files)), /already the live account/);
    assert.equal(files.installs, 0);
  } finally {
    await mock.close();
  }
});

test('the live claim syncs the head, claims, and writes the new head back', async () => {
  const mock = await startMock();
  try {
    // the app rotated the live head since the db last saw it (gen 4 -> 6)
    const liveCred = makeCred('a@example.com', { generation: 6, loginEpoch: 'epoch-a', expiresAtMs: Date.now() - 1000 });
    const store = new FakeStore([
      makeRow('a@example.com', makeCred('a@example.com', { generation: 4, loginEpoch: 'epoch-a' }), { isLive: true }),
    ]);
    const files = new FakeLiveFiles();
    files.seed(liveCred, 'a@example.com');
    const deps = mockDeps(mock, store, files);
    const result = await claimLiveAccount('a@example.com', deps);
    assert.equal(result.ok, true);
    assert.equal(result.alreadyClaimed, false);
    assert.equal(result.dayNo, 3);
    // the claim rotated the chain (refresh-new) and the write-back
    // installed it with generation max(live 6, renewed 6) + 1 = 7
    const snap = await files.readLive();
    assert.equal(snap.signedIn, true);
    assert.equal(snap.generation, 7);
    assert.equal(snap.credential?.refreshToken, 'refresh-new');
    const row = await store.findAccount('a@example.com');
    assert.equal(row?.generation, 6);
    assert.equal(row?.loginEpoch, 'epoch-a');
    assert.equal(files.lockHeld, false);
  } finally {
    await mock.close();
  }
});

test('the plain claim refuses a live row without allowLive', async () => {
  const mock = await startMock();
  try {
    const store = new FakeStore([
      makeRow('a@example.com', makeCred('a@example.com'), { isLive: true }),
    ]);
    const deps = mockDeps(mock, store, new FakeLiveFiles());
    await assert.rejects(claimMinimaxSigninCloud('a@example.com', deps), /live account/);
    assert.equal(mock.counts.claim, 0);
  } finally {
    await mock.close();
  }
});

test('a read never renews the live row: a lapsed live token answers "claim to renew" with zero token calls', async () => {
  const mock = await startMock();
  try {
    const store = new FakeStore([
      makeRow('a@example.com', makeCred('a@example.com', { expiresAtMs: Date.now() - 1000 }), { isLive: true }),
      makeRow('b@example.com', makeCred('b@example.com')),
    ]);
    const deps = mockDeps(mock, store, new FakeLiveFiles());
    const report = await readMinimaxSigninCloud(true, deps);
    const live = report.rows.find((r) => r.email === 'a@example.com');
    assert.match(live?.detail ?? '', /claim to renew/i);
    assert.equal(mock.counts.token, 0);
    // the dormant row still reads normally
    const dormant = report.rows.find((r) => r.email === 'b@example.com');
    assert.equal(dormant?.status, 'claimable');
  } finally {
    await mock.close();
  }
});

test('the live-head sync captures the head and refuses when the db is newer', async () => {
  const mock = await startMock();
  try {
    const store = new FakeStore([
      makeRow('a@example.com', null, { owner: 'laptop' }),
    ]);
    const files = new FakeLiveFiles();
    files.seed(makeCred('a@example.com', { generation: 5, loginEpoch: 'epoch-a' }), 'a@example.com');
    const deps = mockDeps(mock, store, files);
    const synced = await syncLiveHeadToDb(deps);
    assert.equal(synced.email, 'a@example.com');
    assert.equal(synced.generation, 5);
    const row = await store.findAccount('a@example.com');
    assert.equal(row?.owner, 'cloud');
    assert.equal(row?.isLive, true);
    assert.equal(row?.generation, 5);
    // the db head is now newer than the laptop's (gen 5 vs a stale
    // laptop copy at gen 4) -- a second sync refuses, nothing is
    // overwritten.
    const stale = new FakeLiveFiles();
    stale.seed(makeCred('a@example.com', { generation: 4, loginEpoch: 'epoch-a' }), 'a@example.com');
    await assert.rejects(syncLiveHeadToDb({ ...deps, liveFiles: stale }), /refused/);
    const kept = await store.findAccount('a@example.com');
    assert.equal(kept?.generation, 5);
  } finally {
    await mock.close();
  }
});

test('the install script builder and the fake laptop agree on the record key', () => {
  const cred = makeCred('a@example.com', { generation: 7 });
  const script = installLiveScript(
    { liveDir: LIVE_DIR, poolDir: 'C:\\Users\\Admin\\AppData\\Roaming\\mainframe\\accounts\\minimax' },
    cred,
    8,
  );
  const authB64 = script.match(/\$authB64 = '([A-Za-z0-9+/=]+)'/)?.[1];
  assert.ok(authB64);
  const auth = JSON.parse(Buffer.from(authB64, 'base64').toString('utf8')) as Record<string, unknown>;
  const records = auth['records'] as Record<string, unknown>;
  assert.deepEqual(Object.keys(records), [minimaxRecordKey(AUTH_HOME)]);
  const parsed = parseInstallResult(
    JSON.stringify({ signedIn: true, generation: 8, loginEpoch: cred.loginEpoch, appRewrote: false }),
  );
  assert.equal(parsed.signedIn, true);
});
