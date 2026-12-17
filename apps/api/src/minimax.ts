import { execFile, spawn } from 'node:child_process';
import { existsSync, openSync, closeSync, unlinkSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * MiniMax Code multi-account, through the MiniMax helper.
 *
 * MiniMax Code keeps exactly ONE signed-in account per data dir: two plaintext
 * json files under ~/.minimax/auth/<buildEnv>/<region>/mcode-public, which the
 * running app re-reads every 250ms. There is no server to probe and no token to
 * paste -- switching accounts means swapping those two files, and every detail
 * of that (the record-key hash, credential-before-state ordering, the
 * generation join the app asserts, the refresh-token rotation trap) belongs to
 * minimax.io\minimax-account.ps1 (the private repo), not to this api.
 *
 * So the api does exactly two things:
 *  - run `status-all -Json` and render what the helper says;
 *  - run `use` / `refresh` / `login` / `harvest` / `signin` / `signin-claim`
 *    when a button is pressed.
 *
 * The daily check-in is the one read that is not free: MiniMax rotates refresh
 * tokens, so reading a lapsed profile's panel means renewing it first. It
 * therefore runs through the same single-flight slot as the actions and is
 * cached for minutes (SIGNIN_TTL_MS) instead of riding the 10s pool poll.
 *
 * Same two rules as every other collector here: a missing env var is named,
 * never guessed around; a helper that answers with something unparseable is a
 * FAILURE, not an empty account list. The api never reads ~/.minimax itself --
 * one place to fix the key math.
 */

export const MINIMAX_HELPER_ENV = 'SECTION_MINIMAX_HELPER';

/** the helper (a .ps1 on the laptop) is configured when the env var is
 *  set. the cloud has no helper, so the signin routes use the DB
 *  runner instead (minimax-cloud.ts); the laptop keeps the helper
 *  path. env presence -- not file existence -- is the signal: a set
 *  var pointing at a missing file still fails loudly through the
 *  helper path, which is the correct error for it. */
export function minimaxHelperConfigured(): boolean {
  return (process.env[MINIMAX_HELPER_ENV]?.trim() || '') !== '';
}
/** scratch dir for the login phase file + the spawned helper's log. */
export const MINIMAX_STATE_ENV = 'SECTION_MINIMAX_STATE';

const SHELL = 'pwsh';
const STATUS_TIMEOUT_MS = 25_000;
/** a switch refreshes the target token first, so it gets the longer budget. */
const ACTION_TIMEOUT_MS = 150_000;
const STATUS_TTL_MS = 20_000;
/** the check-in read refreshes every lapsed profile's token, so it is far more
 *  expensive than status-all and is cached for minutes, not seconds. it is
 *  fetched on demand (tab open / manual refresh), never on the 10s pool poll. */
const SIGNIN_TTL_MS = 30 * 60_000;
/** the helper's own device-code wait is 300s; a phase older than this stopped. */
const REQUEST_STALE_MS = 8 * 60_000;

export class MinimaxError extends Error {
  constructor(
    message: string,
    readonly hint: string,
  ) {
    super(message);
  }
}

export interface MinimaxApp {
  readonly running: boolean;
  readonly windows: number | null;
}

export interface MinimaxLive {
  readonly signedIn: boolean;
  readonly status: string | null;
  readonly email: string | null;
  readonly generation: number | null;
  readonly expiresAt: string | null;
  readonly expiresInSeconds: number | null;
  readonly expired: boolean;
  readonly tokenFingerprint: string | null;
  readonly stateFile: string | null;
  readonly credentialFile: string | null;
  /** only set when the live sign-in matches NO profile: the nickname MiniMax
   *  reports (its `email` field is blank for google-bound accounts) plus the
   *  stable id behind it, so the panel can ask "which account is this?" with
   *  something the user can actually recognise. */
  readonly displayName: string | null;
  readonly realUserID: string | null;
  readonly identityError: string | null;
  readonly detail: string;
}

export interface MinimaxProfile {
  readonly email: string;
  readonly state: string;
  readonly isActive: boolean;
  readonly isLive: boolean;
  readonly expired: boolean;
  readonly grantDead: boolean;
  readonly grantDeadReason: string | null;
  readonly expiresAt: string | null;
  readonly expiresInSeconds: number | null;
  readonly tokenFingerprint: string | null;
  readonly generation: number | null;
  readonly displayName: string | null;
  readonly realUserID: string | null;
  /** who named this profile: 'minimax' when the api reported the address,
   *  'stated' when the operator typed it at login/harvest (MiniMax leaves email
   *  blank for google-bound accounts), 'matched-credential' when the live
   *  sign-in was adopted into an address the pool already held. */
  readonly emailSource: string | null;
  readonly savedAt: string | null;
  /** when this profile last became the active one (switch/harvest/login). the
   *  monitor tints a row red when this lands on today's date. */
  readonly switchedAt: string | null;
  readonly folder: string | null;
}

export interface MinimaxReport {
  readonly checkedAt: string;
  readonly app: MinimaxApp;
  readonly active: string | null;
  readonly live: MinimaxLive;
  readonly profiles: readonly MinimaxProfile[];
  readonly counts: { readonly profiles: number; readonly signedIn: boolean };
  readonly helper: string;
  readonly accountRoot: string | null;
  readonly namespaceHome: string | null;
  /** the profile whose stored token was behind the app's own rotation and has
   *  just been re-banked by this read. null when nothing moved: the live head is
   *  already what that profile holds. */
  readonly rebankedProfile: string | null;
  readonly login: LoginRequestState | null;
}

/** what `login` reports while it waits for the browser approval. */
export interface LoginRequestState {
  readonly phase: string;
  readonly message: string;
  readonly code: string | null;
  readonly url: string | null;
  readonly email: string | null;
  readonly updatedAt: string;
}

/** the helper's -Json payload, exactly as minimax-account.ps1 writes it. */
interface HelperPayload {
  readonly [key: string]: unknown;
}

function resolveHelper(): string {
  const helper = process.env[MINIMAX_HELPER_ENV]?.trim() || null;
  if (!helper) {
    throw new MinimaxError(
      `${MINIMAX_HELPER_ENV} is not set in apps/api/.env, so there is no MiniMax helper to run`,
      `set it to minimax.io\\minimax-account.ps1 (the private repo, expanded not %APPDATA%-style relative), then restart the api`,
    );
  }
  if (!existsSync(helper)) {
    throw new MinimaxError(
      `the MiniMax helper at ${helper} does not exist`,
      `fix ${MINIMAX_HELPER_ENV} in apps/api/.env; the api will not inline the switch logic`,
    );
  }
  return helper;
}

/** run the helper and parse the single json object it prints. */
function runHelper(args: readonly string[], timeoutMs: number, what: string): Promise<HelperPayload> {
  const helper = resolveHelper();
  return new Promise((resolve, reject) => {
    execFile(
      SHELL,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helper, ...args],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const failure = err as (NodeJS.ErrnoException & { killed?: boolean }) | null;
        if (failure?.code === 'ENOENT') {
          reject(
            new MinimaxError(
              `${SHELL} is not on PATH for the api, so ${what} cannot run`,
              `install PowerShell 7 (scoop install pwsh7) or set PATH for the api process`,
            ),
          );
          return;
        }
        if (failure?.killed) {
          reject(
            new MinimaxError(
              `${what} did not answer within ${Math.round(timeoutMs / 1000)}s`,
              `run "pwsh -File ${helper} ${args.join(' ')}" by hand and see where it stalls`,
            ),
          );
          return;
        }
        // a non-zero exit is not a transport failure here: the helper prints its
        // json AND throws, so the body decides what the panel says.
        const start = stdout.indexOf('{');
        if (start < 0) {
          reject(
            new MinimaxError(
              `${what} printed no json${err ? ` (${err.message})` : ''}`,
              `run "pwsh -File ${helper} ${args.join(' ')}" by hand; stderr: ${stderr.trim() || '(empty)'}`,
            ),
          );
          return;
        }
        try {
          resolve(JSON.parse(stdout.slice(start)) as HelperPayload);
        } catch (parseErr) {
          reject(
            new MinimaxError(
              `${what} printed unparseable json -- ${(parseErr as Error).message}`,
              `the helper's -Json shape drifted; check ConvertTo-Json in ${helper}`,
            ),
          );
        }
      },
    );
  });
}

