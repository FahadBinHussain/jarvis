/**
 * MiniMax daily check-in, Linux-native: the cloud runner.
 *
 * The user ordered it 2026-12-07: the tokens go in the monitor's
 * database and the runner MUST run from Linux. This is a faithful port
 * of the check-in half of minimax.io/minimax-account.ps1 -- the same
 * endpoints, the same headers, the same token rotation -- with the
 * file store replaced by Supabase rows (minimax_accounts, migration
 * 0009) and the per-profile renew lock replaced by a DB row lock
 * (SELECT ... FOR UPDATE inside a transaction, held across the
 * network call, exactly like the helper's renew lock).
 *
 * THE FLOW, read out of the helper (line numbers are the .ps1's):
 *   - oauth contract (lines 51-76): client_id mcode-public, audience
 *     agent-backend, scope agent.default, token_type Bearer. en prod:
 *     account https://account.minimax.io, identity https://agent.minimax.io.
 *   - refresh (Invoke-RefreshGrant, line 1186): POST {accountOrigin}/
 *     oauth2/token, form grant_type=refresh_token + refresh_token +
 *     client_id + scope + audience. The answer rotates the refresh
 *     token: the new one replaces the old, the old is spent for good,
 *     and presenting it again answers invalid_grant and retires the
 *     WHOLE chain. A missing refresh_token in the answer keeps the old
 *     one (the helper's fallback). generation + loginEpoch carry over.
 *   - panel (Invoke-SigninRequest, line 1382): GET {identityOrigin}/
 *     minimax-cloud/api/v1/signin/status?timezone_id=<IANA> with
 *     User-Agent MiniMaxCode + Bearer. timezone_id is an IANA NAME
 *     (anything else answers base_resp 1406010011). The panel is
 *     exactly 7 days, status 1 upcoming / 2 claimable / 3 claimed /
 *     4 disabled, exactly one is_today, at most one claimable.
 *   - claim (Invoke-SigninClaim, line 1837): POST .../signin/claim?
 *     timezone_id=<IANA>. claim_result 1 = claimed, 2 = already
 *     claimed (a safe no-op). The answer carries the moved panel.
 *   - credits (Read-CreditSummary, line 1496): POST {identityOrigin}/
 *     matrix/api/v1/commerce/get_membership_info with '{}'.
 *     op_credit_summary.total_remaining_amount is the real pool
 *     (free + purchased), a decimal STRING.
 *   - identity (/v1/api/user/info, with its yy/x-signature signing)
 *     is NOT ported: the claim never needs it -- the emails come
 *     from the DB rows, and MiniMax leaves email blank for
 *     google-bound accounts anyway. Identity resolution stays
 *     laptop-only.
 *
 * OWNERSHIP -- one writer per chain, or the chain dies (see the
 * helper's server-owned.txt header, which says the same thing).
 * v2: the db is the single source of truth for ALL chains, including
 * the live one. the live row is owner='cloud' + is_live=true, and the
 * cloud writes its head back into the laptop's live files over ssh
 * after every rotation (minimax-live.ts: switchLiveAccount,
 * claimLiveAccount) -- so the app never goes stale. the laptop
 * helper skips every listed profile (server-owned.txt now lists all
 * 34), because the pool copies are frozen at import time and a
 * rotation from the helper would spend a chain the cloud already
 * rotated. a laptop-only row (owner='laptop', credential_enc NULL)
 * is a pre-sync row: the live head has not been captured into the db
 * yet, and the cloud refuses it loudly until POST
 * /api/minimax/live-sync captures it.
 *   - owner='cloud' rows are the cloud's alone.
 *   - is_live rows are never renewed on read: a lapsed live token
 *     is renewed only by a claim (which writes the new head back)
 *     or a switch (which installs the renewed head). the read path
 *     returns a loud "claim to renew" detail instead.
 *   - grant_dead rows are never presented either: MiniMax already
 *     refused that chain once, and only a fresh browser sign-in
 *     brings it back.
 *
 * SINGLE-FLIGHT: one action per account at a time. In-process, a
 * per-email promise mutex (same shape as minimax.ts's actionInFlight);
 * across processes, the DB row lock inside the transaction. A second
 * caller for the same email waits for the in-flight one and then
 * re-reads -- it never presents a token another holder just spent.
 * A crash between the refresh POST and the UPDATE loses the new
 * token exactly like the helper's crash window does (the old token
 * is spent, the new one was never stored); the next attempt then
 * answers invalid_grant and the row is flagged grant_dead LOUDLY.
 * That window is inherent to the protocol, not to this port.
 *
 * The timezone is the operator's own zone (it decides when "today"
 * rolls over): MINIMAX_SIGNIN_TIMEZONE, default Asia/Dhaka.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { decryptToken, encryptToken, tokenEncryptionKey } from './crypto.js';
import { DbUnavailableError, dbPool, describeDbError } from './db.js';
import {
  MinimaxError,
  type MinimaxLoginResult,
  type MinimaxProfile,
  type MinimaxReport,
  type MinimaxSigninClaimResult,
  type MinimaxSigninReport,
  type MinimaxSigninRow,
} from './minimax.js';

export const MINIMAX_CLOUD_TABLE = 'minimax_accounts';
export const MINIMAX_CLOUD_MIGRATION = 'apps/engine/drizzle/0009_minimax_accounts.sql';
const SIGNIN_TTL_MS = 30 * 60_000;
const HTTP_TIMEOUT_MS = 20_000;

const CLIENT_ID = 'mcode-public';
const AUDIENCE = 'agent-backend';
const SCOPE = 'agent.default';
const USER_AGENT = 'MiniMaxCode';

const ORIGINS = {
  en: { account: 'https://account.minimax.io', identity: 'https://agent.minimax.io' },
  cn: { account: 'https://account.minimax.cn', identity: 'https://agent.minimax.cn' },
} as const;

type Region = keyof typeof ORIGINS;

const SIGNIN_STATUS_NAMES: Record<number, string> = {
  1: 'upcoming',
  2: 'claimable',
  3: 'claimed',
  4: 'disabled',
};

export class MinimaxGrantDeadError extends MinimaxError {
  constructor(message: string) {
    super(message, 'that account has to sign in again in a browser -- the stored chain is spent.');
  }
}

/** the credential record, exactly the shape the helper banks in
 *  credential.json (New-Credential) and MiniMax Code itself asserts on. */
export interface MinimaxCredential {
  readonly schemaVersion: 1;
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly tokenType: 'Bearer';
  readonly clientId: 'mcode-public';
  readonly scopes: readonly ['agent.default'];
  readonly audience: 'agent-backend';
  readonly expiresAtMs: number;
  readonly generation: number;
  readonly loginEpoch: string;
}

export interface MinimaxCloudAccount {
  readonly email: string;
  readonly owner: 'cloud' | 'laptop';
  /** true when this is the account MiniMax Code is holding live on
   *  the laptop. exactly one row is live; the cloud writes its head
   *  back into the laptop files after every rotation (minimax-live). */
  readonly isLive: boolean;
  /** encrypted credential-record JSON (v1.<iv>.<tag>.<ct>), null for
   *  laptop-only rows: the cloud stores no token for those, on purpose. */
  readonly credentialEnc: string | null;
  readonly expiresAtMs: number | null;
  readonly generation: number | null;
  readonly loginEpoch: string | null;
  readonly emailSource: string | null;
  readonly displayName: string | null;
  readonly realUserId: string | null;
  readonly buildEnv: string;
  readonly region: string;
  readonly grantDead: boolean;
  readonly grantDeadReason: string | null;
  readonly switchedAt: string | null;
  readonly savedAt: string | null;
}

