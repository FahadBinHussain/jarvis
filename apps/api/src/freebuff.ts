import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';

/**
 * Freebuff multi-account, through the freebuff helper.
 *
 * Freebuff (the codebuff desktop agent) keeps ONE signed-in account, and the
 * sign-in is a `{ token, user: { id, email, name } }` pair that lives in the
 * app's secure store:
 *
 *   ~/.config/freebuff-desktop/state.json.auth-secrets.json
 *     key    auth/<sha256("https://www.codebuff.com")>
 *     value  chromium's os_crypt blob: "v10" + nonce + AES-256-GCM(cipher, tag)
 *            with the key itself wrapped by DPAPI in
 *            %APPDATA%\Freebuff\Local State (`os_crypt.encrypted_key`)
 *
 * the orchestrator reads that entry before it reads the plaintext slot in
 * `state.json` (`authSessions[<api host>]`), and the cli keeps a third copy
 * in plaintext at ~/.config/manicode/credentials.json.
 *
 * THE RESTART IS THE SWITCH. the app caches the sign-in and rewrites the
 * secure store whenever it refreshes, so swapping it under a running app
 * changes nothing. the helper closes the app, installs the target's sign-in
 * (secure store AND the cli's credentials) and reopens it. the hosted
 * workspace follows: its web session (`next-auth.session-token`) is minted
 * from the sign-in that is installed, so the whole desktop becomes the other
 * account.
 *
 * the allowance of every account is readable on its own, with that account's
 * own token and no app at all:
 *
 *   GET https://www.codebuff.com/api/v1/freebuff/session
 *   Authorization: Bearer <the account's token>
 *
 * `freebucks.daily` is the day's pool (limit / spent / remaining / resetAt)
 * and 1 hour of a session costs 5 freebucks, so the pool reads in hours.
 *
 * All of that belongs to the helper named by SECTION_FREEBUFF_HELPER
 * (freebuff.com\freebuff-account.ps1 in the private repo -- NOT a mainframe
 * helper).
 *
 * The api does exactly two things, same as the minimax, adcode, trae and
 * antigravity transports:
 *  - run `status-all -Json` and render what the helper says;
 *  - run `use` / `refresh` / `harvest` / `open` / `usage` when a button is
 *    pressed.
 *
 * WHAT THIS IS NOT: the sign-in is the account. Moving it makes the app *be*
 * the other account; it does not move one account's chats to the other.
 */

export const FREEBUFF_HELPER_ENV = 'SECTION_FREEBUFF_HELPER';

const SHELL = 'pwsh';
/** status-all reads the secure store, the cli's credentials and the pool. it
 *  only reaches the network when an account's allowance is read, so it stays
 *  cheap enough to ride the panel's poll. */
const STATUS_TIMEOUT_MS = 40_000;
/** a switch closes the app (up to 25s), installs the sign-in and reopens it
 *  (up to 40s more). */
const ACTION_TIMEOUT_MS = 240_000;
const STATUS_TTL_MS = 20_000;

export class FreebuffError extends Error {
  constructor(
    message: string,
    readonly hint: string,
  ) {
    super(message);
  }
}

export interface FreebuffApp {
  readonly running: boolean;
  readonly processes: number | null;
  readonly installed: boolean;
  readonly version: string | null;
  readonly installPath: string | null;
  /** where the desktop keeps its own profile (state.json). */
  readonly profilePath: string | null;
  /** where the cli keeps its plaintext copy of the sign-in. */
  readonly cliPath: string | null;
  /** the encrypted sign-in itself. */
  readonly secureStore: string | null;
}

export interface FreebuffLive {
  readonly signedIn: boolean;
  readonly email: string | null;
  readonly name: string | null;
  readonly id: string | null;
  /** where the sign-in was read from: 'vault' (the secure store), 'state'
   *  (the plaintext slot) or 'cli' (the cli's credentials). */
  readonly source: string | null;
  readonly tokenFingerprint: string | null;
  readonly detail: string;
}

/** the day's pool, as the server reports it. the pool reads in HOURS: one
 *  hour of a session costs 5 freebucks. */