function asString(value: unknown, field: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  throw new MinimaxError(
    `the helper reported ${field} as ${JSON.stringify(value)}`,
    `minimax-account.ps1 changed its payload shape; apps/api/src/minimax.ts reads it as a string`,
  );
}

function asNumber(value: unknown, field: string): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throw new MinimaxError(
      `the helper reported ${field} as ${JSON.stringify(value)}, which is not a number`,
      `minimax-account.ps1 changed its payload shape; apps/api/src/minimax.ts does the arithmetic itself`,
    );
  }
  return n;
}

function asBoolean(value: unknown, field: string): boolean {
  if (typeof value === 'boolean') return value;
  if (value === null || value === undefined) return false;
  throw new MinimaxError(
    `the helper reported ${field} as ${JSON.stringify(value)}, which is not true or false`,
    `minimax-account.ps1 changed its payload shape; fix the field or apps/api/src/minimax.ts`,
  );
}

function asRecord(value: unknown, field: string): HelperPayload {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as HelperPayload;
  throw new MinimaxError(
    `the helper reported ${field} as ${JSON.stringify(value)}`,
    `minimax-account.ps1 changed its payload shape; this api expects an object there`,
  );
}

function readProfileRow(raw: unknown): MinimaxProfile {
  const row = asRecord(raw, 'profiles[] entry');
  const email = asString(row['email'], 'profiles[].email');
  if (!email) {
    throw new MinimaxError(
      `a profile row came back without an email: ${JSON.stringify(raw)}`,
      'profiles are keyed by account email only; minimax-account.ps1 must always name one',
    );
  }
  return {
    email,
    state: asString(row['state'], 'profiles[].state') ?? 'unknown',
    isActive: asBoolean(row['isActive'], 'profiles[].isActive'),
    isLive: asBoolean(row['isLive'], 'profiles[].isLive'),
    expired: asBoolean(row['expired'], 'profiles[].expired'),
    grantDead: asBoolean(row['grantDead'], 'profiles[].grantDead'),
    grantDeadReason: asString(row['grantDeadReason'], 'profiles[].grantDeadReason'),
    expiresAt: asString(row['expiresAt'], 'profiles[].expiresAt'),
    expiresInSeconds: asNumber(row['expiresInSeconds'], 'profiles[].expiresInSeconds'),
    tokenFingerprint: asString(row['tokenFingerprint'], 'profiles[].tokenFingerprint'),
    generation: asNumber(row['generation'], 'profiles[].generation'),
    displayName: asString(row['displayName'], 'profiles[].displayName'),
    realUserID: asString(row['realUserID'], 'profiles[].realUserID'),
    emailSource: asString(row['emailSource'], 'profiles[].emailSource'),
    savedAt: asString(row['savedAt'], 'profiles[].savedAt'),
    switchedAt: asString(row['switchedAt'], 'profiles[].switchedAt'),
    folder: asString(row['folder'], 'profiles[].folder'),
  };
}