export interface MinimaxCloudStore {
  listAccounts(): Promise<MinimaxCloudAccount[]>;
  findAccount(email: string): Promise<MinimaxCloudAccount | null>;
  /**
   * Run fn with this account's row locked (SELECT ... FOR UPDATE in a
   * transaction). fn receives the row as re-read under the lock and a
   * save() that persists a rotated credential + its metadata. The lock
   * is held across the network call, exactly like the helper's renew
   * lock -- a second holder that gets in afterwards sees the token
   * the first one wrote, not the stale one it read before it waited.
   */
  withAccountLock<T>(
    email: string,
    fn: (row: MinimaxCloudAccount, save: (cred: MinimaxCredential) => Promise<void>) => Promise<T>,
  ): Promise<T>;
  markGrantDead(email: string, reason: string): Promise<void>;
  /** persist a rotated credential outside a lock (the bank step
   *  already compared generations; the caller owns the decision). */
  updateCredential(email: string, cred: MinimaxCredential): Promise<void>;
  /** flip is_live to this email (and off every other row), stamping
   *  switched_at. a plain UPDATE, so it blocks on any renewal still
   *  holding the row lock -- the switch flips before it installs. */
  setLiveAccount(email: string): Promise<void>;
  /** the one row with is_live=true, or null when no switch has run. */
  getLiveAccount(): Promise<MinimaxCloudAccount | null>;
  /**
   * the one-time live-head sync: capture the laptop's live credential
   * into the db (owner='cloud', is_live=true). the guard is in the
   * UPDATE itself -- it applies only when the stored credential is
   * NULL, or the stored generation is not newer than the laptop's
   * AND the loginEpoch matches. returns false when the guard
   * refused (the db head is newer, or belongs to another chain),
   * and then nothing was overwritten.
   */
  syncLiveHead(email: string, cred: MinimaxCredential): Promise<boolean>;
}

export interface MinimaxCloudDeps {
  fetchFn?: typeof fetch;
  store?: MinimaxCloudStore;
  sleep?: (ms: number) => Promise<void>;
  /** the operator's zone; defaults to MINIMAX_SIGNIN_TIMEZONE, then Asia/Dhaka. */
  timezoneId?: string;
  /** claimMinimaxSigninCloud refuses live rows unless this is set --
   *  the live claim (minimax-live.ts) sets it, because it writes the
   *  new head back into the laptop files afterwards. */
  allowLive?: boolean;
  /** Optional safe live-account renewal hook (runs outside the DB row lock,
   *  taking the laptop auth.lock so the live account stays alive on read). */
  onLiveLapsed?: (email: string) => Promise<void>;
}

function timezoneId(deps: MinimaxCloudDeps): string {
  return deps.timezoneId ?? (process.env['MINIMAX_SIGNIN_TIMEZONE']?.trim() || 'Asia/Dhaka');
}

function originsFor(row: MinimaxCloudAccount): (typeof ORIGINS)[Region] {
  if (row.buildEnv !== 'prod') {
    throw new MinimaxError(
      `${row.email} names buildEnv '${row.buildEnv}', not 'prod' -- the cloud runner only knows the production origins`,
      'that profile was banked from a non-production MiniMax Code build; sign in again from the production app.',
    );
  }
  if (row.region !== 'en' && row.region !== 'cn') {
    throw new MinimaxError(
      `${row.email} names region '${row.region}' -- the cloud runner only knows 'en' and 'cn'`,
      'the helper only ever banks en/cn; this row was written by something else.',
    );
  }
  return ORIGINS[row.region as Region];
}

/** the two endpoints this row talks to. The env overrides are the
 *  helper's own (Get-MiniMaxNamespace reads the same names):
 *  MCODE_OAUTH_TOKEN_ENDPOINT and MINIMAX_IDENTITY_ORIGIN. They exist
 *  so a test can point the runner at a mock server instead of the
 *  real MiniMax -- and so an origin move never needs a code change. */
function endpointsFor(row: MinimaxCloudAccount): { tokenEndpoint: string; identityOrigin: string } {
  const origins = originsFor(row);
  return {
    tokenEndpoint: process.env['MCODE_OAUTH_TOKEN_ENDPOINT']?.trim() || `${origins.account}/oauth2/token`,
    identityOrigin: process.env['MINIMAX_IDENTITY_ORIGIN']?.trim() || origins.identity,
  };
}

export function assertCredentialContract(raw: unknown, where: string): MinimaxCredential {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new MinimaxError(`${where}: no credential record to check.`, 'the stored row is corrupt -- re-import the profile.');
  }
  const c = raw as Record<string, unknown>;
  for (const field of ['accessToken', 'refreshToken', 'tokenType', 'clientId', 'audience', 'expiresAtMs', 'generation', 'loginEpoch']) {
    if (c[field] === undefined || c[field] === null || c[field] === '') {
      throw new MinimaxError(
        `${where}: credential record is missing '${field}'`,
        'the stored row is corrupt -- re-import the profile.',
      );
    }
  }
  if (c['clientId'] !== CLIENT_ID || c['audience'] !== AUDIENCE || c['tokenType'] !== 'Bearer') {
    throw new MinimaxError(
      `${where}: credential contract drifted (clientId=${String(c['clientId'])} audience=${String(c['audience'])} tokenType=${String(c['tokenType'])}). expected ${CLIENT_ID} / ${AUDIENCE} / Bearer.`,
      'the stored row was written by something else -- re-import the profile.',
    );
  }
  const scopes = c['scopes'];
  if (!Array.isArray(scopes) || !scopes.includes(SCOPE)) {
    throw new MinimaxError(
      `${where}: credential scopes are ${JSON.stringify(scopes)}, which do not include '${SCOPE}'`,
      'the stored row is corrupt -- re-import the profile.',
    );
  }
  return {
    schemaVersion: 1,
    accessToken: String(c['accessToken']),
    refreshToken: String(c['refreshToken']),
    tokenType: 'Bearer',
    clientId: CLIENT_ID,
    scopes: [SCOPE],
    audience: AUDIENCE,
    expiresAtMs: Number(c['expiresAtMs']),
    generation: Number(c['generation']),
    loginEpoch: String(c['loginEpoch']),
  };
}

export function credentialFromRow(row: MinimaxCloudAccount): MinimaxCredential {
  if (!row.credentialEnc) {
    throw new MinimaxError(
      `${row.email} has no stored credential -- it is a laptop-only account`,
      'sync the live head into the db once (POST /api/minimax/live-sync), or claim it from the laptop monitor.',
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decryptToken(row.credentialEnc, tokenEncryptionKey()));
  } catch (err) {
    throw new MinimaxError(
      `${row.email}'s stored credential could not be decrypted -- ${(err as Error).message}`,
      'the row was written with a different TOKEN_ENCRYPTION_KEY, or it is corrupt. re-import the profile.',
    );
  }
  return assertCredentialContract(parsed, `the stored credential for ${row.email}`);
}

export function encryptCredential(cred: MinimaxCredential): string {
  return encryptToken(JSON.stringify(cred), tokenEncryptionKey());
}

// ---- the pg store ----------------------------------------------------------

function rowFromDb(r: Record<string, unknown>): MinimaxCloudAccount {
  return {
    email: String(r['email']),
    owner: r['owner'] === 'laptop' ? 'laptop' : 'cloud',
    isLive: r['is_live'] === true,
    credentialEnc: r['credential_enc'] === null ? null : String(r['credential_enc']),
    expiresAtMs: r['expires_at_ms'] === null ? null : Number(r['expires_at_ms']),
    generation: r['generation'] === null ? null : Number(r['generation']),
    loginEpoch: r['login_epoch'] === null ? null : String(r['login_epoch']),
    emailSource: r['email_source'] === null ? null : String(r['email_source']),
    displayName: r['display_name'] === null ? null : String(r['display_name']),
    realUserId: r['real_user_id'] === null ? null : String(r['real_user_id']),
    buildEnv: String(r['build_env'] ?? 'prod'),
    region: String(r['region'] ?? 'en'),
    grantDead: r['grant_dead'] === true,
    grantDeadReason: r['grant_dead_reason'] === null ? null : String(r['grant_dead_reason']),
    switchedAt: r['switched_at'] === null ? null : String(r['switched_at']),
    savedAt: r['saved_at'] === null ? null : String(r['saved_at']),
  };
}

const ACCOUNT_COLUMNS =
  'email, owner, is_live, credential_enc, expires_at_ms, generation, login_epoch, email_source, display_name, real_user_id, build_env, region, grant_dead, grant_dead_reason, switched_at, saved_at';

class PgMinimaxCloudStore implements MinimaxCloudStore {
  async listAccounts(): Promise<MinimaxCloudAccount[]> {
    try {
      const { rows } = await dbPool().query(`SELECT ${ACCOUNT_COLUMNS} FROM ${MINIMAX_CLOUD_TABLE} ORDER BY email`);
      return rows.map(rowFromDb);
    } catch (err) {
      throw describeDbError(err, [MINIMAX_CLOUD_TABLE], MINIMAX_CLOUD_MIGRATION);
    }
  }