export interface FreebuffAllowance {
  readonly recordedAt: string;
  readonly daily: {
    readonly limit: number | null;
    readonly spent: number | null;
    readonly remaining: number | null;
    readonly resetAt: string | null;
    readonly resetTimeZone: string | null;
    readonly streakBonus: number | null;
  };
  readonly hoursLeft: number | null;
  readonly hoursLimit: number | null;
  readonly wallet: {
    readonly balance: number | null;
    readonly monthlyBonus: number | null;
  };
  readonly balance: number | null;
  readonly accessTier: string | null;
  readonly countryCode: string | null;
  readonly countryVerified: boolean;
  readonly subscriptionTier: string | null;
  readonly referralStatus: string | null;
  readonly message: string | null;
}

export interface FreebuffProfile {
  readonly email: string;
  readonly name: string | null;
  readonly id: string | null;
  readonly savedAt: string | null;
  readonly updatedAt: string | null;
  readonly switchedAt: string | null;
  /** where the sign-in was banked from: 'vault', 'state' or 'cli'. */
  readonly source: string | null;
  readonly tokenFingerprint: string | null;
  readonly hasCredential: boolean;
  /** 'live' when the app is signed in as this account, 'stored' otherwise. */
  readonly state: string;
  readonly usage: FreebuffAllowance | null;
}

export interface FreebuffReport {
  readonly checkedAt: string;
  readonly app: FreebuffApp;
  readonly live: FreebuffLive;
  readonly profiles: readonly FreebuffProfile[];
  readonly counts: {
    readonly profiles: number;
    readonly signedIn: boolean;
    readonly appRunning: boolean;
  };
  readonly helper: string;
  readonly accountRoot: string | null;
  readonly statePath: string | null;
  readonly secureStore: string | null;
  readonly cliPath: string | null;
}

export interface FreebuffActionResult {
  readonly ok: boolean;
  readonly action: string;
  readonly profile: string | null;
  readonly message: string;
  readonly email: string | null;
  readonly usage: FreebuffAllowance | null;
  readonly usageError: string | null;
  /** true when the action changed the account the app is signed in as. */
  readonly liveUpdated: boolean;
  /** true when the app was running and was restarted around the switch. */
  readonly restarted: boolean;
}

/** the helper's -Json payload, exactly as freebuff-account.ps1 writes it. */
interface HelperPayload {
  readonly [key: string]: unknown;
}

