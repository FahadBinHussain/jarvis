import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';

/**
 * Trae multi-account, through the trae helper.
 *
 * Trae is a VS Code fork and the whole signed-in session is ONE file,
 * %USERPROFILE%\.trae\trae-jwt-token, which the app itself rewrites on its own
 * schedule. Trae reads that token once per launch, so swapping it under a
 * running app changes nothing -- a switch closes Trae, installs the profile's
 * token and reopens it. All of that, plus the file set that travels with an
 * account, the offline uid decode and the "a sign-in the auth service cannot
 * name is refused" rule, belongs to the helper named by SECTION_TRAE_HELPER
 * (trae.ai\trae-account.ps1 in the private repo -- NOT a mainframe helper).
 *
 * The api does exactly two things, same as the minimax and adcode transports:
 *  - run `status-all -Json` and render what the helper says;
 *  - run `use` / `refresh` / `harvest` / `open` when a button is pressed.
 *
 * There is no device-code flow in Trae's bundle, so `open` plus `harvest` is
 * the "add account" path: open the IDE, sign in with Google/GitHub/email,
 * then bank that sign-in.
 *
 * WHAT THIS IS NOT: the hub authenticates a request by the signed-in
 * credential, not by the uid a request claims (a foreign live token answers
 * 1001, a mismatched pair 4015). Moving the live token is what makes the IDE
 * *be* the other account; it does not make one account's existing chat
 * sessions drivable from the other. That is the fork route's job, and it is
 * documented in trae.ai/AGENTS.md.
 */

export const TRAE_HELPER_ENV = 'SECTION_TRAE_HELPER';

const SHELL = 'pwsh';
/** status-all may name an unbanked live sign-in with one GetUserInfo round
 *  trip; the helper caches that answer, but the first call after a sign-in
 *  pays for it. */
const STATUS_TIMEOUT_MS = 40_000;
/** a switch closes Trae (up to 45s of save prompts), renews, swaps the token
 *  and relaunches (up to 45s more). */
const ACTION_TIMEOUT_MS = 240_000;
const STATUS_TTL_MS = 20_000;

export class TraeError extends Error {
  constructor(
    message: string,
    readonly hint: string,
  ) {
    super(message);
  }
}

export interface TraeApp {
  readonly running: boolean;
  readonly windows: number | null;
  readonly processes: number | null;
}

export interface TraeLive {
  readonly signedIn: boolean;
  readonly uid: string | null;
  readonly uidFingerprint: string | null;
  readonly email: string | null;
  readonly displayName: string | null;
  readonly provider: string | null;
  /** 'profile' when a stored row owns this identity, 'auth' when only the
   *  auth service could name it, null when neither could. */
  readonly emailSource: string | null;
  readonly profile: string | null;
  /** a live sign-in the auth service cannot put an address on: it has no key
   *  to file a profile under, so the helper refuses to bank it. */
  readonly anonymous: boolean;
  readonly tokenFingerprint: string | null;
  readonly expiresAt: string | null;
  readonly expired: boolean;
  readonly tokenFile: string | null;
  readonly identityError: string | null;
  readonly detail: string;
}

export interface TraeProfile {
  readonly email: string;
  readonly uid: string | null;
  readonly uidFingerprint: string | null;
  readonly displayName: string | null;
  readonly provider: string | null;
  readonly avatarUrl: string | null;
  readonly emailSource: string | null;
  readonly state: string;
  readonly isActive: boolean;
  readonly isLive: boolean;
  /** a token the auth service refused outright: it cannot mint from itself and
   *  Trae rewrites the live file, so this profile only comes back by signing in
   *  again inside the IDE. */
  readonly tokenDead: boolean;
  readonly tokenDeadReason: string | null;
  readonly tokenFingerprint: string | null;
  readonly expiresAt: string | null;
  readonly expired: boolean;
  readonly savedAt: string | null;
  readonly updatedAt: string | null;
  /** when this profile last became the active one (switch/harvest). the monitor
   *  tints a row red when this lands on today's date. */
  readonly switchedAt: string | null;
  readonly refreshedAt: string | null;
  readonly tokenCheckedAt: string | null;
  readonly identityError: string | null;
  readonly folder: string | null;
  readonly tokenFile: string | null;
}