  async findAccount(email: string): Promise<MinimaxCloudAccount | null> {
    try {
      const { rows } = await dbPool().query(`SELECT ${ACCOUNT_COLUMNS} FROM ${MINIMAX_CLOUD_TABLE} WHERE email = $1`, [email]);
      return rows.length === 0 ? null : rowFromDb(rows[0] as Record<string, unknown>);
    } catch (err) {
      throw describeDbError(err, [MINIMAX_CLOUD_TABLE], MINIMAX_CLOUD_MIGRATION);
    }
  }

  async withAccountLock<T>(
    email: string,
    fn: (row: MinimaxCloudAccount, save: (cred: MinimaxCredential) => Promise<void>) => Promise<T>,
  ): Promise<T> {
    const client = await dbPool().connect();
    try {
      // Session-level advisory lock prevents concurrent refreshes on the same email
      // without wrapping save() in a SQL transaction that would ROLLBACK a rotated
      // single-use refresh_token if a downstream API call (e.g. /signin/status 500) throws.
      await client.query(`SELECT pg_advisory_lock(hashtext('minimax:' || $1))`, [email]);
      try {
        let fresh: MinimaxCloudAccount;
        try {
          const { rows } = await client.query(
            `SELECT ${ACCOUNT_COLUMNS} FROM ${MINIMAX_CLOUD_TABLE} WHERE email = $1`,
            [email],
          );
          if (rows.length === 0) throw new MinimaxError(`no cloud account row for ${email}`, 'the profile was never imported -- import it first.');
          fresh = rowFromDb(rows[0] as Record<string, unknown>);
        } catch (err) {
          if (err instanceof MinimaxError) throw err;
          throw describeDbError(err, [MINIMAX_CLOUD_TABLE], MINIMAX_CLOUD_MIGRATION);
        }
        const save = async (cred: MinimaxCredential): Promise<void> => {
          await client.query(
            `UPDATE ${MINIMAX_CLOUD_TABLE} SET credential_enc = $2, expires_at_ms = $3, generation = $4, login_epoch = $5, grant_dead = false, grant_dead_reason = NULL, updated_at = now() WHERE email = $1`,
            [email, encryptCredential(cred), cred.expiresAtMs, cred.generation, cred.loginEpoch],
          );
        };
        return await fn(fresh, save);
      } finally {
        await client.query(`SELECT pg_advisory_unlock(hashtext('minimax:' || $1))`, [email]).catch(() => undefined);
      }
    } finally {
      client.release();
    }
  }

  async markGrantDead(email: string, reason: string): Promise<void> {
    try {
      await dbPool().query(
        `UPDATE ${MINIMAX_CLOUD_TABLE} SET grant_dead = true, grant_dead_reason = $2, updated_at = now() WHERE email = $1`,
        [email, reason],
      );
    } catch (err) {
      throw describeDbError(err, [MINIMAX_CLOUD_TABLE], MINIMAX_CLOUD_MIGRATION);
    }
  }

  async updateCredential(email: string, cred: MinimaxCredential): Promise<void> {
    try {
      const { rowCount } = await dbPool().query(
        `UPDATE ${MINIMAX_CLOUD_TABLE} SET credential_enc = $2, expires_at_ms = $3, generation = $4, login_epoch = $5, grant_dead = false, grant_dead_reason = NULL, updated_at = now() WHERE email = $1`,
        [email, encryptCredential(cred), cred.expiresAtMs, cred.generation, cred.loginEpoch],
      );
      if (rowCount === 0) throw new MinimaxError(`no cloud account row for ${email}`, 'the profile was never imported -- import it first.');
    } catch (err) {
      if (err instanceof MinimaxError) throw err;
      throw describeDbError(err, [MINIMAX_CLOUD_TABLE], MINIMAX_CLOUD_MIGRATION);
    }
  }

  async setLiveAccount(email: string): Promise<void> {
    const client = await dbPool().connect();
    try {
      await client.query('BEGIN');
      await client.query(`UPDATE ${MINIMAX_CLOUD_TABLE} SET is_live = false WHERE is_live = true`);
      const { rowCount } = await client.query(
        `UPDATE ${MINIMAX_CLOUD_TABLE} SET is_live = true, switched_at = now(), updated_at = now() WHERE email = $1`,
        [email],
      );
      if (rowCount === 0) {
        await client.query('ROLLBACK');
        throw new MinimaxError(`no cloud account row for ${email}`, 'the profile was never imported -- import it first.');
      }
      await client.query('COMMIT');
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // already rolled back or the connection is dead -- the error below is the one that matters.
      }
      if (err instanceof MinimaxError) throw err;
      throw describeDbError(err, [MINIMAX_CLOUD_TABLE], MINIMAX_CLOUD_MIGRATION);
    } finally {
      client.release();
    }
  }

  async getLiveAccount(): Promise<MinimaxCloudAccount | null> {
    try {
      const { rows } = await dbPool().query(`SELECT ${ACCOUNT_COLUMNS} FROM ${MINIMAX_CLOUD_TABLE} WHERE is_live = true LIMIT 1`);
      return rows.length === 0 ? null : rowFromDb(rows[0] as Record<string, unknown>);
    } catch (err) {
      throw describeDbError(err, [MINIMAX_CLOUD_TABLE], MINIMAX_CLOUD_MIGRATION);
    }
  }

  async syncLiveHead(email: string, cred: MinimaxCredential): Promise<boolean> {
    const client = await dbPool().connect();
    try {
      await client.query('BEGIN');
      // clear the old live flag first: the partial unique index
      // allows at most one live row, so the guarded UPDATE below
      // would fail while another row is still live.
      await client.query(`UPDATE ${MINIMAX_CLOUD_TABLE} SET is_live = false WHERE is_live = true AND email <> $1`, [email]);
      const { rowCount } = await client.query(
        `UPDATE ${MINIMAX_CLOUD_TABLE}
           SET credential_enc = $2, expires_at_ms = $3, generation = $4, login_epoch = $5,
               owner = 'cloud', is_live = true, grant_dead = false, grant_dead_reason = NULL,
               switched_at = now(), updated_at = now()
           WHERE email = $1
             AND (credential_enc IS NULL
                  OR (generation IS NOT NULL AND generation <= $4 AND login_epoch = $5))`,
        [email, encryptCredential(cred), cred.expiresAtMs, cred.generation, cred.loginEpoch],
      );
      if ((rowCount ?? 0) === 0) {
        await client.query('ROLLBACK');
        return false;
      }
      await client.query('COMMIT');
      return true;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // already rolled back or the connection is dead -- the error below is the one that matters.
      }
      throw describeDbError(err, [MINIMAX_CLOUD_TABLE], MINIMAX_CLOUD_MIGRATION);
    } finally {
      client.release();
    }
  }
}

let defaultStore: MinimaxCloudStore | null = null;

function store(deps: MinimaxCloudDeps): MinimaxCloudStore {
  if (deps.store) return deps.store;
  if (!defaultStore) defaultStore = new PgMinimaxCloudStore();
  return defaultStore;
}

function fetchFn(deps: MinimaxCloudDeps): typeof fetch {
  return deps.fetchFn ?? fetch;
}

function sleep(deps: MinimaxCloudDeps, ms: number): Promise<void> {
  if (deps.sleep) return deps.sleep(ms);
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function jitter(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

// ---- http ------------------------------------------------------------------

interface MiniMaxFormResult {
  status: number;
  body: Record<string, unknown> | null;
  error: string | null;
  errorDescription: string | null;
}

/** POST a form body, mirroring Invoke-MiniMaxForm: a transport failure
 *  is a RESULT (status 0, error 'transport_failure'), never a throw --
 *  the caller decides what a dead network means for its token. */
async function postForm(
  url: string,
  fields: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<MiniMaxFormResult> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
  } catch (err) {
    return {
      status: 0,
      body: null,
      error: 'transport_failure',
      errorDescription: `the MiniMax endpoint ${url} could not be reached -- ${(err as Error).message}`,
    };
  }
  return readFormResult(url, response);
}

async function readFormResult(url: string, response: Response): Promise<MiniMaxFormResult> {
  const text = await response.text();
  let parsed: Record<string, unknown> | null = null;
  if (text.trim()) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new MinimaxError(
        `the MiniMax endpoint ${url} answered HTTP ${response.status} with something that is not json: ${text.slice(0, 200)}`,
        'MiniMax changed the shape of its answer.',
      );
    }
  }
  return {
    status: response.status,
    body: parsed,
    error: parsed && typeof parsed['error'] === 'string' ? parsed['error'] : null,
    errorDescription: parsed && typeof parsed['error_description'] === 'string' ? parsed['error_description'] : null,
  };
}