function resolveHelper(): string {
  const helper = process.env[FREEBUFF_HELPER_ENV]?.trim() || null;
  if (!helper) {
    throw new FreebuffError(
      `${FREEBUFF_HELPER_ENV} is not set in apps/api/.env, so there is no Freebuff helper to run`,
      `set it to freebuff.com\\freebuff-account.ps1 (expanded, not %APPDATA%-style relative), then restart the api`,
    );
  }
  if (!existsSync(helper)) {
    throw new FreebuffError(
      `the Freebuff helper at ${helper} does not exist`,
      `fix ${FREEBUFF_HELPER_ENV} in apps/api/.env; the api will not inline the switch logic`,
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
            new FreebuffError(
              `${SHELL} is not on PATH for the api, so ${what} cannot run`,
              `install PowerShell 7 (scoop install pwsh7) or set PATH for the api process`,
            ),
          );
          return;
        }
        if (failure?.killed) {
          reject(
            new FreebuffError(
              `${what} did not answer within ${Math.round(timeoutMs / 1000)}s`,
              `run "pwsh -File ${helper} ${args.join(' ')}" by hand and see where it stalls`,
            ),
          );
          return;
        }
        // a refusal throws with no json on stdout; the stderr text IS the
        // reason, so it becomes the message the panel shows -- not a noisy
        // "printed no json" with the command line stapled to it.
        const start = stdout.indexOf('{');
        if (start < 0) {
          const reason = stderr.trim();
          reject(
            new FreebuffError(
              reason || `${what} printed no json${err ? ` (${err.message})` : ''}`,
              reason
                ? `the freebuff helper refused. run "pwsh -File ${helper} ${args.join(' ')}" by hand to see it yourself`
                : `run "pwsh -File ${helper} ${args.join(' ')}" by hand; stderr: (empty)`,
            ),
          );
          return;
        }
        try {
          resolve(JSON.parse(stdout.slice(start)) as HelperPayload);
        } catch (parseErr) {
          reject(
            new FreebuffError(
              `the helper's -Json shape drifted; check ConvertTo-Json in ${helper}`,
              String(parseErr),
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
  throw new FreebuffError(
    `the helper reported ${field} as ${JSON.stringify(value)}`,
    `freebuff-account.ps1 changed its payload shape; apps/api/src/freebuff.ts reads it as a string`,
  );
}

function asNumber(value: unknown, field: string): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throw new FreebuffError(
      `the helper reported ${field} as ${JSON.stringify(value)}, which is not a number`,
      `freebuff-account.ps1 changed its payload shape; apps/api/src/freebuff.ts reads it as a number`,
    );
  }
  return n;
}

function asBoolean(value: unknown, field: string): boolean {
  if (typeof value === 'boolean') return value;
  if (value === null || value === undefined) return false;
  throw new FreebuffError(
    `the helper reported ${field} as ${JSON.stringify(value)}, which is not true or false`,
    `freebuff-account.ps1 changed its payload shape; fix the field or apps/api/src/freebuff.ts`,
  );
}

function asRecord(value: unknown, field: string): HelperPayload {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as HelperPayload;
  throw new FreebuffError(
    `the helper reported ${field} as ${JSON.stringify(value)}`,
    `freebuff-account.ps1 changed its payload shape; this api expects an object there`,
  );
}

function readAllowance(raw: unknown): FreebuffAllowance | null {
  if (raw === null || raw === undefined) return null;
  const row = asRecord(raw, 'profiles[].usage');
  const daily = asRecord(row['daily'], 'profiles[].usage.daily');
  const wallet = asRecord(row['wallet'], 'profiles[].usage.wallet');
  return {
    recordedAt: asString(row['recordedAt'], 'profiles[].usage.recordedAt') ?? '',
    daily: {
      limit: asNumber(daily['limit'], 'profiles[].usage.daily.limit'),
      spent: asNumber(daily['spent'], 'profiles[].usage.daily.spent'),
      remaining: asNumber(daily['remaining'], 'profiles[].usage.daily.remaining'),
      resetAt: asString(daily['resetAt'], 'profiles[].usage.daily.resetAt'),
      resetTimeZone: asString(daily['resetTimeZone'], 'profiles[].usage.daily.resetTimeZone'),
      streakBonus: asNumber(daily['streakBonus'], 'profiles[].usage.daily.streakBonus'),
    },
    hoursLeft: asNumber(row['hoursLeft'], 'profiles[].usage.hoursLeft'),
    hoursLimit: asNumber(row['hoursLimit'], 'profiles[].usage.hoursLimit'),
    wallet: {
      balance: asNumber(wallet['balance'], 'profiles[].usage.wallet.balance'),
      monthlyBonus: asNumber(wallet['monthlyBonus'], 'profiles[].usage.wallet.monthlyBonus'),
    },
    balance: asNumber(row['balance'], 'profiles[].usage.balance'),
    accessTier: asString(row['accessTier'], 'profiles[].usage.accessTier'),
    countryCode: asString(row['countryCode'], 'profiles[].usage.countryCode'),
    countryVerified: asBoolean(row['countryVerified'], 'profiles[].usage.countryVerified'),
    subscriptionTier: asString(row['subscriptionTier'], 'profiles[].usage.subscriptionTier'),
    referralStatus: asString(row['referralStatus'], 'profiles[].usage.referralStatus'),
    message: asString(row['message'], 'profiles[].usage.message'),
  };
}

function readProfileRow(raw: unknown): FreebuffProfile {
  const row = asRecord(raw, 'profiles[] entry');
  const email = asString(row['email'], 'profiles[].email');
  if (!email) {
    throw new FreebuffError(
      `a profile row came back without an email: ${JSON.stringify(raw)}`,
      'profiles are keyed by account email only; freebuff-account.ps1 must always name one',
    );
  }
  return {
    email,
    name: asString(row['name'], 'profiles[].name'),
    id: asString(row['id'], 'profiles[].id'),
    savedAt: asString(row['savedAt'], 'profiles[].savedAt'),
    updatedAt: asString(row['updatedAt'], 'profiles[].updatedAt'),
    switchedAt: asString(row['switchedAt'], 'profiles[].switchedAt'),
    source: asString(row['source'], 'profiles[].source'),
    tokenFingerprint: asString(row['tokenFingerprint'], 'profiles[].tokenFingerprint'),
    hasCredential: asBoolean(row['hasCredential'], 'profiles[].hasCredential'),
    state: asString(row['state'], 'profiles[].state') ?? 'unknown',
    usage: readAllowance(row['usage']),
  };
}

// ---- the report ------------------------------------------------------------

let statusCache: { at: number; report: FreebuffReport } | null = null;
let statusInflight: Promise<FreebuffReport> | null = null;

function buildReport(payload: HelperPayload): FreebuffReport {
  if (payload['ok'] === undefined) {
    throw new FreebuffError(
      'the Freebuff helper answered without an ok field',
      'freebuff-account.ps1 status-all -Json must emit the whole report object',
    );
  }
  const live = asRecord(payload['live'], 'live');
  const app = asRecord(payload['app'], 'app');
  const counts = asRecord(payload['counts'], 'counts');
  const profilesRaw = payload['profiles'];
  if (!Array.isArray(profilesRaw)) {
    throw new FreebuffError(
      `the Freebuff helper reported profiles as ${JSON.stringify(profilesRaw)}`,
      'status-all -Json must always emit an array of profile rows, even an empty one',
    );
  }

  return {
    checkedAt: asString(payload['checkedAt'], 'checkedAt') ?? new Date().toISOString(),
    app: {
      running: asBoolean(app['running'], 'app.running'),
      processes: asNumber(app['processes'], 'app.processes'),
      installed: asBoolean(app['installed'], 'app.installed'),
      version: asString(app['version'], 'app.version'),
      installPath: asString(app['installPath'], 'app.installPath'),
      profilePath: asString(app['profilePath'], 'app.profilePath'),
      cliPath: asString(app['cliPath'], 'app.cliPath'),
      secureStore: asString(app['secureStore'], 'app.secureStore'),
    },
    live: {
      signedIn: asBoolean(live['signedIn'], 'live.signedIn'),
      email: asString(live['email'], 'live.email'),
      name: asString(live['name'], 'live.name'),
      id: asString(live['id'], 'live.id'),
      source: asString(live['source'], 'live.source'),
      tokenFingerprint: asString(live['tokenFingerprint'], 'live.tokenFingerprint'),
      detail: asString(live['detail'], 'live.detail') ?? 'the helper reported no detail',
    },
    profiles: profilesRaw.map(readProfileRow),
    counts: {
      profiles: asNumber(counts['profiles'], 'counts.profiles') ?? profilesRaw.length,
      signedIn: asBoolean(counts['signedIn'], 'counts.signedIn'),
      appRunning: asBoolean(counts['appRunning'], 'counts.appRunning'),
    },
    helper: asString(payload['helper'], 'helper') ?? '',
    accountRoot: asString(payload['accountRoot'], 'accountRoot'),
    statePath: asString(payload['statePath'], 'statePath'),
    secureStore: asString(payload['secureStore'], 'secureStore'),
    cliPath: asString(payload['cliPath'], 'cliPath'),
  };
}

/** one refresh shared by the health probe and the panel poll: whoever asks
 *  first pays for the pwsh process, the rest await the same promise. a failure
 *  is never cached. */
export async function readFreebuff(fresh = false): Promise<FreebuffReport> {
  if (!fresh && statusCache) {
    if (Date.now() - statusCache.at >= STATUS_TTL_MS && !statusInflight) {
      statusInflight = runHelper(['status-all', '-Json'], STATUS_TIMEOUT_MS, 'freebuff-account.ps1 status-all')
        .then((payload) => {
          const report = buildReport(payload);
          statusCache = { at: Date.now(), report };
          return report;
        })
        .finally(() => {
          statusInflight = null;
        });
      statusInflight = statusInflight.catch((err) => {
        statusInflight = null;
        throw err;
      });
    }
    if (statusCache && Date.now() - statusCache.at < STATUS_TTL_MS) return statusCache.report;
    if (statusInflight) return statusInflight;
  }

  const inflight = runHelper(['status-all', '-Json'], STATUS_TIMEOUT_MS, 'freebuff-account.ps1 status-all')
    .then((payload) => {
      const report = buildReport(payload);
      statusCache = { at: Date.now(), report };
      return report;
    })
    .finally(() => {
      statusInflight = null;
    });
  statusInflight = inflight;
  return inflight;
}

// ---- the actions -----------------------------------------------------------

/** the one-line verdict the strip shows. "no sign-in on this machine" is a
 * NORMAL state: the helper answered, the panel carries the verdict. the only
 * thing that turns the dot red is a helper that cannot run.
 *
 * the hours are the point of this pool, so the live account's remaining time
 * is in the verdict -- the profile count alone would say nothing about what
 * the pool is worth right now. */
export function freebuffDetail(report: FreebuffReport): string {
  const parts: string[] = [];
  if (report.live.signedIn) {
    parts.push(`live: ${report.live.email ?? 'a sign-in that names no account'}`);
  } else {
    parts.push('no live sign-in');
  }

  parts.push(`${report.counts.profiles} profile(s)`);

  const liveRow = report.profiles.find((profile) => profile.state === 'live');
  const hours = liveRow?.usage?.hoursLeft;
  if (hours !== null && hours !== undefined) {
    parts.push(`${hours} h left today`);
  }

  parts.push(
    report.app.running
      ? `app running (${report.app.processes ?? '?'} process(es))`
      : 'app not running',
  );

  return `freebuff: ${parts.join(' · ')}. ${
    report.live.signedIn
      ? `switching closes Freebuff, installs the target's sign-in (the secure store and the cli's copy) and reopens the app -- the app caches that sign-in and rewrites it on every refresh, so the restart is the switch.`
      : `press "open Freebuff", sign in, then "bank this sign-in".`
  }`;
}