export interface TraeReport {
  readonly checkedAt: string;
  readonly app: TraeApp;
  readonly active: string | null;
  readonly live: TraeLive;
  readonly profiles: readonly TraeProfile[];
  readonly counts: {
    readonly profiles: number;
    readonly signedIn: boolean;
    readonly appRunning: boolean;
    readonly expired: number;
    readonly tokenDead: number;
  };
  readonly helper: string;
  readonly accountRoot: string | null;
  readonly authBase: string | null;
  readonly tokenFile: string | null;
  readonly accountFiles: readonly string[];
  readonly ideVersion: string | null;
  readonly ideVersionError: string | null;
  /** the profile whose stored token was behind the app's own rotation and has
   *  just been re-banked by this read. null when nothing moved. */
  readonly rebankedProfile: string | null;
  readonly rebankError: string | null;
}

/** the helper's -Json payload, exactly as trae-account.ps1 writes it. */
interface HelperPayload {
  readonly [key: string]: unknown;
}

function resolveHelper(): string {
  const helper = process.env[TRAE_HELPER_ENV]?.trim() || null;
  if (!helper) {
    throw new TraeError(
      `${TRAE_HELPER_ENV} is not set in apps/api/.env, so there is no Trae helper to run`,
      `set it to trae.ai\\trae-account.ps1 (expanded, not %APPDATA%-style relative), then restart the api`,
    );
  }
  if (!existsSync(helper)) {
    throw new TraeError(
      `the Trae helper at ${helper} does not exist`,
      `fix ${TRAE_HELPER_ENV} in apps/api/.env; the api will not inline the switch logic`,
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
            new TraeError(
              `${SHELL} is not on PATH for the api, so ${what} cannot run`,
              `install PowerShell 7 (scoop install pwsh7) or set PATH for the api process`,
            ),
          );
          return;
        }
        if (failure?.killed) {
          reject(
            new TraeError(
              `${what} did not answer within ${Math.round(timeoutMs / 1000)}s`,
              `run "pwsh -File ${helper} ${args.join(' ')}" by hand and see where it stalls`,
            ),
          );
          return;
        }
        // a refusal throws with no json on stdout; the stderr text IS the reason,
        // so it is carried into the fix instead of being swallowed.
        const start = stdout.indexOf('{');
        if (start < 0) {
          reject(
            new TraeError(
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
            new TraeError(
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
  throw new TraeError(
    `the helper reported ${field} as ${JSON.stringify(value)}`,
    `trae-account.ps1 changed its payload shape; apps/api/src/trae.ts reads it as a string`,
  );
}

function asNumber(value: unknown, field: string): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throw new TraeError(
      `the helper reported ${field} as ${JSON.stringify(value)}, which is not a number`,
      `trae-account.ps1 changed its payload shape; apps/api/src/trae.ts reads it as a number`,
    );
  }
  return n;
}

function asBoolean(value: unknown, field: string): boolean {
  if (typeof value === 'boolean') return value;
  if (value === null || value === undefined) return false;
  throw new TraeError(
    `the helper reported ${field} as ${JSON.stringify(value)}, which is not true or false`,
    `trae-account.ps1 changed its payload shape; fix the field or apps/api/src/trae.ts`,
  );
}

function asRecord(value: unknown, field: string): HelperPayload {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as HelperPayload;
  throw new TraeError(
    `the helper reported ${field} as ${JSON.stringify(value)}`,
    `trae-account.ps1 changed its payload shape; this api expects an object there`,
  );
}

function asStringArray(value: unknown, field: string): readonly string[] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new TraeError(
      `the helper reported ${field} as ${JSON.stringify(value)}`,
      `trae-account.ps1 changed its payload shape; this api expects an array of strings`,
    );
  }
  return value.map((item) => asString(item, field) ?? '');
}