async function bearerJson(
  url: string,
  method: 'GET' | 'POST',
  accessToken: string,
  body: string | null,
  fetchImpl: typeof fetch,
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    const now = Date.now();
    const second = String(Math.floor(now / 1000));
    const parsedUrl = new URL(url);
    const md5 = (s: string) => createHash('md5').update(s).digest('hex');
    const signedPath = `${parsedUrl.pathname}${parsedUrl.search}`;
    const yyBody = body ?? '{}';
    const sigBody = body ?? '';
    response = await fetchImpl(url, {
      method,
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'user-agent': USER_AGENT,
        authorization: `Bearer ${accessToken}`,
        yy: md5(`${encodeURIComponent(signedPath)}_${yyBody}${md5(String(now))}ooui`),
        'x-timestamp': second,
        'x-signature': md5(`${second}I*7Cf%WZ#S&%1RlZJ&C2${sigBody}`),
      },
      ...(body === null ? {} : { body }),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
  } catch (err) {
    throw new MinimaxError(
      `the MiniMax endpoint at ${url} could not be reached -- ${(err as Error).message}`,
      'the network is down or MiniMax is unreachable; nothing was spent, retry.',
    );
  }
  const text = await response.text();
  if (response.status === 401) {
    throw new MinimaxError(
      `MiniMax rejected this profile's token (HTTP 401) -- renew it before its check-in can be read.`,
      'the stored chain lapsed; the next read renews it, or the account needs a fresh sign-in.',
    );
  }
  if (response.status !== 200) {
    throw new MinimaxError(
      `the MiniMax endpoint at ${url} answered HTTP ${response.status}: ${text.slice(0, 200)}`,
      'MiniMax changed the shape of its answer.',
    );
  }
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new MinimaxError(
      `the MiniMax endpoint at ${url} answered HTTP 200 with something that is not json: ${text.slice(0, 200)}`,
      'MiniMax changed the shape of its answer.',
    );
  }
}

// ---- the token grant ---------------------------------------------------------

async function refreshGrant(
  cred: MinimaxCredential,
  tokenEndpoint: string,
  fetchImpl: typeof fetch,
): Promise<MinimaxCredential> {
  const result = await postForm(
    tokenEndpoint,
    {
      grant_type: 'refresh_token',
      refresh_token: cred.refreshToken,
      client_id: CLIENT_ID,
      scope: SCOPE,
      audience: AUDIENCE,
    },
    fetchImpl,
  );
  const ok = result.status === 200 && result.body && !result.error;
  if (!ok) {
    if (result.error === 'transport_failure') {
      // the request never got through, so the saved refresh_token is
      // still valid. saying "sign in again" here would throw away a
      // good grant.
      throw new MinimaxError(
        `could not reach the MiniMax token endpoint to refresh the stored account -- ${result.errorDescription ?? ''} the saved refresh_token was not used and is still valid; retry once the network is back.`,
        'the network is down or MiniMax is unreachable; nothing was spent.',
      );
    }
    const failure = `refreshing the stored MiniMax token failed (HTTP ${result.status} ${result.error ?? ''} ${result.errorDescription ?? ''}).`;
    if (result.error === 'invalid_grant') {
      throw new MinimaxGrantDeadError(
        `${failure} the token endpoint refused the saved refresh_token, so that account has to sign in again.`,
      );
    }
    throw new MinimaxError(failure, 'MiniMax refused the refresh; the account may need a fresh sign-in.');
  }
  const body = result.body as Record<string, unknown>;
  if (typeof body['access_token'] !== 'string' || typeof body['expires_in'] !== 'number') {
    throw new MinimaxError(
      `the token endpoint answered the refresh grant without access_token/expires_in: ${JSON.stringify(body).slice(0, 200)}`,
      'MiniMax changed the shape of its answer.',
    );
  }
  const now = Date.now();
  return {
    schemaVersion: 1,
    accessToken: body['access_token'],
    // a refresh that answers without a new refresh_token keeps the old
    // one -- the helper's fallback, same line.
    refreshToken: typeof body['refresh_token'] === 'string' ? body['refresh_token'] : cred.refreshToken,
    tokenType: 'Bearer',
    clientId: CLIENT_ID,
    scopes: [SCOPE],
    audience: AUDIENCE,
    expiresAtMs: now + body['expires_in'] * 1000,
    generation: cred.generation,
    loginEpoch: cred.loginEpoch,
  };
}

// ---- the daily check-in ------------------------------------------------------

interface SigninPanel {
  scene: number;
  today: { dayNo: number; status: number; points: number; bonusPoints: number };
  claimedDays: number;
}

/** the envelope: base_resp.status_code 0 plus a data object -- exactly
 *  what the desktop app asserts before it will draw the panel. */
function assertSigninData(body: Record<string, unknown>, where: string): Record<string, unknown> {
  const base = body['base_resp'];
  if (base && typeof base === 'object' && !Array.isArray(base)) {
    const code = (base as Record<string, unknown>)['status_code'];
    if (typeof code === 'number' && code !== 0) {
      const message = typeof (base as Record<string, unknown>)['status_msg'] === 'string' ? String((base as Record<string, unknown>)['status_msg']) : 'no message';
      throw new MinimaxError(
        `MiniMax refused the daily check-in request at ${where} (base_resp.status_code ${code}): ${message}`,
        'MiniMax refused the request; the account may need a fresh sign-in.',
      );
    }
  }
  if (!body['data'] || typeof body['data'] !== 'object') {
    throw new MinimaxError(`the daily check-in answer from ${where} carried no data.`, 'MiniMax changed the shape of its answer.');
  }
  return body['data'] as Record<string, unknown>;
}

/** the seven-day panel, validated the way the desktop app validates it
 *  before it draws anything: scene 0-4, exactly seven days, unique
 *  integer day_no 1-7, non-negative points, status 1-4, at most one
 *  claimable day, exactly one today. A panel the app itself would
 *  refuse is a shape change, not a state to guess at. */
function convertToSigninPanel(data: Record<string, unknown>, where: string): SigninPanel {
  const scene = typeof data['scene'] === 'number' ? data['scene'] : -1;
  if (scene < 0 || scene > 4) {
    throw new MinimaxError(`the check-in panel from ${where} reported scene ${scene}, outside 0-4 -- MiniMax changed the panel shape.`, 'MiniMax changed the panel shape.');
  }
  const days = Array.isArray(data['days']) ? (data['days'] as unknown[]) : [];
  if (days.length !== 7) {
    throw new MinimaxError(`the check-in panel from ${where} carried ${days.length} day(s) instead of 7 -- MiniMax changed the panel shape.`, 'MiniMax changed the panel shape.');
  }
  let today: SigninPanel['today'] | null = null;
  let claimable = 0;
  let claimed = 0;
  const seen = new Set<number>();
  for (const dayRaw of days) {
    if (!dayRaw || typeof dayRaw !== 'object' || Array.isArray(dayRaw)) {
      throw new MinimaxError(`the check-in panel from ${where} carried a day that is not an object.`, 'MiniMax changed the panel shape.');
    }
    const day = dayRaw as Record<string, unknown>;
    const dayNo = typeof day['day_no'] === 'number' ? day['day_no'] : -1;
    if (dayNo < 1 || dayNo > 7 || seen.has(dayNo)) {
      throw new MinimaxError(`the check-in panel from ${where} repeated or misplaced day_no ${dayNo}.`, 'MiniMax changed the panel shape.');
    }
    seen.add(dayNo);
    const status = typeof day['status'] === 'number' ? day['status'] : -1;
    if (status < 1 || status > 4) {
      throw new MinimaxError(`day ${dayNo} of the check-in panel from ${where} has status ${status}, outside 1-4.`, 'MiniMax changed the panel shape.');
    }
    const points = typeof day['points'] === 'number' ? day['points'] : -1;
    if (points < 0) {
      throw new MinimaxError(`day ${dayNo} of the check-in panel from ${where} carries negative points (${points}).`, 'MiniMax changed the panel shape.');
    }
    const bonus = typeof day['bonus_points'] === 'number' ? day['bonus_points'] : 0;
    if (status === 2) claimable += 1;
    if (status === 3) claimed += 1;
    if (day['is_today'] === true) {
      if (today) {
        throw new MinimaxError(`the check-in panel from ${where} marks more than one day as today.`, 'MiniMax changed the panel shape.');
      }
      today = { dayNo, status, points, bonusPoints: bonus };
    }
  }
  if (claimable > 1) {
    throw new MinimaxError(`the check-in panel from ${where} marks ${claimable} days claimable, which MiniMax's own reader refuses.`, 'MiniMax changed the panel shape.');
  }
  if (!today) {
    throw new MinimaxError(`the check-in panel from ${where} marks no day as today, so there is no check-in state for today.`, 'MiniMax changed the panel shape.');
  }
  return { scene, today, claimedDays: claimed };
}