// ---- login progress --------------------------------------------------------

async function stateDir(): Promise<string> {
  const dir = process.env[MINIMAX_STATE_ENV]?.trim() || null;
  if (!dir) {
    throw new MinimaxError(
      `${MINIMAX_STATE_ENV} is not set in apps/api/.env, so the login helper has nowhere to report progress`,
      `set it to a scratch folder (it holds minimax-login-request.json + minimax-login.log), then restart the api`,
    );
  }
  await mkdir(dir, { recursive: true });
  return dir;
}

const REQUEST_FILE = 'minimax-login-request.json';

/** the helper's phase file, or null when no login was ever started from here. a
 *  file that exists but cannot be parsed is reported as a failed phase, never
 *  as "no request" -- a silent null would hide a real fault. */
export async function readLoginRequest(knownProfiles?: readonly MinimaxProfile[]): Promise<LoginRequestState | null> {
  const dir = process.env[MINIMAX_STATE_ENV]?.trim() || null;
  if (!dir) return null;
  const file = join(dir, REQUEST_FILE);
  if (!existsSync(file)) return null;
  try {
    const raw = await readFile(file, 'utf8');
    const parsed = asRecord(JSON.parse(raw), 'the login phase file');
    const phase = asString(parsed['phase'], 'phase');
    if (!phase) throw new Error('no phase field');
    const updatedAt = asString(parsed['updatedAt'], 'updatedAt') ?? new Date().toISOString();
    const ageMs = Date.now() - Date.parse(updatedAt);

    // If the request was for an account that has already been banked/named into the pool,
    // or if a terminal phase (needs-name, failed, timeout, authorized) is stale (>15 min),
    // clean up the state file so stale banners don't linger forever.
    const message = asString(parsed['message'], 'message') ?? '';
    const uidMatch = /realUserID\s+(\d+)/.exec(message);
    const requestUid = uidMatch ? uidMatch[1] : null;
    const requestEmail = asString(parsed['email'], 'email');

    const alreadyBanked = knownProfiles && knownProfiles.some((p) =>
      (requestUid && p.realUserID === requestUid) ||
      (requestEmail && p.email.toLowerCase() === requestEmail.toLowerCase()),
    );

    const isTerminal = phase === 'needs-name' || phase === 'failed' || phase === 'timeout' || phase === 'authorized';
    if (alreadyBanked || (isTerminal && ageMs > REQUEST_STALE_MS)) {
      try {
        unlinkSync(file);
      } catch {
        // ignore unlink error
      }
      return null;
    }

    // a phase that stopped moving means the helper died (api restarted, process
    // killed): say so instead of showing "waiting" forever.
    const stale = phase === 'waiting' && ageMs > REQUEST_STALE_MS;
    return {
      phase: stale ? 'timeout' : phase,
      message: stale
        ? 'the login helper stopped reporting (killed, or the api restarted mid-approval)'
        : message,
      code: asString(parsed['code'], 'code'),
      url: asString(parsed['url'], 'url'),
      email: requestEmail,
      updatedAt,
    };
  } catch (err) {
    return {
      phase: 'failed',
      message: `the login phase file ${file} is unreadable -- ${(err as Error).message}`,
      code: null,
      url: null,
      email: null,
      updatedAt: new Date().toISOString(),
    };
  }
}

// ---- the report ------------------------------------------------------------

let statusCache: { at: number; report: MinimaxReport } | null = null;
let statusInflight: Promise<MinimaxReport> | null = null;