/** the pool is keyed by email only, and the sign-in names its own account, so a
 *  label that is not an address never reaches the helper. same shape as the
 *  adcode/trae/antigravity transports, so the shared refusal check reads the
 *  same string on every one of them. */
function normalizedEmail(value: string | undefined, what: string): string {
  const email = (value ?? '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new FreebuffError(
      `"${email}" is not an account email`,
      `the account pool is keyed by email; pass the exact email of a stored profile (${what})`,
    );
  }
  return email;
}

/** switches close and reopen Freebuff and every action touches the live
 *  sign-in, so they run ONE at a time: two switches racing on one sign-in is
 *  how the wrong account ends up installed. */
let actionInFlight: Promise<HelperPayload> | null = null;

async function runAction(args: readonly string[], what: string): Promise<HelperPayload> {
  if (actionInFlight) {
    throw new FreebuffError(
      'another Freebuff account action is still running',
      'the helper holds the app while it switches; wait for it and press again',
    );
  }
  const promise = runHelper([...args, '-Json'], ACTION_TIMEOUT_MS, what);
  actionInFlight = promise;
  try {
    return await promise;
  } finally {
    actionInFlight = null;
    // every action changes what the next status read would say -- the live
    // account and its allowance -- so the cached report is dropped, or the
    // panel would keep drawing the state from before the press.
    statusCache = null;
  }
}