interface CreditSummary {
  total: number;
  free: number | null;
  purchased: number | null;
}

async function readCreditSummary(accessToken: string, identityOrigin: string, fetchImpl: typeof fetch): Promise<CreditSummary> {
  const body = await bearerJson(`${identityOrigin}/matrix/api/v1/commerce/get_membership_info`, 'POST', accessToken, '{}', fetchImpl);
  const base = body['base_resp'];
  if (!base || typeof base !== 'object' || (base as Record<string, unknown>)['status_code'] !== 0) {
    const msg = base && typeof base === 'object' && typeof (base as Record<string, unknown>)['status_msg'] === 'string' ? String((base as Record<string, unknown>)['status_msg']) : 'no base_resp';
    throw new MinimaxError(`MiniMax refused the membership request: ${msg}`, 'MiniMax refused the request.');
  }
  const summary = body['op_credit_summary'];
  if (!summary || typeof summary !== 'object' || (summary as Record<string, unknown>)['total_remaining_amount'] === undefined) {
    throw new MinimaxError('the membership answer carried no op_credit_summary.total_remaining_amount -- MiniMax changed the shape, so the pool is not guessed.', 'MiniMax changed the shape of its answer.');
  }
  const s = summary as Record<string, unknown>;
  return {
    total: Number(s['total_remaining_amount']),
    free: s['free_remaining_amount'] === undefined ? null : Number(s['free_remaining_amount']),
    purchased: s['purchased_remaining_amount'] === undefined ? null : Number(s['purchased_remaining_amount']),
  };
}

function newSigninRow(
  email: string,
  panel: SigninPanel | null,
  credits: CreditSummary | null,
  creditsDetail: string | null,
): MinimaxSigninRow {
  return {
    email,
    status: panel ? ((SIGNIN_STATUS_NAMES[panel.today.status] ?? 'unreadable') as MinimaxSigninRow['status']) : 'unreadable',
    dayNo: panel ? panel.today.dayNo : null,
    points: panel ? panel.today.points : null,
    bonusPoints: panel ? panel.today.bonusPoints : null,
    claimedDays: panel ? panel.claimedDays : null,
    scene: panel ? panel.scene : null,
    detail: null,
    creditsTotal: credits ? credits.total : null,
    creditsFree: credits ? credits.free : null,
    creditsPurchased: credits ? credits.purchased : null,
    creditsDetail,
  };
}

/**
 * Which token to read (or claim) a profile's check-in with. The DB row
 * is the source, and a lapsed token is renewed through the same grant
 * rotation `refresh` runs -- that rotation is also what keeps an idle
 * chain alive, so this pass doubles as a keepalive. The renewal
 * re-checks the expiry UNDER the row lock, so a chain another holder
 * renewed in the meantime is left alone instead of being rotated a
 * second time. A laptop-only row has no token to resolve at all.
 * A LIVE row is never renewed here -- unless the caller is the
 *  claim (allowLiveRenewal): the claim IS the live row's renewal
 *  path, and it writes the new head back into the laptop files
 *  afterwards. a lapsed live token on the READ path answers "claim
 *  to renew" instead, because the new head would have nowhere to go
 *  (the laptop files hold the old one).
 */
async function resolveAccessToken(
  row: MinimaxCloudAccount,
  save: (cred: MinimaxCredential) => Promise<void>,
  fetchImpl: typeof fetch,
  allowLiveRenewal = false,
): Promise<string> {
  const cred = credentialFromRow(row);
  if (cred.expiresAtMs > Date.now()) return cred.accessToken;
  if (row.isLive && !allowLiveRenewal) {
    throw new MinimaxError(
      `${row.email} is the live account and its token lapsed -- the cloud does not renew it on read; claim to renew (the live claim writes the new head back into the laptop files)`,
      'claim it (POST /api/minimax/signin-claim) -- the live claim renews the token and writes the new head back to the laptop.',
    );
  }
  const fresh = await refreshGrant(cred, endpointsFor(row).tokenEndpoint, fetchImpl);
  await save(fresh);
  return fresh.accessToken;
}

/**
 * renew one account's credential through the grant rotation and
 * persist the new head. a fresh credential is returned as-is, never
 * rotated. the live-claim and switch paths use this (minimax-live.ts);
 * the read path never calls it for live rows.
 */
export async function renewCloudCredential(
  email: string,
  deps: MinimaxCloudDeps = {},
): Promise<MinimaxCredential> {
  const st = store(deps);
  const fetchImpl = fetchFn(deps);
  return st.withAccountLock(email, async (fresh, save) => {
    if (fresh.grantDead) {
      throw new MinimaxError(
        `${email} needs a fresh sign-in: ${fresh.grantDeadReason ?? 'MiniMax refused the stored chain.'}`,
        'sign in again from the laptop monitor, then re-import the profile.',
      );
    }
    const cred = credentialFromRow(fresh);
    if (cred.expiresAtMs > Date.now()) return cred;
    const renewed = await refreshGrant(cred, endpointsFor(fresh).tokenEndpoint, fetchImpl);
    await save(renewed);
    return renewed;
  });
}

export async function getCloudAccount(
  email: string,
  deps: MinimaxCloudDeps = {},
): Promise<MinimaxCloudAccount | null> {
  return store(deps).findAccount(email.trim().toLowerCase());
}

export async function updateCloudCredential(
  email: string,
  cred: MinimaxCredential,
  deps: MinimaxCloudDeps = {},
): Promise<void> {
  await store(deps).updateCredential(email.trim().toLowerCase(), cred);
}

export async function getLiveAccount(deps: MinimaxCloudDeps = {}): Promise<MinimaxCloudAccount | null> {
  return store(deps).getLiveAccount();
}

export async function setLiveAccount(email: string, deps: MinimaxCloudDeps = {}): Promise<void> {
  await store(deps).setLiveAccount(email.trim().toLowerCase());
}

export async function syncLiveHead(
  email: string,
  cred: MinimaxCredential,
  deps: MinimaxCloudDeps = {},
): Promise<boolean> {
  return store(deps).syncLiveHead(email.trim().toLowerCase(), cred);
}

async function readPanel(
  accessToken: string,
  identityOrigin: string,
  tz: string,
  fetchImpl: typeof fetch,
): Promise<SigninPanel> {
  const body = await bearerJson(
    `${identityOrigin}/minimax-cloud/api/v1/signin/status?timezone_id=${encodeURIComponent(tz)}`,
    'GET',
    accessToken,
    null,
    fetchImpl,
  );
  return convertToSigninPanel(assertSigninData(body, 'signin/status'), 'signin/status');
}