function readProfileRow(raw: unknown): TraeProfile {
  const row = asRecord(raw, 'profiles[] entry');
  const email = asString(row['email'], 'profiles[].email');
  if (!email) {
    throw new TraeError(
      `a profile row came back without an email: ${JSON.stringify(raw)}`,
      'profiles are keyed by account email only; trae-account.ps1 must always name one',
    );
  }
  return {
    email,
    uid: asString(row['uid'], 'profiles[].uid'),
    uidFingerprint: asString(row['uidFingerprint'], 'profiles[].uidFingerprint'),
    displayName: asString(row['displayName'], 'profiles[].displayName'),
    provider: asString(row['provider'], 'profiles[].provider'),
    avatarUrl: asString(row['avatarUrl'], 'profiles[].avatarUrl'),
    emailSource: asString(row['emailSource'], 'profiles[].emailSource'),
    state: asString(row['state'], 'profiles[].state') ?? 'unknown',
    isActive: asBoolean(row['isActive'], 'profiles[].isActive'),
    isLive: asBoolean(row['isLive'], 'profiles[].isLive'),
    tokenDead: asBoolean(row['tokenDead'], 'profiles[].tokenDead'),
    tokenDeadReason: asString(row['tokenDeadReason'], 'profiles[].tokenDeadReason'),
    tokenFingerprint: asString(row['tokenFingerprint'], 'profiles[].tokenFingerprint'),
    expiresAt: asString(row['expiresAt'], 'profiles[].expiresAt'),
    expired: asBoolean(row['expired'], 'profiles[].expired'),
    savedAt: asString(row['savedAt'], 'profiles[].savedAt'),
    updatedAt: asString(row['updatedAt'], 'profiles[].updatedAt'),
    switchedAt: asString(row['switchedAt'], 'profiles[].switchedAt'),
    refreshedAt: asString(row['refreshedAt'], 'profiles[].refreshedAt'),
    tokenCheckedAt: asString(row['tokenCheckedAt'], 'profiles[].tokenCheckedAt'),
    identityError: asString(row['identityError'], 'profiles[].identityError'),
    folder: asString(row['folder'], 'profiles[].folder'),
    tokenFile: asString(row['tokenFile'], 'profiles[].tokenFile'),
  };
}

// ---- the report ------------------------------------------------------------

let statusCache: { at: number; report: TraeReport } | null = null;
let statusInflight: Promise<TraeReport> | null = null;

function buildReport(payload: HelperPayload): TraeReport {
  if (payload['ok'] === undefined) {
    throw new TraeError(
      'the Trae helper answered without an ok field',
      'trae-account.ps1 status-all -Json must emit the whole report object',
    );
  }
  const live = asRecord(payload['live'], 'live');
  const app = asRecord(payload['app'], 'app');
  const counts = asRecord(payload['counts'], 'counts');
  const profilesRaw = payload['profiles'];
  if (!Array.isArray(profilesRaw)) {
    throw new TraeError(
      `the Trae helper reported profiles as ${JSON.stringify(profilesRaw)}`,
      'status-all -Json must always emit an array of profile rows, even an empty one',
    );
  }

  return {
    checkedAt: asString(payload['checkedAt'], 'checkedAt') ?? new Date().toISOString(),
    app: {
      running: asBoolean(app['running'], 'app.running'),
      windows: asNumber(app['windows'], 'app.windows'),
      processes: asNumber(app['processes'], 'app.processes'),
    },
    active: asString(payload['active'], 'active'),
    live: {
      signedIn: asBoolean(live['signedIn'], 'live.signedIn'),
      uid: asString(live['uid'], 'live.uid'),
      uidFingerprint: asString(live['uidFingerprint'], 'live.uidFingerprint'),
      email: asString(live['email'], 'live.email'),
      displayName: asString(live['displayName'], 'live.displayName'),
      provider: asString(live['provider'], 'live.provider'),
      emailSource: asString(live['emailSource'], 'live.emailSource'),
      profile: asString(live['profile'], 'live.profile'),
      anonymous: asBoolean(live['anonymous'], 'live.anonymous'),
      tokenFingerprint: asString(live['tokenFingerprint'], 'live.tokenFingerprint'),
      expiresAt: asString(live['expiresAt'], 'live.expiresAt'),
      expired: asBoolean(live['expired'], 'live.expired'),
      tokenFile: asString(live['tokenFile'], 'live.tokenFile'),
      identityError: asString(live['identityError'], 'live.identityError'),
      detail: asString(live['detail'], 'live.detail') ?? 'the helper reported no detail',
    },
    profiles: profilesRaw.map(readProfileRow),
    counts: {
      profiles: asNumber(counts['profiles'], 'counts.profiles') ?? profilesRaw.length,
      signedIn: asBoolean(counts['signedIn'], 'counts.signedIn'),
      appRunning: asBoolean(counts['appRunning'], 'counts.appRunning'),
      expired: asNumber(counts['expired'], 'counts.expired') ?? 0,
      tokenDead: asNumber(counts['tokenDead'], 'counts.tokenDead') ?? 0,
    },
    helper: asString(payload['helper'], 'helper') ?? '',
    accountRoot: asString(payload['accountRoot'], 'accountRoot'),
    authBase: asString(payload['authBase'], 'authBase'),
    tokenFile: asString(payload['tokenFile'], 'tokenFile'),
    accountFiles: asStringArray(payload['accountFiles'], 'accountFiles'),
    ideVersion: asString(payload['ideVersion'], 'ideVersion'),
    ideVersionError: asString(payload['ideVersionError'], 'ideVersionError'),
    rebankedProfile: asString(payload['rebankedProfile'], 'rebankedProfile'),
    rebankError: asString(payload['rebankError'], 'rebankError'),
  };
}