function actionResult(payload: HelperPayload, fallback: string): FreebuffActionResult {
  return {
    ok: asBoolean(payload['ok'], 'ok'),
    action: asString(payload['action'], 'action') ?? '',
    profile: asString(payload['profile'], 'profile'),
    message: asString(payload['message'], 'message') ?? fallback,
    email: asString(payload['email'], 'email'),
    usage: readAllowance(payload['usage']),
    usageError: asString(payload['usageError'], 'usageError'),
    liveUpdated: asBoolean(payload['liveUpdated'], 'liveUpdated'),
    restarted: asBoolean(payload['restarted'], 'restarted'),
  };
}

export async function switchAccount(email: string | undefined): Promise<FreebuffActionResult> {
  const profile = normalizedEmail(email, 'switching Freebuff accounts');
  const payload = await runAction(['use', profile], `freebuff-account.ps1 use ${profile}`);
  return actionResult(payload, `switched to ${profile}`);
}

/** re-read an account's own allowance. the token travels with the account, so
 *  this works for a stored account with the app closed. */
export async function refreshAccount(email: string | undefined): Promise<FreebuffActionResult> {
  const profile = normalizedEmail(email, 're-reading a Freebuff allowance');
  const payload = await runAction(['refresh', profile], `freebuff-account.ps1 refresh ${profile}`);
  return actionResult(payload, `re-read ${profile}'s allowance`);
}