async function getSigninRow(
  row: MinimaxCloudAccount,
  deps: MinimaxCloudDeps,
): Promise<MinimaxSigninRow> {
  const tz = timezoneId(deps);
  const fetchImpl = fetchFn(deps);
  if (row.owner === 'laptop') {
    const r = newSigninRow(row.email, null, null, null);
    return {
      ...r,
      status: null,
      detail: 'the MiniMax Code app on the laptop holds this account -- the cloud stores no token for it, so claim it from the laptop monitor.',
    };
  }
  if (row.grantDead) {
    const r = newSigninRow(row.email, null, null, null);
    return { ...r, status: null, detail: row.grantDeadReason ?? 'MiniMax refused the stored chain -- sign in again.' };
  }
  const st = store(deps);
  try {
    if (row.isLive && deps.onLiveLapsed && credentialFromRow(row).expiresAtMs <= Date.now()) {
      await deps.onLiveLapsed(row.email);
    }
    return await st.withAccountLock(row.email, async (fresh, save) => {
      const endpoints = endpointsFor(fresh);
      const token = await resolveAccessToken(fresh, save, fetchImpl);
      let panel: SigninPanel | null = null;
      let panelDetail: string | null = null;
      try {
        panel = await readPanel(token, endpoints.identityOrigin, tz, fetchImpl);
      } catch (err) {
        panelDetail = (err as Error).message;
      }
      let credits: CreditSummary | null = null;
      let creditsDetail: string | null = null;
      try {
        if (panel) await sleep(deps, jitter(150, 320));
        credits = await readCreditSummary(token, endpoints.identityOrigin, fetchImpl);
      } catch (err) {
        creditsDetail = (err as Error).message;
      }
      return {
        ...newSigninRow(fresh.email, panel, credits, creditsDetail),
        status: panel ? ((SIGNIN_STATUS_NAMES[panel.today.status] ?? 'unreadable') as MinimaxSigninRow['status']) : null,
        detail: panelDetail,
      };
    });
  } catch (err) {
    if (err instanceof MinimaxGrantDeadError) {
      try {
        await st.markGrantDead(row.email, err.message);
      } catch {
        // the flag is bookkeeping; the row already carries the sentence.
      }
    }
    const r = newSigninRow(row.email, null, null, null);
    return { ...r, status: null, detail: (err as Error).message };
  }
}

// ---- the report ------------------------------------------------------------

let signinCache: { at: number; report: MinimaxSigninReport } | null = null;
let signinInflight: Promise<MinimaxSigninReport> | null = null;

function buildSigninReport(rows: readonly MinimaxSigninRow[], tz: string): MinimaxSigninReport {
  return {
    checkedAt: new Date().toISOString(),
    timezoneId: tz,
    rows,
    counts: {
      profiles: rows.length,
      claimedToday: rows.filter((r) => r.status === 'claimed').length,
      claimable: rows.filter((r) => r.status === 'claimable').length,
      unreadable: rows.filter((r) => r.detail).length,
    },
  };
}

/**
 * Read every cloud account's daily check-in panel. This really is an
 * action, not a pure read: MiniMax rotates refresh tokens, so a lapsed
 * profile must be renewed before its panel can be fetched -- which is
 * why it runs through the same single-flight slot as the claim and why
 * the answer is cached for minutes. A failed read keeps the last good
 * report (the helper's rule); a first read with no good report fails
 * loudly instead of answering an empty panel.
 */
export async function readMinimaxSigninCloud(fresh = false, deps: MinimaxCloudDeps = {}): Promise<MinimaxSigninReport> {
  if (!fresh && signinCache) {
    if (Date.now() - signinCache.at >= SIGNIN_TTL_MS && !signinInflight) {
      signinInflight = readMinimaxSigninCloud(true, deps)
        .catch((err) => {
          console.warn('[minimax-cloud] background refresh failed:', err);
          return signinCache!.report;
        })
        .finally(() => {
          signinInflight = null;
        });
    }
    return signinCache.report;
  }
  let inflight = signinInflight;
  if (!inflight) {
    inflight = (async () => {
      const accounts = await store(deps).listAccounts();
      if (accounts.length === 0) {
        throw new MinimaxError(
          'the minimax_accounts table is empty -- no MiniMax profile has been imported yet',
          `run monitor/scripts/import-minimax-profiles.mjs once (it reads the laptop pool, encrypts each profile with TOKEN_ENCRYPTION_KEY and inserts it), then read again.`,
        );
      }
      const rows: MinimaxSigninRow[] = [];
      for (let i = 0; i < accounts.length; i++) {
        if (i > 0) await sleep(deps, jitter(350, 700));
        rows.push(await getSigninRow(accounts[i] as MinimaxCloudAccount, deps));
      }
      const report = buildSigninReport(rows, timezoneId(deps));
      signinCache = { at: Date.now(), report };
      return report;
    })().finally(() => {
      signinInflight = null;
    });
    signinInflight = inflight;
  }
  return inflight;
}

// ---- the claim ---------------------------------------------------------------

let claimInFlight: Map<string, Promise<MinimaxSigninClaimResult>> | null = null;

function claimSlot(email: string): Map<string, Promise<MinimaxSigninClaimResult>> {
  if (!claimInFlight) claimInFlight = new Map();
  return claimInFlight;
}

/** wait for a claim already running for this email, if any. the
 *  switch waits for claims before taking its lock, and the live
 *  claim waits for switches the same way -- each side waits for the
 *  other kind first, never after, so they cannot deadlock. */
export async function waitForClaim(email: string): Promise<void> {
  const slot = claimInFlight?.get(email.trim().toLowerCase());
  if (slot) await slot.catch(() => undefined);
}

/** Claim today's daily check-in reward for one cloud account. Same
 *  single-flight slot as the read: it rotates that profile's token
 *  first when the chain has lapsed, so it must not race another
 *  action on the same account. A second claim for the same email
 *  waits for the first to settle and then runs on its own -- MiniMax
 *  answers it AlreadyClaimed, which is the honest result (the helper
 *  queues the same way in runAction). */