function buildReport(payload: HelperPayload, loginOverride?: LoginRequestState | null): MinimaxReport {
  if (payload['ok'] === undefined) {
    throw new MinimaxError(
      'the MiniMax helper answered without an ok field',
      'minimax-account.ps1 status-all -Json must emit the whole report object',
    );
  }
  const live = asRecord(payload['live'], 'live');
  const app = asRecord(payload['app'], 'app');
  const counts = asRecord(payload['counts'], 'counts');
  const profilesRaw = payload['profiles'];
  if (!Array.isArray(profilesRaw)) {
    throw new MinimaxError(
      `the MiniMax helper reported profiles as ${JSON.stringify(profilesRaw)}`,
      'status-all -Json must always emit an array of profile rows, even an empty one',
    );
  }
  const profiles = profilesRaw.map(readProfileRow);

  return {
    checkedAt: asString(payload['checkedAt'], 'checkedAt') ?? new Date().toISOString(),
    app: {
      running: asBoolean(app['running'], 'app.running'),
      windows: asNumber(app['windows'], 'app.windows'),
    },
    active: asString(payload['active'], 'active'),
    live: {
      signedIn: asBoolean(live['signedIn'], 'live.signedIn'),
      status: asString(live['status'], 'live.status'),
      email: asString(live['email'], 'live.email'),
      generation: asNumber(live['generation'], 'live.generation'),
      expiresAt: asString(live['expiresAt'], 'live.expiresAt'),
      expiresInSeconds: asNumber(live['expiresInSeconds'], 'live.expiresInSeconds'),
      expired: asBoolean(live['expired'], 'live.expired'),
      tokenFingerprint: asString(live['tokenFingerprint'], 'live.tokenFingerprint'),
      stateFile: asString(live['stateFile'], 'live.stateFile'),
      credentialFile: asString(live['credentialFile'], 'live.credentialFile'),
      displayName: asString(live['displayName'], 'live.displayName'),
      realUserID: asString(live['realUserID'], 'live.realUserID'),
      identityError: asString(live['identityError'], 'live.identityError'),
      detail: asString(live['detail'], 'live.detail') ?? 'the helper reported no detail',
    },
    profiles,
    counts: {
      profiles: asNumber(counts['profiles'], 'counts.profiles') ?? profilesRaw.length,
      signedIn: asBoolean(counts['signedIn'], 'counts.signedIn'),
    },
    helper: asString(payload['helper'], 'helper') ?? '',
    accountRoot: asString(payload['accountRoot'], 'accountRoot'),
    namespaceHome: asString(payload['namespaceHome'], 'namespaceHome'),
    rebankedProfile: asString(payload['rebankedProfile'], 'rebankedProfile'),
    login: loginOverride !== undefined ? loginOverride : null,
  };
}

/** one refresh shared by the health probe and the panel poll: whoever asks
 *  first pays for the pwsh process, the rest await the same promise. a failure
 *  is never cached. */
export async function readMinimax(fresh = false): Promise<MinimaxReport> {
  if (!fresh && statusCache) {
    if (Date.now() - statusCache.at >= STATUS_TTL_MS && !statusInflight) {
      statusInflight = runHelper(['status-all', '-Json'], STATUS_TIMEOUT_MS, 'minimax-account.ps1 status-all')
        .then(async (payload) => {
          const reportDraft = buildReport(payload);
          const login = await readLoginRequest(reportDraft.profiles);
          const report: MinimaxReport = { ...reportDraft, login };
          statusCache = { at: Date.now(), report };
          return report;
        })
        .catch((err) => {
          console.warn('[minimax] background refresh failed:', err);
          return statusCache!.report;
        })
        .finally(() => {
          statusInflight = null;
        });
    }
    return statusCache.report;
  }
  let inflight = statusInflight;
  if (!inflight) {
    inflight = runHelper(['status-all', '-Json'], STATUS_TIMEOUT_MS, 'minimax-account.ps1 status-all')
      .then(async (payload) => {
        const reportDraft = buildReport(payload);
        const login = await readLoginRequest(reportDraft.profiles);
        const report: MinimaxReport = { ...reportDraft, login };
        statusCache = { at: Date.now(), report };
        return report;
      })
      .finally(() => {
        statusInflight = null;
      });
    statusInflight = inflight;
  }
  return inflight;
}

// ---- daily check-in --------------------------------------------------------

/** one account's daily sign-in panel, as the helper's `signin` verb reports it.
 *  `status` is null only when this row could not be read at all -- an expired
 *  chain, a refused grant -- and `detail` then carries the sentence saying so.
 *  one dead row must never hide the other fifteen. */
export interface MinimaxSigninRow {
  readonly email: string;
  /** 'upcoming' | 'claimable' | 'claimed' | 'disabled', or null when unreadable. */
  readonly status: string | null;
  readonly dayNo: number | null;
  readonly points: number | null;
  readonly bonusPoints: number | null;
  readonly claimedDays: number | null;
  readonly scene: number | null;
  readonly detail: string | null;
  /** the account's real point pool (free + purchased credits remaining), from the
   *  membership call -- NOT the day's check-in reward. null when it could not be
   *  read, and `creditsDetail` then says why. */
  readonly creditsTotal: number | null;
  readonly creditsFree: number | null;
  readonly creditsPurchased: number | null;
  readonly creditsDetail: string | null;
}

export interface MinimaxSigninReport {  readonly checkedAt: string;
  /** the operator's own zone, which is what decides when "today" rolls over. */
  readonly timezoneId: string;
  readonly rows: readonly MinimaxSigninRow[];
  readonly counts: {
    readonly profiles: number;
    readonly claimedToday: number;
    readonly claimable: number;
    readonly unreadable: number;
  };
}