/** one refresh shared by the health probe and the panel poll: whoever asks
 *  first pays for the pwsh process, the rest await the same promise. a failure
 *  is never cached. */
export async function readTrae(fresh = false): Promise<TraeReport> {
  if (!fresh && statusCache) {
    if (Date.now() - statusCache.at >= STATUS_TTL_MS && !statusInflight) {
      statusInflight = runHelper(['status-all', '-Json'], STATUS_TIMEOUT_MS, 'trae-account.ps1 status-all')
        .then((payload) => {
          const report = buildReport(payload);
          statusCache = { at: Date.now(), report };
          return report;
        })
        .catch((err) => {
          console.warn('[trae] background refresh failed:', err);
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
    inflight = runHelper(['status-all', '-Json'], STATUS_TIMEOUT_MS, 'trae-account.ps1 status-all')
      .then((payload) => {
        const report = buildReport(payload);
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

/** the one-line verdict the strip shows. "no token on this machine" and "the
 *  live sign-in has no address on it" are NORMAL states: the helper answered,
 *  the panel carries the verdict. a dead token is different and says so,
 *  because that profile only comes back by signing in again. */
export function traeDetail(report: TraeReport): string {
  const parts: string[] = [];
  if (report.live.signedIn) {
    if (report.live.email) parts.push(`live: ${report.live.email}`);
    else if (report.live.profile) parts.push(`live: ${report.live.profile}`);
    else parts.push('live: a sign-in the auth service cannot name -- it has no address to key a profile by');
  } else {
    parts.push('no live sign-in');
  }

  parts.push(
    report.counts.tokenDead > 0
      ? `${report.counts.profiles} profile(s), ${report.counts.tokenDead} needing a new sign-in`
      : `${report.counts.profiles} profile(s)`,
  );
  if (report.rebankedProfile) parts.push(`re-banked ${report.rebankedProfile}'s newest token`);
  parts.push(
    report.app.running
      ? `app running (${report.app.windows ?? '?'} window(s))`
      : 'app not running',
  );

  return `trae: ${parts.join(' · ')}. ${
    report.live.signedIn
      ? `switching closes Trae, renews the target token, swaps it into the live file and reopens the IDE -- Trae reads that token once per launch, so the restart is the switch.`
      : `press "open Trae", sign in, then "bank this sign-in".`
  }`;
}

// ---- actions ---------------------------------------------------------------

let actionInFlight: Promise<HelperPayload> | null = null;

function normalizedEmail(email: string | undefined, what: string): string {
  const value = (email ?? '').trim().toLowerCase();
  if (!value) {
    throw new TraeError(
      `${what} needs an account email`,
      'profiles are keyed by account email only -- press a stored profile row, which sends its email',
    );
  }
  // same shape the helper asserts in Normalize-ProfileName; a mismatch here would
  // let a label through and the helper would be the one to reject it, mid-action.
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
    throw new TraeError(
      `"${email}" is not an account email`,
      'the account pool is keyed by email; pass the exact email of a stored profile',
    );
  }
  return value;
}

/** switches close and reopen Trae and every action touches the live token, so
 *  they run ONE at a time: two switches racing on one token file is how the
 *  outgoing account's newest token gets lost. */
async function runAction(args: readonly string[], what: string): Promise<HelperPayload> {
  if (actionInFlight) {
    throw new TraeError(
      'another Trae account action is still running',
      'the helper holds the IDE while it switches; wait for it and press again',
    );
  }
  const promise = runHelper([...args, '-Json'], ACTION_TIMEOUT_MS, what);
  actionInFlight = promise;
  try {
    return await promise;
  } finally {
    actionInFlight = null;
  }
}

export interface TraeActionResult {
  readonly ok: boolean;
  readonly action: string | null;
  readonly profile: string | null;
  readonly message: string;
  readonly uid: string | null;
  readonly tokenFingerprint: string | null;
  readonly expiresAt?: string | null;
  readonly emailSource?: string | null;
  readonly authError?: string | null;
  /** only `use` observes the app, so only it answers these. undefined means
   *  "this verb did not report it" -- the panel omits the chip rather than
   *  printing a false verdict. */
  readonly appWasRunning?: boolean;
  readonly appRunning?: boolean;
  readonly appLaunched?: boolean;
  readonly appPid?: number | null;
  readonly launchError?: string | null;
  readonly liveUpdated?: boolean;
}

function actionResult(payload: HelperPayload, fallback: string): TraeActionResult {
  return {
    ok: asBoolean(payload['ok'], 'ok'),
    action: asString(payload['action'], 'action'),
    profile: asString(payload['profile'], 'profile'),
    message: asString(payload['message'], 'message') ?? fallback,
    uid: asString(payload['uid'], 'uid'),
    tokenFingerprint: asString(payload['tokenFingerprint'], 'tokenFingerprint'),
    ...(payload['expiresAt'] === undefined
      ? {}
      : { expiresAt: asString(payload['expiresAt'], 'expiresAt') }),
    ...(payload['emailSource'] === undefined
      ? {}
      : { emailSource: asString(payload['emailSource'], 'emailSource') }),
    ...(payload['authError'] === undefined
      ? {}
      : { authError: asString(payload['authError'], 'authError') }),
    ...(payload['appWasRunning'] === undefined
      ? {}
      : { appWasRunning: asBoolean(payload['appWasRunning'], 'appWasRunning') }),
    ...(payload['appRunning'] === undefined
      ? {}
      : { appRunning: asBoolean(payload['appRunning'], 'appRunning') }),
    ...(payload['appLaunched'] === undefined
      ? {}
      : { appLaunched: asBoolean(payload['appLaunched'], 'appLaunched') }),
    ...(payload['appPid'] === undefined
      ? {}
      : { appPid: asNumber(payload['appPid'], 'appPid') }),
    ...(payload['launchError'] === undefined
      ? {}
      : { launchError: asString(payload['launchError'], 'launchError') }),
    ...(payload['liveUpdated'] === undefined
      ? {}
      : { liveUpdated: asBoolean(payload['liveUpdated'], 'liveUpdated') }),
  };
}

export async function switchAccount(email: string | undefined): Promise<TraeActionResult> {
  const profile = normalizedEmail(email, 'switching Trae accounts');
  const payload = await runAction(['use', profile], `trae-account.ps1 use ${profile}`);
  return actionResult(payload, `switched to ${profile}`);
}

export async function refreshAccount(email: string | undefined): Promise<TraeActionResult> {
  const profile = normalizedEmail(email, 'renewing a Trae token');
  const payload = await runAction(['refresh', profile], `trae-account.ps1 refresh ${profile}`);
  return actionResult(payload, `renewed ${profile}`);
}

/** adopt the sign-in Trae is holding right now as a profile. the helper takes
 *  the address from the auth service, never from the panel: Trae stores no
 *  email beside the token, and a sign-in the service cannot name is refused
 *  with its own instruction instead of being saved under a guess. */
export async function harvestAccount(email?: string): Promise<TraeActionResult> {
  const profile = email && email.trim() ? normalizedEmail(email, 'banking a Trae account') : null;
  const args = profile ? ['harvest', profile] : ['harvest'];
  const payload = await runAction(args, `trae-account.ps1 ${args.join(' ')}`);
  return actionResult(payload, profile ? `banked ${profile}` : 'banked the live sign-in under its own email');
}

/** start Trae so a human can sign in inside it. the api never sees a
 *  credential and never waits: the panel re-reads status on its next poll. */
export async function openApp(): Promise<TraeActionResult> {
  const payload = await runAction(['open'], 'trae-account.ps1 open');
  return actionResult(payload, 'started Trae');
}