export async function claimMinimaxSigninCloud(
  email: string | undefined,
  deps: MinimaxCloudDeps = {},
): Promise<MinimaxSigninClaimResult> {
  if (!email || !email.trim()) {
    throw new MinimaxError(
      'claiming a MiniMax check-in needs an account email',
      'profiles are keyed by account email only -- MiniMax reports no email for google-bound accounts, so type the address you are claiming for',
    );
  }
  const profile = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(profile)) {
    throw new MinimaxError(`"${email}" is not an account email`, 'profiles are keyed by account email only.');
  }
  const slot = claimSlot(profile);
  const previous = slot.get(profile);
  const runClaim = async (): Promise<MinimaxSigninClaimResult> => {
    const st = store(deps);
    const found = await st.findAccount(profile);
    if (!found) {
      throw new MinimaxError(
        `${profile} is not a cloud account -- it has no row in minimax_accounts`,
        'claim it from the laptop monitor, or import the profile first.',
      );
    }
    if (found.owner === 'laptop') {
      throw new MinimaxError(
        `${profile} is the sign-in MiniMax Code is holding on the laptop -- the cloud stores no token for it`,
        'sync the live head into the db once (POST /api/minimax/live-sync), then claim it from the cloud.',
      );
    }
    if (found.isLive && !deps.allowLive) {
      // a plain claim would rotate the db head and leave the laptop
      // files on the spent token. the live claim (minimax-live.ts)
      // passes allowLive because it writes the new head back.
      throw new MinimaxError(
        `${profile} is the live account -- a plain claim would rotate its chain without writing the new head back into the laptop files`,
        'claim it through the live-claim route (POST /api/minimax/signin-claim handles live rows itself), which syncs the head first and writes the new head back.',
      );
    }
    if (found.grantDead) {
      throw new MinimaxError(
        `${profile} needs a fresh sign-in: ${found.grantDeadReason ?? 'MiniMax refused the stored chain.'}`,
        'sign in again from the laptop monitor, then re-import the profile.',
      );
    }
    const tz = timezoneId(deps);
    const fetchImpl = fetchFn(deps);
    let result: MinimaxSigninClaimResult;
    try {
      result = await st.withAccountLock(profile, async (fresh, save) => {
        const endpoints = endpointsFor(fresh);
        // the claim renews a lapsed live token too (allowLiveRenewal):
        // the claim IS the live row's renewal path, and the live
        // claim writes the new head back into the laptop files after.
        const token = await resolveAccessToken(fresh, save, fetchImpl, true);
        const body = await bearerJson(
          `${endpoints.identityOrigin}/minimax-cloud/api/v1/signin/claim?timezone_id=${encodeURIComponent(tz)}`,
          'POST',
          token,
          null,
          fetchImpl,
        );
        const data = assertSigninData(body, 'signin/claim');
        const claimId = typeof data['claim_id'] === 'string' ? data['claim_id'] : '';
        if (!claimId) {
          throw new MinimaxError('the daily check-in claim answered without a claim_id -- MiniMax changed the claim shape.', 'MiniMax changed the claim shape.');
        }
        const claimResult = typeof data['claim_result'] === 'number' ? data['claim_result'] : -1;
        if (claimResult !== 1 && claimResult !== 2) {
          throw new MinimaxError(`the daily check-in claim answered claim_result ${claimResult}, which is neither Claimed (1) nor AlreadyClaimed (2).`, 'MiniMax changed the claim shape.');
        }
        const dayNo = typeof data['day_no'] === 'number' ? data['day_no'] : -1;
        if (dayNo < 1 || dayNo > 7) {
          throw new MinimaxError(`the daily check-in claim answered day_no ${dayNo}, outside the seven-day cycle.`, 'MiniMax changed the claim shape.');
        }
        const points = typeof data['points'] === 'number' ? data['points'] : -1;
        if (points < 0) {
          throw new MinimaxError(`the daily check-in claim answered negative points (${points}).`, 'MiniMax changed the claim shape.');
        }
        if (!data['panel'] || typeof data['panel'] !== 'object') {
          throw new MinimaxError('the daily check-in claim came back without the panel it moved.', 'MiniMax changed the claim shape.');
        }
        const panel = convertToSigninPanel(data['panel'] as Record<string, unknown>, 'signin/claim');
        const alreadyClaimed = claimResult === 2;
        let credits: CreditSummary | null = null;
        let creditsDetail: string | null = null;
        try {
          credits = await readCreditSummary(token, endpoints.identityOrigin, fetchImpl);
        } catch (err) {
          creditsDetail = (err as Error).message;
        }
        const row = newSigninRow(fresh.email, panel, credits, creditsDetail);
        return {
          ok: true,
          action: 'signin-claimed',
          profile: fresh.email,
          message: alreadyClaimed
            ? `${fresh.email} had already checked in for day ${dayNo} today -- nothing was claimed.`
            : `checked ${fresh.email} in for day ${dayNo} (+${points} points).`,
          generation: fresh.generation,
          alreadyClaimed,
          dayNo,
          points,
          row,
        } satisfies MinimaxSigninClaimResult;
      });
    } catch (err) {
      if (err instanceof MinimaxGrantDeadError) {
        try {
          await st.markGrantDead(profile, err.message);
        } catch {
          // bookkeeping only; the error already carries the sentence.
        }
      }
      throw err;
    }

    // Keep the signin cache in sync so the next GET /api/minimax/signin
    // sees the claimed row without rotating every lapsed token again.
    if (signinCache && result.row) {
      const row = result.row;
      const updatedRows = signinCache.report.rows.map((r) => (r.email === row.email ? row : r));
      signinCache = {
        at: Date.now(),
        report: {
          ...signinCache.report,
          rows: updatedRows,
          counts: {
            ...signinCache.report.counts,
            claimedToday: updatedRows.filter((r) => r.status === 'claimed').length,
            claimable: updatedRows.filter((r) => r.status === 'claimable').length,
          },
        },
      };
    } else {
      signinCache = null;
    }
    return result;
  };
  // Chain onto a claim already running for this email: the second
  // caller waits for the first to settle and then runs on its own
  // (MiniMax answers it AlreadyClaimed). The slot entry is only
  // cleared by the promise that currently owns it, so a chained
  // caller never drops a newer claim's slot. .then(onF, onR) -- not
  // .finally: a floating .finally-derived promise would reject
  // unhandled whenever the claim itself rejects.
  const promise = previous ? previous.then(runClaim, runClaim) : runClaim();
  slot.set(profile, promise);
  promise.then(
    () => {
      if (slot.get(profile) === promise) slot.delete(profile);
    },
    () => {
      if (slot.get(profile) === promise) slot.delete(profile);
    },
  );
  return promise;
}

/** Which side owns one account's chain, for the router in server.ts:
 *  'cloud' (a DB row the cloud rotates), 'laptop' (a laptop-only row
 *  the cloud must never touch), or null (no row -- the laptop helper
 *  path owns it, if it exists at all). A dead database must not break
 *  the laptop path, so the caller treats DbUnavailableError as "no
 *  row" and falls through to the helper. */
export async function findCloudAccountOwner(
  email: string,
  deps: MinimaxCloudDeps = {},
): Promise<'cloud' | 'laptop' | null> {
  const found = await store(deps).findAccount(email.trim().toLowerCase());
  return found ? found.owner : null;
}

/**
 * Cloud status read for `/api/minimax/status` and `accounts-pool` health:
 * reads the imported `minimax_accounts` rows from Supabase without touching
 * `SECTION_MINIMAX_HELPER`. Live laptop app state stays honest (`running: false`,
 * `signedIn: false`) since the cloud has no local `~/.minimax` dir.
 */
export async function readMinimaxCloud(
  _fresh = false,
  deps: MinimaxCloudDeps = {},
): Promise<MinimaxReport> {
  const nowMs = Date.now();
  const accounts = await store(deps).listAccounts();
  if (accounts.length === 0) {
    throw new MinimaxError(
      'the minimax_accounts table is empty -- no MiniMax profile has been imported yet',
      'run monitor/scripts/import-minimax-profiles.mjs once (or set SECTION_MINIMAX_HELPER on the laptop), then reload.',
    );
  }

  const profiles: MinimaxProfile[] = accounts.map((acc) => {
    const expiresAtMs = acc.expiresAtMs;
    const expiresInSeconds = expiresAtMs !== null ? Math.floor((expiresAtMs - nowMs) / 1000) : null;
    const expired = expiresInSeconds !== null ? expiresInSeconds <= 0 : false;
    return {
      email: acc.email,
      state: acc.grantDead ? 'dead' : acc.isLive ? 'ready' : expired ? 'expired' : 'ready',
      isActive: acc.isLive,
      isLive: acc.isLive,
      expired,
      grantDead: acc.grantDead,
      grantDeadReason: acc.grantDeadReason,
      expiresAt: expiresAtMs !== null ? new Date(expiresAtMs).toISOString() : null,
      expiresInSeconds,
      tokenFingerprint: null,
      generation: acc.generation,
      displayName: acc.displayName,
      realUserID: acc.realUserId,
      emailSource: acc.emailSource,
      savedAt: acc.savedAt,
      switchedAt: acc.switchedAt,
      folder: `db:${acc.owner}`,
    };
  });

  const liveProfile = profiles.find((p) => p.isLive) ?? null;

  return {
    checkedAt: new Date(nowMs).toISOString(),
    app: { running: false, windows: null },
    active: liveProfile?.email ?? null,
    live: {
      signedIn: Boolean(liveProfile),
      status: liveProfile ? (liveProfile.expired ? 'expired' : 'valid') : null,
      email: liveProfile?.email ?? null,
      generation: liveProfile?.generation ?? null,
      expiresAt: liveProfile?.expiresAt ?? null,
      expiresInSeconds: liveProfile?.expiresInSeconds ?? null,
      expired: liveProfile?.expired ?? false,
      tokenFingerprint: null,
      stateFile: null,
      credentialFile: null,
      displayName: liveProfile?.displayName ?? null,
      realUserID: liveProfile?.realUserID ?? null,
      identityError: null,
      detail: liveProfile
        ? 'live account (cloud db + laptop-main synced)'
        : 'cloud db pool (no live account marked in db)',
    },
    profiles,
    counts: { profiles: profiles.length, signedIn: Boolean(liveProfile) },
    helper: 'cloud-db (minimax_accounts)',
    accountRoot: null,
    namespaceHome: null,
    rebankedProfile: null,
    login: cloudLoginPhase,
  };
}

// ---- cloud device-code OAuth sign-in --------------------------------------

interface CloudLoginPhase {
  readonly phase: string;
  readonly url: string | null;
  readonly code: string | null;
  readonly email: string | null;
  readonly message: string;
  readonly updatedAt: string;
}

const LOGIN_STALE_MS = 5 * 60_000;
let cloudLoginPhase: CloudLoginPhase | null = null;
let cloudLoginAbort: AbortController | null = null;

export function cloudLoginInProgress(): boolean {
  return cloudLoginPhase?.phase === 'waiting' && cloudLoginAbort !== null;
}