function readSigninRow(raw: unknown): MinimaxSigninRow {
  const row = asRecord(raw, 'signin rows[] entry');
  const email = asString(row['email'], 'rows[].email');
  if (!email) {
    throw new MinimaxError(
      `a check-in row came back without an email: ${JSON.stringify(raw)}`,
      'profiles are keyed by account email only; minimax-account.ps1 signin must always name one',
    );
  }
  return {
    email,
    // a row the helper could not read carries no status. the panel must say
    // "unreadable" and keep the reason -- a blank that renders as "unknown"
    // reads exactly like a dead account, which is what it is NOT.
    status: asString(row['status'], 'rows[].status') ?? 'unreadable',
    dayNo: asNumber(row['dayNo'], 'rows[].dayNo'),
    points: asNumber(row['points'], 'rows[].points'),
    bonusPoints: asNumber(row['bonusPoints'], 'rows[].bonusPoints'),
    claimedDays: asNumber(row['claimedDays'], 'rows[].claimedDays'),
    scene: asNumber(row['scene'], 'rows[].scene'),
    detail: asString(row['detail'], 'rows[].detail'),
    creditsTotal: asNumber(row['creditsTotal'], 'rows[].creditsTotal'),
    creditsFree: asNumber(row['creditsFree'], 'rows[].creditsFree'),
    creditsPurchased: asNumber(row['creditsPurchased'], 'rows[].creditsPurchased'),
    creditsDetail: asString(row['creditsDetail'], 'rows[].creditsDetail'),
  };
}

function buildSigninReport(payload: HelperPayload): MinimaxSigninReport {
  if (payload['ok'] === undefined) {
    throw new MinimaxError(
      'the MiniMax helper answered without an ok field',
      'minimax-account.ps1 signin -Json must emit the whole report object',
    );
  }
  const timezoneId = asString(payload['timezoneId'], 'timezoneId');
  if (!timezoneId) {
    throw new MinimaxError(
      'the MiniMax helper read the check-in panel without naming its timezone',
      "the daily check-in rolls over in the operator's zone, so minimax-account.ps1 signin must report timezoneId",
    );
  }
  const rowsRaw = payload['rows'];
  if (!Array.isArray(rowsRaw)) {
    throw new MinimaxError(
      `the MiniMax helper reported check-in rows as ${JSON.stringify(rowsRaw)}`,
      'minimax-account.ps1 signin -Json must always emit an array of rows, even an empty one',
    );
  }
  const counts = asRecord(payload['counts'], 'counts');
  return {
    checkedAt: asString(payload['checkedAt'], 'checkedAt') ?? new Date().toISOString(),
    timezoneId,
    rows: rowsRaw.map(readSigninRow),
    counts: {
      profiles: asNumber(counts['profiles'], 'counts.profiles') ?? rowsRaw.length,
      claimedToday: asNumber(counts['claimedToday'], 'counts.claimedToday') ?? 0,
      claimable: asNumber(counts['claimable'], 'counts.claimable') ?? 0,
      unreadable: asNumber(counts['unreadable'], 'counts.unreadable') ?? 0,
    },
  };
}

let signinCache: { at: number; report: MinimaxSigninReport } | null = null;
let signinInflight: Promise<MinimaxSigninReport> | null = null;

/**
 * Read every profile's daily check-in panel. This really is an action, not a
 * pure read: MiniMax rotates refresh tokens, so a lapsed profile must be
 * renewed before its panel can be fetched -- which is why it goes through the
 * same single-flight slot as switch/refresh (a concurrent switch would race the
 * rotation and burn a chain) and why the answer is cached for minutes.
 */