/** adopt the sign-in Freebuff is holding right now as a profile. the sign-in
 *  carries its own account address, so the helper never has to guess one. */
export async function harvestAccount(email?: string): Promise<FreebuffActionResult> {
  const profile = email && email.trim() ? normalizedEmail(email, 'banking a Freebuff account') : null;
  const args = profile ? ['harvest', profile] : ['harvest'];
  const payload = await runAction(args, `freebuff-account.ps1 ${args.join(' ')}`);
  return actionResult(payload, profile ? `banked ${profile}` : 'banked the live sign-in under its own email');
}

/** start Freebuff so a human can sign in inside it. the api never sees a
 *  credential and never waits: the panel re-reads status on its next poll. */
export async function openApp(): Promise<FreebuffActionResult> {
  const payload = await runAction(['open'], 'freebuff-account.ps1 open');
  return actionResult(payload, 'started Freebuff');
}

// ---- the allowance ---------------------------------------------------------

export interface FreebuffUsage {
  readonly checkedAt: string;
  readonly account: {
    readonly email: string | null;
    readonly name: string | null;
  };
  readonly usage: FreebuffAllowance | null;
  readonly source: string;
}

function buildUsage(payload: HelperPayload): FreebuffUsage {
  if (payload['ok'] === undefined) {
    throw new FreebuffError(
      'the Freebuff helper answered without an ok field',
      'freebuff-account.ps1 usage -Json must emit the whole usage object',
    );
  }
  const account = asRecord(payload['account'], 'account');
  return {
    checkedAt: asString(payload['checkedAt'], 'checkedAt') ?? new Date().toISOString(),
    account: {
      email: asString(account['email'], 'account.email'),
      name: asString(account['name'], 'account.name'),
    },
    usage: readAllowance(payload['usage']),
    source: asString(payload['source'], 'source') ?? '',
  };
}

/** the allowance read costs one request to the server, so it is cached for a
 *  moment -- but a press of the button asks for it fresh. */
const USAGE_TIMEOUT_MS = 60_000;
const USAGE_TTL_MS = 15_000;

let usageCache: { at: number; usage: FreebuffUsage } | null = null;
let usageInflight: Promise<FreebuffUsage> | null = null;

export async function readFreebuffUsage(fresh = false): Promise<FreebuffUsage> {
  if (!fresh && usageCache && Date.now() - usageCache.at < USAGE_TTL_MS) return usageCache.usage;
  let inflight = usageInflight;
  if (!inflight) {
    inflight = runHelper(['usage', '-Json'], USAGE_TIMEOUT_MS, 'freebuff-account.ps1 usage')
      .then((payload) => {
        const usage = buildUsage(payload);
        usageCache = { at: Date.now(), usage };
        return usage;
      })
      .finally(() => {
        usageInflight = null;
      });
    usageInflight = inflight;
  }
  return inflight;
}