function base64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function upsertCloudCredential(email: string, cred: MinimaxCredential): Promise<{ isLive: boolean; generation: number }> {
  const existing = await getCloudAccount(email);
  const generation = (existing?.generation ?? 0) + 1;
  const withGen: MinimaxCredential = { ...cred, generation };
  const enc = encryptCredential(withGen);
  if (existing) {
    await dbPool().query(
      `UPDATE ${MINIMAX_CLOUD_TABLE}
          SET credential_enc = $2,
              expires_at_ms = $3,
              generation = $4,
              login_epoch = $5,
              owner = 'cloud',
              grant_dead = false,
              grant_dead_reason = NULL,
              saved_at = now(),
              updated_at = now()
        WHERE email = $1`,
      [email, enc, withGen.expiresAtMs, generation, withGen.loginEpoch],
    );
    return { isLive: existing.isLive, generation };
  }
  await dbPool().query(
    `INSERT INTO ${MINIMAX_CLOUD_TABLE}
       (email, owner, is_live, credential_enc, expires_at_ms, generation, login_epoch, build_env, region, grant_dead, grant_dead_reason, saved_at, updated_at)
     VALUES ($1, 'cloud', false, $2, $3, $4, $5, 'prod', 'en', false, NULL, now(), now())`,
    [email, enc, withGen.expiresAtMs, generation, withGen.loginEpoch],
  );
  return { isLive: false, generation };
}

export async function startCloudLogin(
  email: string | undefined,
  onLiveAuthorized?: (email: string, cred: MinimaxCredential, generation: number) => Promise<void>,
): Promise<MinimaxLoginResult> {
  if (!email || !email.trim()) {
    throw new MinimaxError(
      'signing in from the cloud requires an account email',
      'type the account email in the field above, or press "sign in again" on the row.',
    );
  }
  const profile = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(profile)) {
    throw new MinimaxError(`"${email}" is not a valid email address`, 'enter a valid email address.');
  }
  if (cloudLoginPhase?.phase === 'waiting' && Date.now() - Date.parse(cloudLoginPhase.updatedAt) < LOGIN_STALE_MS) {
    throw new MinimaxError(
      `a MiniMax sign-in is already waiting${cloudLoginPhase.code ? ` (code ${cloudLoginPhase.code})` : ''}`,
      'approve it in the browser, or cancel the current request first.',
    );
  }

  const existing = await getCloudAccount(profile).catch(() => null);
  const origins = existing ? originsFor(existing) : ORIGINS.en;
  const deviceEndpoint =
    process.env['MCODE_OAUTH_DEVICE_AUTHORIZATION_ENDPOINT']?.trim() || `${origins.account}/oauth2/device/code`;
  const tokenEndpoint =
    process.env['MCODE_OAUTH_TOKEN_ENDPOINT']?.trim() || `${origins.account}/oauth2/token`;

  const verifier = base64Url(randomBytes(32));
  const challenge = base64Url(createHash('sha256').update(verifier).digest());

  const devRes = await fetch(deviceEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({
      client_id: CLIENT_ID,
      scope: SCOPE,
      audience: AUDIENCE,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    }).toString(),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  const devJson = (await devRes.json().catch(() => null)) as Record<string, unknown> | null;
  if (!devRes.ok || !devJson || !devJson['device_code'] || !devJson['user_code'] || !devJson['verification_uri']) {
    const errMsg = devJson?.['error_description'] || devJson?.['error'] || `HTTP ${devRes.status}`;
    throw new MinimaxError(
      `MiniMax device-code request failed (${String(errMsg)})`,
      'MiniMax OAuth endpoint may be down; retry in a moment.',
    );
  }

  const deviceCode = String(devJson['device_code']);
  const userCode = String(devJson['user_code']);
  const verificationUrl = String(devJson['verification_uri_complete'] || devJson['verification_uri']);
  const expiresInSec = Number(devJson['expires_in'] ?? 300);
  let intervalSec = Math.max(2, Number(devJson['interval'] ?? 5));

  cloudLoginAbort?.abort();
  const abort = new AbortController();
  cloudLoginAbort = abort;

  cloudLoginPhase = {
    phase: 'waiting',
    url: verificationUrl,
    code: userCode,
    email: profile,
    message: `approve ${profile} in the browser with code ${userCode}.`,
    updatedAt: new Date().toISOString(),
  };

  // Background poll loop until approved, expired, or cancelled
  void (async () => {
    const deadline = Date.now() + Math.min(expiresInSec, 300) * 1000;
    try {
      while (!abort.signal.aborted && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, intervalSec * 1000));
        if (abort.signal.aborted) return;

        const tokRes = await fetch(tokenEndpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
          body: new URLSearchParams({
            grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
            device_code: deviceCode,
            client_id: CLIENT_ID,
            code_verifier: verifier,
          }).toString(),
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(HTTP_TIMEOUT_MS)]),
        });
        const tokJson = (await tokRes.json().catch(() => null)) as Record<string, unknown> | null;
        if (tokRes.ok && tokJson?.['access_token']) {
          const accessToken = String(tokJson['access_token']);
          const refreshToken = String(tokJson['refresh_token'] || '');
          const expiresIn = Number(tokJson['expires_in'] ?? 43200);
          const cred: MinimaxCredential = {
            schemaVersion: 1,
            accessToken,
            refreshToken,
            tokenType: 'Bearer',
            clientId: CLIENT_ID,
            audience: AUDIENCE,
            scopes: [SCOPE],
            expiresAtMs: Date.now() + expiresIn * 1000,
            generation: 1,
            loginEpoch: randomUUID(),
          };
          const saved = await upsertCloudCredential(profile, cred);
          let liveNote = '';
          if (saved.isLive && onLiveAuthorized) {
            try {
              await onLiveAuthorized(profile, { ...cred, generation: saved.generation }, saved.generation);
              liveNote = ' and synced to laptop-main';
            } catch (err) {
              liveNote = ` (saved to cloud db; laptop-main sync skipped: ${(err as Error).message})`;
            }
          }
          cloudLoginPhase = {
            phase: 'authorized',
            url: null,
            code: null,
            email: profile,
            message: `signed in ${profile} (generation ${saved.generation})${liveNote}.`,
            updatedAt: new Date().toISOString(),
          };
          return;
        }
        const oauthErr = String(tokJson?.['error'] ?? '');
        if (oauthErr === 'authorization_pending') continue;
        if (oauthErr === 'slow_down') {
          intervalSec += 5;
          continue;
        }
        if (oauthErr) {
          cloudLoginPhase = {
            phase: 'failed',
            url: null,
            code: null,
            email: profile,
            message: `sign-in failed: ${oauthErr}${tokJson?.['error_description'] ? ` (${String(tokJson['error_description'])})` : ''}`,
            updatedAt: new Date().toISOString(),
          };
          return;
        }
      }
      if (!abort.signal.aborted) {
        cloudLoginPhase = {
          phase: 'failed',
          url: null,
          code: null,
          email: profile,
          message: 'device-code sign-in expired before browser approval.',
          updatedAt: new Date().toISOString(),
        };
      }
    } catch (err) {
      if (abort.signal.aborted) return;
      cloudLoginPhase = {
        phase: 'failed',
        url: null,
        code: null,
        email: profile,
        message: `sign-in polling failed: ${(err as Error).message}`,
        updatedAt: new Date().toISOString(),
      };
    } finally {
      if (cloudLoginAbort === abort) cloudLoginAbort = null;
    }
  })();

  return {
    started: true,
    detail: `open the approval page with code ${userCode} for ${profile}.`,
    url: verificationUrl,
    code: userCode,
  };
}

export async function cancelCloudLogin(): Promise<{ ok: true; cancelled: boolean; message: string }> {
  const wasWaiting = cloudLoginInProgress();
  cloudLoginAbort?.abort();
  cloudLoginAbort = null;
  if (wasWaiting && cloudLoginPhase) {
    cloudLoginPhase = {
      phase: 'cancelled',
      url: null,
      code: null,
      email: cloudLoginPhase.email,
      message: 'sign-in request cancelled.',
      updatedAt: new Date().toISOString(),
    };
  }
  return {
    ok: true,
    cancelled: wasWaiting,
    message: wasWaiting ? 'cancelled waiting sign-in request.' : 'no sign-in request was waiting.',
  };
}