export async function readMinimaxSignin(fresh = false): Promise<MinimaxSigninReport> {
  if (!fresh && signinCache) {
    if (Date.now() - signinCache.at >= SIGNIN_TTL_MS && !signinInflight) {
      signinInflight = runAction(['signin'], 'minimax-account.ps1 signin')
        .then((payload) => {
          const report = buildSigninReport(payload);
          signinCache = { at: Date.now(), report };
          return report;
        })
        .catch((err) => {
          console.warn('[minimax-signin] background refresh failed:', err);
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
    inflight = runAction(['signin'], 'minimax-account.ps1 signin')
      .then((payload) => {
        const report = buildSigninReport(payload);
        signinCache = { at: Date.now(), report };
        return report;
      })
      .finally(() => {
        signinInflight = null;
      });
    signinInflight = inflight;
  }
  return inflight;
}

function ago(seconds: number): string {
  const min = Math.round(seconds / 60);
  if (min < 2) return 'just now';
  if (min < 60) return `${min}m ago`;
  const hours = Math.round(min / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function span(seconds: number): string {
  const abs = Math.abs(seconds);
  const min = Math.round(abs / 60);
  if (min < 60) return `${min}m`;
  const hours = Math.floor(min / 60);
  const rest = min % 60;
  return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
}

/** the one-line verdict the strip shows. "nobody signed in" is a NORMAL state,
 *  not a fault: the helper answered, the app is simply signed out. a dead grant
 *  is different and says so -- that profile cannot be switched to until it signs
 *  in again, and a bare count would hide it. */
export function minimaxDetail(report: MinimaxReport): string {
  const parts: string[] = [];
  if (report.live.signedIn) {
    parts.push(
      report.live.email
        ? `live: ${report.live.email}`
        : `live: an account no profile knows yet${report.live.displayName ? ` ("${report.live.displayName}")` : ''} -- name it`,
    );
    if (report.live.expiresInSeconds !== null) {
      parts.push(
        report.live.expired
          ? `token expired ${span(-report.live.expiresInSeconds)} ago`
          : `token renews in ${span(report.live.expiresInSeconds)}`,
      );
    }
  } else {
    parts.push(`no live sign-in (${report.live.status ?? 'unknown state'})`);
  }

  const dead = report.profiles.filter((p) => p.grantDead).length;
  parts.push(
    dead > 0
      ? `${report.counts.profiles} profile(s), ${dead} needing a new sign-in`
      : `${report.counts.profiles} profile(s)`,
  );
  if (report.rebankedProfile) parts.push(`re-banked ${report.rebankedProfile}'s newest token`);
  parts.push(report.app.running ? `app running (${report.app.windows ?? '?'} windows)` : 'app not running');
  // only a phase that is still moving belongs on the tab: a sign-in that timed
  // out an hour ago was already answered (the panel shows it as history), and
  // keeping its code on the strip reads like something is waiting now.
  if (
    report.login &&
    Date.now() - Date.parse(report.login.updatedAt) < REQUEST_STALE_MS &&
    report.login.phase !== 'authorized'
  ) {
    // the user code belongs to `waiting` only: every later phase still carries the
    // code in its file, and MiniMax has already killed it, so repeating it on the
    // tab would advertise something the approval page refuses to accept.
    const code = report.login.phase === 'waiting' ? report.login.code : null;
    parts.push(`login ${report.login.phase}${code ? ` (code ${code})` : ''}`);
  }

  const savedAgo = report.profiles
    .map((p) => (p.savedAt ? Math.round((Date.now() - Date.parse(p.savedAt)) / 1000) : null))
    .filter((v): v is number => v !== null)
    .sort((a, b) => a - b)[0];

  return `minimax-code: ${parts.join(' · ')}. ${
    report.live.signedIn
      ? `the switch writes ~/.minimax/auth/.../auth.json + auth-state.json; MiniMax Code re-reads them every 250ms, so no restart is needed.`
      : `press an account row to switch, or "add account" to start a device sign-in${
          savedAgo !== undefined ? ` (last profile saved ${ago(savedAgo)})` : ''
        }.`
  }`;
}

// ---- actions ---------------------------------------------------------------

let actionInFlight: Promise<HelperPayload> | null = null;

function normalizedEmail(email: string | undefined, what: string): string {
  const value = (email ?? '').trim().toLowerCase();
  if (!value) {
    throw new MinimaxError(
      `${what} needs an account email`,
      'profiles are keyed by account email only -- MiniMax reports no email for google-bound accounts, so type the address you are signing in as',
    );
  }
  // same shape the helper asserts in Normalize-ProfileName; a mismatch here would
  // let a label through and the helper would be the one to reject it, mid-action.
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
    throw new MinimaxError(
      `"${email}" is not an account email`,
      'the account pool is keyed by email; pass the exact email of a stored profile',
    );
  }
  return value;
}

/** switches and refreshes both rotate tokens, so they run ONE at a time: two
 *  concurrent switches on one data dir is how a refresh token gets burned. */
async function runAction(args: readonly string[], what: string): Promise<HelperPayload> {
  // If an action is already in flight, wait up to 30s for it to finish rather than
  // immediately rejecting with 502: consecutive clicks or rapid actions queue cleanly.
  if (actionInFlight !== null) {
    try {
      await Promise.race([
        actionInFlight,
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ACTION_TIMEOUT_MS)),
      ]);
    } catch {
      // previous action finished with error or timeout; check if still running below
    }
    const stillRunning = actionInFlight as Promise<HelperPayload> | null;
    if (stillRunning !== null) {
      throw new MinimaxError(
        'another MiniMax account action is still running',
        'the helper holds the app auth lock while it switches; wait for it and press again',
      );
    }
  }
  const promise = runHelper([...args, '-Json'], ACTION_TIMEOUT_MS, what);
  actionInFlight = promise;
  try {
    return await promise;
  } finally {
    actionInFlight = null;
  }
}

export interface MinimaxActionResult {
  readonly ok: boolean;
  readonly action: string | null;
  readonly profile: string | null;
  readonly message: string;
  readonly generation: number | null;
  /** only `use` observes the running app, so only it answers these. undefined
   *  means "this verb did not report it" -- the panel omits the chip rather than
   *  printing a false "did not pick it up". */
  readonly appPickedUp?: boolean;
  /** whether MiniMax Code was running at all when the switch landed. without it
   *  a closed app looks like a failed pickup: nothing re-reads the files, so
   *  `appPickedUp` is false by definition and the switch still succeeded. */
  readonly appRunning?: boolean;
  /** whether the live auth files hold the installed account after the swap. the
   *  app rewrites auth-state.json only when it refreshes the token, so a running
   *  app that has not refreshed yet reports no pickup while the switch HAS
   *  landed -- `liveMatchesInstall` is the proof that it did. */
  readonly liveMatchesInstall?: boolean;
  readonly bankedPreviousAccount?: boolean;
  /** `login` banks the sign-in it is about to replace; when that could not be
   *  named, the helper says so here instead of losing it quietly -- the chain
   *  for that account dies the moment the new approval lands. */
  readonly bankError?: string | null;
  /** which of the two possible namers produced the key for this action's profile;
   *  'stated' means MiniMax had no email for it and the operator supplied one. */
  readonly emailSource?: string | null;
}

function actionResult(payload: HelperPayload, fallback: string): MinimaxActionResult {
  return {
    ok: asBoolean(payload['ok'], 'ok'),
    action: asString(payload['action'], 'action'),
    profile: asString(payload['profile'], 'profile'),
    message: asString(payload['message'], 'message') ?? fallback,
    generation: asNumber(payload['generation'], 'generation'),
    ...(payload['appPickedUp'] === undefined
      ? {}
      : { appPickedUp: asBoolean(payload['appPickedUp'], 'appPickedUp') }),
    ...(payload['appRunning'] === undefined
      ? {}
      : { appRunning: asBoolean(payload['appRunning'], 'appRunning') }),
    ...(payload['liveMatchesInstall'] === undefined
      ? {}
      : { liveMatchesInstall: asBoolean(payload['liveMatchesInstall'], 'liveMatchesInstall') }),
    ...(payload['bankedPreviousAccount'] === undefined
      ? {}
      : { bankedPreviousAccount: asBoolean(payload['bankedPreviousAccount'], 'bankedPreviousAccount') }),
    ...(payload['bankError'] === undefined ? {} : { bankError: asString(payload['bankError'], 'bankError') }),
    ...(payload['emailSource'] === undefined
      ? {}
      : { emailSource: asString(payload['emailSource'], 'emailSource') ?? undefined }),
  };
}

export async function switchAccount(email: string | undefined): Promise<MinimaxActionResult> {
  const profile = normalizedEmail(email, 'switching MiniMax accounts');
  const payload = await runAction(['use', profile], `minimax-account.ps1 use ${profile}`);
  return actionResult(payload, `switched to ${profile}`);
}

export async function refreshAccount(email: string | undefined): Promise<MinimaxActionResult> {
  const profile = normalizedEmail(email, 'renewing a MiniMax token');
  const payload = await runAction(['refresh', profile], `minimax-account.ps1 refresh ${profile}`);
  return actionResult(payload, `renewed ${profile}`);
}

/** adopt the sign-in the app is holding right now as a profile. two ways in:
 *  with an email, which NAMES an unnamed live sign-in (the harvest-after-login
 *  path), and without one, which only works when the live credential already
 *  matches a stored profile. the helper throws when the address and the identity
 *  disagree, and refuses one account under two addresses, so nothing is invented
 *  here either way. */
export async function harvestAccount(email?: string): Promise<MinimaxActionResult> {
  const profile = email && email.trim() ? normalizedEmail(email, 'banking a MiniMax account') : null;
  const args = profile ? ['harvest', profile] : ['harvest'];
  const payload = await runAction(args, `minimax-account.ps1 ${args.join(' ')}`);

  // Once an account is banked, remove any pending login request file
  const dir = process.env[MINIMAX_STATE_ENV]?.trim() || null;
  if (dir) {
    const file = join(dir, REQUEST_FILE);
    if (existsSync(file)) {
      try {
        unlinkSync(file);
      } catch {
        // ignore unlink error
      }
    }
  }
  statusCache = null;

  return actionResult(payload, profile ? `banked ${profile}` : 'banked the live sign-in under the profile its credential already matches');
}

export interface MinimaxSigninClaimResult extends MinimaxActionResult {
  /** MiniMax answers claim_result 2 (AlreadyClaimed) for a repeat claim: the
   *  reward is not granted twice, so the panel says "already" rather than
   *  "+400" a second time. */
  readonly alreadyClaimed: boolean;
  readonly dayNo: number | null;
  readonly points: number | null;
  /** the panel the claim moved, so the row updates without a second round trip. */
  readonly row: MinimaxSigninRow | null;
}

/** Claim today's daily check-in reward for one profile. Same single-flight slot
 *  as switch/refresh: it rotates that profile's token first when the chain has
 *  lapsed, so it must not race another action on the same account. */
export async function claimMinimaxSignin(email: string | undefined): Promise<MinimaxSigninClaimResult> {
  const profile = normalizedEmail(email, 'claiming a MiniMax check-in');
  const payload = await runAction(['signin-claim', profile], `minimax-account.ps1 signin-claim ${profile}`);
  const base = actionResult(payload, `claimed ${profile}'s daily check-in`);
  const rowRaw = payload['row'];
  const row = rowRaw === undefined || rowRaw === null ? null : readSigninRow(rowRaw);

  // Keep signinCache in sync so subsequent GET /api/minimax/signin sees the claimed row!
  if (signinCache && row) {
    const updatedRows = signinCache.report.rows.map((r) => (r.email === row.email ? row : r));
    const claimedToday = updatedRows.filter((r) => r.status === 'claimed').length;
    const claimable = updatedRows.filter((r) => r.status === 'claimable').length;
    signinCache = {
      at: Date.now(),
      report: {
        ...signinCache.report,
        rows: updatedRows,
        counts: {
          ...signinCache.report.counts,
          claimedToday,
          claimable,
        },
      },
    };
  } else if (!row) {
    // If no row was returned, invalidate the cache so the next read fetches fresh data
    signinCache = null;
  }

  return {
    ...base,
    alreadyClaimed: asBoolean(payload['alreadyClaimed'], 'alreadyClaimed'),
    dayNo: asNumber(payload['dayNo'], 'dayNo'),
    points: asNumber(payload['points'], 'points'),
    row,
  };
}

export interface MinimaxLoginResult {
  readonly started: boolean;
  readonly detail: string;
  readonly url?: string;
  readonly code?: string;
}

let loginHelper: import('node:child_process').ChildProcess | null = null;

/**
 * Start a device-code sign-in. Like the vault unlock button, this launches
 * the MiniMax helper rather than inventing a second auth path: the helper asks
 * account.minimax.io for a device code, opens the browser, polls until a human
 * approves it, then writes the profile and swaps the live files. The api never
 * sees a password and never waits for the approval -- the panel reads the phase
 * file on its next poll, the same way the vault tab reads its match code.
 */
export async function startLogin(email?: string): Promise<MinimaxLoginResult> {
  const helper = resolveHelper();
  const dir = await stateDir();
  // optional, deliberately: MiniMax will not name a google-bound account itself,
  // so a human has to state the address either way. up front is better (the
  // profile exists before the grant does), but a sign-in may also land unnamed
  // and be named by harvest afterwards. when it IS given it is validated here, so
  // a typo costs a keystroke and not a spent device code.
  const profile = email && email.trim() ? normalizedEmail(email, 'adding a MiniMax account') : null;

  const current = await readLoginRequest();
  if (current?.phase === 'waiting' && Date.now() - Date.parse(current.updatedAt) < REQUEST_STALE_MS) {
    throw new MinimaxError(
      `a MiniMax sign-in is already waiting${current.code ? ` (code ${current.code})` : ''}`,
      'approve it in the browser, or let it expire; the helper gives up on its own after 5 minutes',
    );
  }

  // the helper's own output goes to a log, not to /dev/null: when the approval
  // dies the panel shows the phase file, and the reason is HERE.
  const logPath = join(dir, 'minimax-login.log');
  const logFd = openSync(logPath, 'a');

  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helper, 'login'];
  if (profile) args.push(profile);

  const child = spawn(SHELL, args, {
    // NOT detached: a detached windows child loses its inherited stdio handles,
    // which left the vault helper silent. a normal child + unref is what works.
    detached: false,
    stdio: ['ignore', logFd, logFd],
    windowsHide: true,
    env: { ...process.env, MINIMAX_ACCOUNT_STATE: dir },
  });
  closeSync(logFd);
  loginHelper = child;
  child.once('exit', () => {
    loginHelper = null;
  });

  await new Promise<void>((resolve, reject) => {
    child.once('spawn', () => resolve());
    child.once('error', (err) =>
      reject(new MinimaxError(`could not start the MiniMax login helper -- ${err.message}`, `make sure ${SHELL} is on PATH for the api`)),
    );
  });
  child.unref();

  return {
    started: true,
    detail: profile
      ? `login helper launched for ${profile} -- the browser opens with the user code, and the panel picks it up as soon as the helper reports. log: ${logPath}`
      : `login helper launched with no email -- whatever account you approve will sign in UNNAMED and nothing is banked until you type its email and press "name this sign-in". log: ${logPath}`,
  };
}

/** the login helper process, for the panel's "still running?" question. */
export function loginInProgress(): boolean {
  return loginHelper !== null && loginHelper.exitCode === null && !loginHelper.killed;
}

export interface MinimaxCancelResult {
  readonly ok: boolean;
  /** true when something was actually killed or cleared. */
  readonly cancelled: boolean;
  readonly message: string;
}

/** abort a waiting add-account request. the api owns the helper child process
 *  startLogin spawned, so it can kill it directly -- no helper verb, one place
 *  to fix. the helper holds no auth lock while it polls for the approval, so
 *  the kill is clean, and the phase file is deleted only after the process is
 *  gone so a write already in flight cannot recreate it. refuses when the
 *  request already landed: an authorized/needs-name phase is a LIVE credential,
 *  and deleting its history would pretend the swap never happened. */
export async function cancelLogin(): Promise<MinimaxCancelResult> {
  const current = await readLoginRequest();
  if (current && (current.phase === 'authorized' || current.phase === 'needs-name')) {
    return {
      ok: false,
      cancelled: false,
      message: `the sign-in request already landed (${current.phase}) -- there is nothing waiting to cancel. ${
        current.phase === 'needs-name'
          ? 'the account is live and unnamed: name it with "name this sign-in", or sign out of it.'
          : 'the account is live: switch to it, harvest it, or sign out of it.'
      }`,
    };
  }

  const child = loginHelper;
  let killed = false;
  if (child && child.exitCode === null && !child.killed) {
    child.kill();
    killed = true;
    // wait for the pwsh process to actually die before deleting the phase file,
    // so a write already in flight cannot recreate it afterwards.
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 3000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  let cleared = false;
  const dir = process.env[MINIMAX_STATE_ENV]?.trim() || null;
  if (dir) {
    const file = join(dir, REQUEST_FILE);
    if (existsSync(file)) {
      unlinkSync(file);
      cleared = true;
    }
  }
  // the next poll must not serve the cached "login waiting" chip.
  statusCache = null;

  if (!killed && !cleared) {
    return {
      ok: true,
      cancelled: false,
      message: dir
        ? 'no MiniMax sign-in request is waiting -- nothing to cancel'
        : `no MiniMax sign-in request is waiting (${MINIMAX_STATE_ENV} is not set, so no request was ever started from here)`,
    };
  }
  return {
    ok: true,
    cancelled: true,
    message: `cancelled the waiting sign-in request${killed ? ' -- the login helper was killed' : ''}${
      cleared ? ' -- its device code and phase file were dropped' : ''
    }. the code MiniMax issued dies unused on its own; press "add account" to start a fresh request.`,
  };
}
