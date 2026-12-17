import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';

/**
 * Antigravity multi-account, through the antigravity helper.
 *
 * Antigravity (the Google IDE) keeps ONE signed-in Google credential, and it
 * does not live in a file: it is a generic entry in the WINDOWS CREDENTIAL
 * MANAGER, target `gemini:antigravity`, whose blob is a plain utf-8 json
 * `{"token":{...},"auth_method":"consumer","id_token_email":"..."}`.
 *
 * The language server (resources\bin\language_server.exe, a go binary using
 * go-keyring) reads that entry at start-up, refreshes it when the access
 * token expires, and writes the refreshed token back to the same entry. So the
 * restart IS the switch: swapping the credential under a running IDE changes
 * nothing, because the running app also rewrites the entry whenever it
 * refreshes. `use` closes the IDE, installs the target's credential and
 * reopens it.
 *
 * Two files travel with the credential -- `%APPDATA%\Antigravity\
 * credential-user-scope` (the scope id, which is `u` + sha256(google account
 * uid)[0..16]) and the `jetski.onboarding.lastLoginUsername` key inside
 * `%APPDATA%\Antigravity\app_storage.json` -- and the helper moves them with
 * it, so a switch installs the WHOLE sign-in.
 *
 * All of that, plus the profile store, the bank, the renew and the
 * "a sign-in that names no account has no key" rule, belongs to the helper
 * named by SECTION_ANTIGRAVITY_HELPER (antigravity.google\antigravity-account.ps1
 * in the private repo -- NOT a mainframe helper).
 *
 * The api does exactly two things, same as the minimax, adcode and trae
 * transports:
 *  - run `status-all -Json` and render what the helper says;
 *  - run `use` / `refresh` / `harvest` / `open` / `usage` when a button is
 *    pressed.
 *
 * `usage` is the quota card the IDE draws for itself. it is NOT a rest call:
 * the IDE asks its own language server, and the helper does that. so the
 * quota can only be read while Antigravity is running -- with the IDE closed
 * the helper refuses, and the api turns that refusal into the { error, fix }
 * the panel shows.
 *
 * There is no device-code flow in Antigravity's bundle, so `open` plus
 * `harvest` is the "add account" path: open the IDE, sign in with a google
 * account, then bank that sign-in.
 *
 * WHAT THIS IS NOT: the google credential is the account. Moving it makes the
 * IDE *be* the other account; it does not make one account's existing
 * conversations drivable from the other.
 */

export const ANTIGRAVITY_HELPER_ENV = 'SECTION_ANTIGRAVITY_HELPER';

const SHELL = 'pwsh';
/** status-all reads the credential manager, the profile store and the process
 *  list. It only reaches the network when the app rewrote the credential, so
 *  it stays cheap enough to ride the panel's poll. */
const STATUS_TIMEOUT_MS = 40_000;
/** a switch closes Antigravity (up to 25s), renews the token, swaps the
 *  credential and relaunches the IDE (up to 40s more). */
const ACTION_TIMEOUT_MS = 240_000;
const STATUS_TTL_MS = 20_000;

export class AntigravityError extends Error {
  constructor(
    message: string,
    readonly hint: string,
  ) {
    super(message);
  }
}

export interface AntigravityApp {
  readonly running: boolean;
  readonly processes: number | null;
  readonly ideProcesses: number | null;
  readonly installed: boolean;
  readonly version: string | null;
  readonly installPath: string | null;
}

export interface AntigravityLive {
  readonly signedIn: boolean;
  readonly email: string | null;
  /** google's own account id (`sub`), read from the tokeninfo endpoint when
   *  the credential is banked. null until then. */
  readonly sub: string | null;
  readonly uidFingerprint: string | null;
  readonly authMethod: string | null;
  /** 'credential' when the credential itself named the account. the id_token
   *  email is IN the credential, so this pool never has to guess a name. */
  readonly emailSource: string | null;
  /** a live sign-in that names no account: it has no key to file a profile
   *  under, so the helper refuses to bank it. */
  readonly anonymous: boolean;
  readonly tokenFingerprint: string | null;
  readonly expiresAt: string | null;
  readonly expired: boolean;
  readonly scopeValue: string | null;
  readonly scopes: readonly string[];
  /** the account name the IDE itself shows, read from app_storage.json. */
  readonly ideUsername: string | null;
  readonly detail: string;
}

/** one shared limit, as it was recorded when the account was switched away. */
export interface AntigravityProfileUsageLane {
  readonly id: string;
  readonly displayName: string;
  readonly window: string;
  readonly percentLeft: number | null;
  readonly resetTime: string | null;
}

/** one model, as it was recorded. */
export interface AntigravityProfileUsageModel {
  readonly id: string;
  readonly displayName: string;
  readonly lane: string;
  readonly percentLeft: number | null;
  readonly resetTime: string | null;
}

/** one entry of the trail: a reading taken at a switch. */
export interface AntigravityProfileUsageHistoryEntry {
  readonly recordedAt: string;
  /** what that reading said: 'spent', 'untouched' or 'not-started'. */
  readonly state: string;
  readonly percentLeft: number | null;
  readonly resetTime: string | null;
}

/**
 * The quota reading the pool keeps for an account that is not live any more.
 *
 * The quota can only be read out of a RUNNING ide, so it is taken at the
 * moment the account is switched away from -- the last moment it can be read
 * without signing back in. what the panel shows is the reset time: when the
 * account is usable again.
 */
export interface AntigravityProfileUsage {
  readonly recordedAt: string;
  readonly account: string | null;
  readonly plan: string | null;
  /** what the reading actually says:
   *  'spent'       the limit was drawn from -- the numbers below are real.
   *  'untouched'   the window is open, but nothing has been spent from it yet.
   *  'not-started' the ide reports no window at all for this account.
   *
   *  a reading taken BEFORE the account's first request is not a quota: the
   *  ide answers 100% and a refill date that moves with every read, so it is
   *  stored as the fact that it has not started, never as a number. */
  readonly state: string;
  /** the helper's own sentence about that state. */
  readonly note: string | null;
  /** where the reading came from: 'switch' (the account was being left) or
   *  'live' (the account is the one signed in right now). */
  readonly kind: string;
  /** the lowest lane: the limit that runs out first is the binding one. */
  readonly percentLeft: number | null;
  /** the soonest reset among the depleted lanes: when the account frees up. */
  readonly resetTime: string | null;
  readonly lanes: readonly AntigravityProfileUsageLane[];
  readonly models: readonly AntigravityProfileUsageModel[];
  readonly history: readonly AntigravityProfileUsageHistoryEntry[];
}

export interface AntigravityProfile {
  readonly email: string;
  readonly sub: string | null;
  readonly uidFingerprint: string | null;
  readonly authMethod: string | null;
  readonly emailSource: string | null;
  readonly state: string;
  readonly isActive: boolean;
  readonly isLive: boolean;
  readonly tokenFingerprint: string | null;
  readonly expiresAt: string | null;
  readonly expired: boolean;
  readonly savedAt: string | null;
  readonly updatedAt: string | null;
  /** when this profile last became the active one (switch/harvest). the
   *  monitor tints a row red when this lands on today's date. */
  readonly switchedAt: string | null;
  readonly refreshedAt: string | null;
  readonly scopeValue: string | null;
  readonly scopes: readonly string[];
  readonly folder: string | null;
  /** the quota reading taken when this account was last switched away from.
   *  null until it has been used once. */
  readonly usage: AntigravityProfileUsage | null;
}

export interface AntigravityReport {
  readonly checkedAt: string;
  readonly active: string | null;
  readonly app: AntigravityApp;
  readonly live: AntigravityLive;
  readonly profiles: readonly AntigravityProfile[];
  readonly counts: {
    readonly profiles: number;
    readonly signedIn: boolean;
    readonly appRunning: boolean;
    readonly expired: number;
    readonly anonymous: number;
  };
  readonly helper: string;
  readonly accountRoot: string | null;
  /** the windows credential manager target the IDE's credential lives under. */
  readonly credentialTarget: string | null;
  readonly credentialScopeFile: string | null;
  readonly appStorageFile: string | null;
  /** the profile whose stored credential was behind the app's own rotation and
   *  has just been re-banked by this read. null when nothing moved. */
  readonly rebankedProfile: string | null;
  readonly rebankError: string | null;
}

/** the helper's -Json payload, exactly as antigravity-account.ps1 writes it. */
interface HelperPayload {
  readonly [key: string]: unknown;
}

function resolveHelper(): string {
  const helper = process.env[ANTIGRAVITY_HELPER_ENV]?.trim() || null;
  if (!helper) {
    throw new AntigravityError(
      `${ANTIGRAVITY_HELPER_ENV} is not set in apps/api/.env, so there is no Antigravity helper to run`,
      `set it to antigravity.google\\antigravity-account.ps1 (expanded, not %APPDATA%-style relative), then restart the api`,
    );
  }
  if (!existsSync(helper)) {
    throw new AntigravityError(
      `the Antigravity helper at ${helper} does not exist`,
      `fix ${ANTIGRAVITY_HELPER_ENV} in apps/api/.env; the api will not inline the switch logic`,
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
            new AntigravityError(
              `${SHELL} is not on PATH for the api, so ${what} cannot run`,
              `install PowerShell 7 (scoop install pwsh7) or set PATH for the api process`,
            ),
          );
          return;
        }
        if (failure?.killed) {
          reject(
            new AntigravityError(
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
            new AntigravityError(
              reason || `${what} printed no json${err ? ` (${err.message})` : ''}`,
              reason
                ? `the antigravity helper refused. run "pwsh -File ${helper} ${args.join(' ')}" by hand to see it yourself`
                : `run "pwsh -File ${helper} ${args.join(' ')}" by hand; stderr: (empty)`,
            ),
          );
          return;
        }
        try {
          resolve(JSON.parse(stdout.slice(start)) as HelperPayload);
        } catch (parseErr) {
          reject(
            new AntigravityError(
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
  throw new AntigravityError(
    `the helper reported ${field} as ${JSON.stringify(value)}`,
    `antigravity-account.ps1 changed its payload shape; apps/api/src/antigravity.ts reads it as a string`,
  );
}

function asNumber(value: unknown, field: string): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throw new AntigravityError(
      `the helper reported ${field} as ${JSON.stringify(value)}, which is not a number`,
      `antigravity-account.ps1 changed its payload shape; apps/api/src/antigravity.ts reads it as a number`,
    );
  }
  return n;
}

function asBoolean(value: unknown, field: string): boolean {
  if (typeof value === 'boolean') return value;
  if (value === null || value === undefined) return false;
  throw new AntigravityError(
    `the helper reported ${field} as ${JSON.stringify(value)}, which is not true or false`,
    `antigravity-account.ps1 changed its payload shape; fix the field or apps/api/src/antigravity.ts`,
  );
}

function asRecord(value: unknown, field: string): HelperPayload {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as HelperPayload;
  throw new AntigravityError(
    `the helper reported ${field} as ${JSON.stringify(value)}`,
    `antigravity-account.ps1 changed its payload shape; this api expects an object there`,
  );
}

function asStringArray(value: unknown, field: string): readonly string[] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new AntigravityError(
      `the helper reported ${field} as ${JSON.stringify(value)}`,
      `antigravity-account.ps1 changed its payload shape; this api expects an array of strings`,
    );
  }
  return value.map((item) => asString(item, field) ?? '');
}

function readRecordedUsageLane(raw: unknown): AntigravityProfileUsageLane {
  const row = asRecord(raw, 'profiles[].usage.lanes[] entry');
  return {
    id: asString(row['id'], 'profiles[].usage.lanes[].id') ?? '',
    displayName: asString(row['displayName'], 'profiles[].usage.lanes[].displayName') ?? '',
    window: asString(row['window'], 'profiles[].usage.lanes[].window') ?? '',
    percentLeft: asNumber(row['percentLeft'], 'profiles[].usage.lanes[].percentLeft'),
    resetTime: asString(row['resetTime'], 'profiles[].usage.lanes[].resetTime'),
  };
}

function readRecordedUsageModel(raw: unknown): AntigravityProfileUsageModel {
  const row = asRecord(raw, 'profiles[].usage.models[] entry');
  return {
    id: asString(row['id'], 'profiles[].usage.models[].id') ?? '',
    displayName: asString(row['displayName'], 'profiles[].usage.models[].displayName') ?? '',
    lane: asString(row['lane'], 'profiles[].usage.models[].lane') ?? '',
    percentLeft: asNumber(row['percentLeft'], 'profiles[].usage.models[].percentLeft'),
    resetTime: asString(row['resetTime'], 'profiles[].usage.models[].resetTime'),
  };
}

function readRecordedUsageHistory(raw: unknown): AntigravityProfileUsageHistoryEntry {
  const row = asRecord(raw, 'profiles[].usage.history[] entry');
  return {
    recordedAt: asString(row['recordedAt'], 'profiles[].usage.history[].recordedAt') ?? '',
    // a reading from before the state existed was only ever taken at a
    // switch, and a switch is only worth recording when the limit was used.
    state: asString(row['state'], 'profiles[].usage.history[].state') ?? 'spent',
    percentLeft: asNumber(row['percentLeft'], 'profiles[].usage.history[].percentLeft'),
    resetTime: asString(row['resetTime'], 'profiles[].usage.history[].resetTime'),
  };
}

/** the recorded reading, or null when the account has never been switched
 *  away from and so has never been recorded. */
function readRecordedUsage(raw: unknown): AntigravityProfileUsage | null {
  if (raw === null || raw === undefined) return null;
  const row = asRecord(raw, 'profiles[].usage');
  const lanes = row['lanes'];
  const models = row['models'];
  const history = row['history'];
  if (!Array.isArray(lanes)) {
    throw new AntigravityError(
      `the Antigravity helper reported a recorded usage as ${JSON.stringify(raw)}`,
      'antigravity-account.ps1 must write a usage record with a lanes array',
    );
  }
  if (!Array.isArray(models)) {
    throw new AntigravityError(
      `the Antigravity helper reported a recorded usage as ${JSON.stringify(raw)}`,
      'antigravity-account.ps1 must write a usage record with a models array',
    );
  }
  const parsedLanes = lanes.map(readRecordedUsageLane);
  let percentLeft = asNumber(row['percentLeft'], 'profiles[].usage.percentLeft');
  let resetTime = asString(row['resetTime'], 'profiles[].usage.resetTime');

  // The accounts pool tracks the weekly limit refill, not the 5-hour rolling session limit.
  const weeklyLanes = parsedLanes.filter((l) => l.window === 'weekly' && l.resetTime);
  if (weeklyLanes.length > 0) {
    const depleted = weeklyLanes.filter((l) => l.percentLeft !== null && l.percentLeft <= 0);
    const candidates = depleted.length > 0 ? depleted : weeklyLanes;
    let soonestWeekly: string | null = null;
    for (const c of candidates) {
      if (!soonestWeekly || (c.resetTime && c.resetTime < soonestWeekly)) {
        soonestWeekly = c.resetTime;
      }
    }
    if (soonestWeekly) {
      resetTime = soonestWeekly;
    }
    let lowestWeeklyPercent: number | null = null;
    for (const c of weeklyLanes) {
      if (c.percentLeft !== null && (lowestWeeklyPercent === null || c.percentLeft < lowestWeeklyPercent)) {
        lowestWeeklyPercent = c.percentLeft;
      }
    }
    if (lowestWeeklyPercent !== null) {
      percentLeft = lowestWeeklyPercent;
    }
  }

  return {
    recordedAt: asString(row['recordedAt'], 'profiles[].usage.recordedAt') ?? '',
    account: asString(row['account'], 'profiles[].usage.account'),
    plan: asString(row['plan'], 'profiles[].usage.plan'),
    // a record written before the state existed predates the rule, and every
    // one of those was a reading of a limit the account had drawn from.
    state: asString(row['state'], 'profiles[].usage.state') ?? 'spent',
    note: asString(row['note'], 'profiles[].usage.note'),
    kind: asString(row['kind'], 'profiles[].usage.kind') ?? 'switch',
    percentLeft,
    resetTime,
    lanes: parsedLanes,
    models: models.map(readRecordedUsageModel),
    history: Array.isArray(history) ? history.map(readRecordedUsageHistory) : [],
  };
}

function readProfileRow(raw: unknown): AntigravityProfile {
  const row = asRecord(raw, 'profiles[] entry');
  const email = asString(row['email'], 'profiles[].email');
  if (!email) {
    throw new AntigravityError(
      `a profile row came back without an email: ${JSON.stringify(raw)}`,
      'profiles are keyed by account email only; antigravity-account.ps1 must always name one',
    );
  }
  return {
    email,
    sub: asString(row['sub'], 'profiles[].sub'),
    uidFingerprint: asString(row['uidFingerprint'], 'profiles[].uidFingerprint'),
    authMethod: asString(row['authMethod'], 'profiles[].authMethod'),
    emailSource: asString(row['emailSource'], 'profiles[].emailSource'),
    state: asString(row['state'], 'profiles[].state') ?? 'unknown',
    isActive: asBoolean(row['isActive'], 'profiles[].isActive'),
    isLive: asBoolean(row['isLive'], 'profiles[].isLive'),
    tokenFingerprint: asString(row['tokenFingerprint'], 'profiles[].tokenFingerprint'),
    expiresAt: asString(row['expiresAt'], 'profiles[].expiresAt'),
    expired: asBoolean(row['expired'], 'profiles[].expired'),
    savedAt: asString(row['savedAt'], 'profiles[].savedAt'),
    updatedAt: asString(row['updatedAt'], 'profiles[].updatedAt'),
    switchedAt: asString(row['switchedAt'], 'profiles[].switchedAt'),
    refreshedAt: asString(row['refreshedAt'], 'profiles[].refreshedAt'),
    scopeValue: asString(row['scopeValue'], 'profiles[].scopeValue'),
    scopes: asStringArray(row['scopes'], 'profiles[].scopes'),
    folder: asString(row['folder'], 'profiles[].folder'),
    usage: readRecordedUsage(row['usage']),
  };
}

// ---- the report ------------------------------------------------------------

let statusCache: { at: number; report: AntigravityReport } | null = null;
let statusInflight: Promise<AntigravityReport> | null = null;

function buildReport(payload: HelperPayload): AntigravityReport {
  if (payload['ok'] === undefined) {
    throw new AntigravityError(
      'the Antigravity helper answered without an ok field',
      'antigravity-account.ps1 status-all -Json must emit the whole report object',
    );
  }
  const live = asRecord(payload['live'], 'live');
  const app = asRecord(payload['app'], 'app');
  const counts = asRecord(payload['counts'], 'counts');
  const profilesRaw = payload['profiles'];
  if (!Array.isArray(profilesRaw)) {
    throw new AntigravityError(
      `the Antigravity helper reported profiles as ${JSON.stringify(profilesRaw)}`,
      'status-all -Json must always emit an array of profile rows, even an empty one',
    );
  }

  return {
    checkedAt: asString(payload['checkedAt'], 'checkedAt') ?? new Date().toISOString(),
    active: asString(payload['active'], 'active'),
    app: {
      running: asBoolean(app['running'], 'app.running'),
      processes: asNumber(app['processes'], 'app.processes'),
      ideProcesses: asNumber(app['ideProcesses'], 'app.ideProcesses'),
      installed: asBoolean(app['installed'], 'app.installed'),
      version: asString(app['version'], 'app.version'),
      installPath: asString(app['installPath'], 'app.installPath'),
    },
    live: {
      signedIn: asBoolean(live['signedIn'], 'live.signedIn'),
      email: asString(live['email'], 'live.email'),
      sub: asString(live['sub'], 'live.sub'),
      uidFingerprint: asString(live['uidFingerprint'], 'live.uidFingerprint'),
      authMethod: asString(live['authMethod'], 'live.authMethod'),
      emailSource: live['email'] ? 'credential' : null,
      anonymous: asBoolean(live['anonymous'], 'live.anonymous'),
      tokenFingerprint: asString(live['tokenFingerprint'], 'live.tokenFingerprint'),
      expiresAt: asString(live['expiresAt'], 'live.expiresAt'),
      expired: asBoolean(live['expired'], 'live.expired'),
      scopeValue: asString(live['scopeValue'], 'live.scopeValue'),
      scopes: asStringArray(live['scopes'], 'live.scopes'),
      ideUsername: asString(live['ideUsername'], 'live.ideUsername'),
      detail: asString(live['detail'], 'live.detail') ?? 'the helper reported no detail',
    },
    profiles: profilesRaw.map(readProfileRow),
    counts: {
      profiles: asNumber(counts['profiles'], 'counts.profiles') ?? profilesRaw.length,
      signedIn: asBoolean(counts['signedIn'], 'counts.signedIn'),
      appRunning: asBoolean(counts['appRunning'], 'counts.appRunning'),
      expired: asNumber(counts['expired'], 'counts.expired') ?? 0,
      anonymous: asNumber(counts['anonymous'], 'counts.anonymous') ?? 0,
    },
    helper: asString(payload['helper'], 'helper') ?? '',
    accountRoot: asString(payload['accountRoot'], 'accountRoot'),
    credentialTarget: asString(payload['credentialTarget'], 'credentialTarget'),
    credentialScopeFile: asString(payload['credentialScopeFile'], 'credentialScopeFile'),
    appStorageFile: asString(payload['appStorageFile'], 'appStorageFile'),
    rebankedProfile: asString(payload['rebankedProfile'], 'rebankedProfile'),
    rebankError: asString(payload['rebankError'], 'rebankError'),
  };
}

/** one refresh shared by the health probe and the panel poll: whoever asks
 *  first pays for the pwsh process, the rest await the same promise. a failure
 *  is never cached. */
export async function readAntigravity(fresh = false): Promise<AntigravityReport> {
  if (!fresh && statusCache) {
    if (Date.now() - statusCache.at >= STATUS_TTL_MS && !statusInflight) {
      statusInflight = runHelper(['status-all', '-Json'], STATUS_TIMEOUT_MS, 'antigravity-account.ps1 status-all')
        .then((payload) => {
          const report = buildReport(payload);
          statusCache = { at: Date.now(), report };
          return report;
        })
        .catch((err) => {
          console.warn('[antigravity] background refresh failed:', err);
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
    inflight = runHelper(['status-all', '-Json'], STATUS_TIMEOUT_MS, 'antigravity-account.ps1 status-all')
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

// ---- actions ---------------------------------------------------------------

export interface AntigravityActionResult {
  readonly ok: boolean;
  readonly action: string | null;
  readonly profile: string | null;
  readonly message: string;
  readonly email: string | null;
  readonly sub: string | null;
  readonly tokenFingerprint: string | null;
  readonly expiresAt: string | null;
  readonly renewed: boolean;
  readonly refreshError: string | null;
  readonly appWasRunning: boolean;
  readonly appRunning: boolean;
  readonly launchError: string | null;
  readonly liveUpdated: boolean;
  /** true when the quota of the account that was switched away from was read
   *  and written into its profile before the ide was closed. */
  readonly usageRecorded: boolean;
  /** what that reading said: 'spent' (the limit was drawn from), 'untouched'
   *  (the window is open but nothing was spent from it) or 'not-started' (the
   *  ide reports no window at all). */
  readonly usageState: string | null;
  /** the account that reading belongs to. */
  readonly usageRecordedFor: string | null;
  /** when that account's limit refills. */
  readonly usageResetTime: string | null;
  /** what was left of it when it was left. */
  readonly usagePercentLeft: number | null;
  /** why no reading was taken, when none was. */
  readonly usageError: string | null;
}

function actionResult(payload: HelperPayload, fallback: string): AntigravityActionResult {
  return {
    ok: asBoolean(payload['ok'], 'ok'),
    action: asString(payload['action'], 'action'),
    profile: asString(payload['profile'], 'profile'),
    message: asString(payload['message'], 'message') ?? fallback,
    email: asString(payload['email'], 'email'),
    sub: asString(payload['sub'], 'sub'),
    tokenFingerprint: asString(payload['tokenFingerprint'], 'tokenFingerprint'),
    expiresAt: asString(payload['expiresAt'], 'expiresAt'),
    renewed: asBoolean(payload['renewed'], 'renewed'),
    refreshError: asString(payload['refreshError'], 'refreshError'),
    appWasRunning: asBoolean(payload['appWasRunning'], 'appWasRunning'),
    appRunning: asBoolean(payload['appRunning'], 'appRunning'),
    launchError: asString(payload['launchError'], 'launchError'),
    liveUpdated: asBoolean(payload['liveUpdated'], 'liveUpdated'),
    usageRecorded: asBoolean(payload['usageRecorded'], 'usageRecorded'),
    usageState: asString(payload['usageState'], 'usageState'),
    usageRecordedFor: asString(payload['usageRecordedFor'], 'usageRecordedFor'),
    usageResetTime: asString(payload['usageResetTime'], 'usageResetTime'),
    usagePercentLeft: asNumber(payload['usagePercentLeft'], 'usagePercentLeft'),
    usageError: asString(payload['usageError'], 'usageError'),
  };
}

/** the one-line verdict the strip shows. "no credential in the credential
 *  manager" and "the live sign-in names no account" are NORMAL states: the
 *  helper answered, the panel carries the verdict. */
export function antigravityDetail(report: AntigravityReport): string {
  const parts: string[] = [];
  if (report.live.signedIn) {
    if (report.live.email) parts.push(`live: ${report.live.email}`);
    else parts.push('live: a sign-in that names no account -- it has no address to key a profile by');
  } else {
    parts.push('no live sign-in');
  }

  parts.push(
    report.counts.expired > 0
      ? `${report.counts.profiles} profile(s), ${report.counts.expired} with a spent access token`
      : `${report.counts.profiles} profile(s)`,
  );
  if (report.rebankedProfile) parts.push(`re-banked ${report.rebankedProfile}'s newest credential`);
  parts.push(
    report.app.running
      ? `app running (${report.app.ideProcesses ?? '?'} process(es))`
      : 'app not running',
  );

  return `antigravity: ${parts.join(' · ')}. ${
    report.live.signedIn
      ? `switching closes Antigravity, renews the target token, swaps it into the credential manager and reopens the IDE -- the language server reads that credential once per launch, so the restart is the switch.`
      : `press "open Antigravity", sign in, then "bank this sign-in".`
  }`;
}

// ---- actions ---------------------------------------------------------------

let actionInFlight: Promise<HelperPayload> | null = null;

/** the pool is keyed by email only, and the credential names its own account,
 *  so a label that is not an address never reaches the helper. */
function normalizedEmail(email: string | undefined, what: string): string {
  const value = (email ?? '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
    throw new AntigravityError(
      `"${value}" is not an account email`,
      `the account pool is keyed by email; pass the exact email of a stored profile (${what})`,
    );
  }
  return value;
}

/** switches close and reopen Antigravity and every action touches the live
 *  credential, so they run ONE at a time: two switches racing on one
 *  credential is how the outgoing account's newest token gets lost. */
async function runAction(args: readonly string[], what: string): Promise<HelperPayload> {
  if (actionInFlight) {
    throw new AntigravityError(
      'another Antigravity account action is still running',
      'the helper holds the IDE while it switches; wait for it and press again',
    );
  }
  const promise = runHelper([...args, '-Json'], ACTION_TIMEOUT_MS, what);
  actionInFlight = promise;
  try {
    return await promise;
  } finally {
    actionInFlight = null;
    // every action changes what the next status read would say -- the active
    // account, the token, and (for a switch) the quota recorded for the account
    // that was just left. so the cached report is dropped, or the panel would
    // keep drawing the state from before the press.
    statusCache = null;
  }
}

export async function switchAccount(email: string | undefined): Promise<AntigravityActionResult> {
  const profile = normalizedEmail(email, 'switching Antigravity accounts');
  const payload = await runAction(['use', profile], `antigravity-account.ps1 use ${profile}`);
  return actionResult(payload, `switched to ${profile}`);
}

export async function refreshAccount(email: string | undefined): Promise<AntigravityActionResult> {
  const profile = normalizedEmail(email, 'renewing an Antigravity token');
  const payload = await runAction(['refresh', profile], `antigravity-account.ps1 refresh ${profile}`);
  return actionResult(payload, `renewed ${profile}`);
}

/** adopt the sign-in Antigravity is holding right now as a profile. the
 *  credential carries its own account address, so the helper never has to
 *  guess one -- and a sign-in that names no account is refused with its own
 *  instruction instead of being saved under a guess. */
export async function harvestAccount(email?: string): Promise<AntigravityActionResult> {
  const profile = email && email.trim() ? normalizedEmail(email, 'banking an Antigravity account') : null;
  const args = profile ? ['harvest', profile] : ['harvest'];
  const payload = await runAction(args, `antigravity-account.ps1 ${args.join(' ')}`);
  return actionResult(payload, profile ? `banked ${profile}` : 'banked the live sign-in under its own email');
}

/** start Antigravity so a human can sign in inside it. the api never sees a
 *  credential and never waits: the panel re-reads status on its next poll. */
export async function openApp(): Promise<AntigravityActionResult> {
  const payload = await runAction(['open'], 'antigravity-account.ps1 open');
  return actionResult(payload, 'started Antigravity');
}

// ---- the quota ------------------------------------------------------------

/** the quota card Antigravity draws for itself. it is NOT a rest call: the
 *  IDE asks its own language server over the local gRPC-web endpoint, and
 *  the helper does that. so the quota can only be read while Antigravity is
 *  running -- with the IDE closed the helper refuses, and the api turns that
 *  refusal into the { error, fix } the panel shows. */
export interface AntigravityUsageAccount {
  readonly email: string | null;
  readonly name: string | null;
  readonly plan: string | null;
  readonly tier: string | null;
  readonly promptCredits: number | null;
  readonly flowCredits: number | null;
}

/** one shared limit: the weekly window a whole group of models draws from. */
export interface AntigravityUsageBucket {
  readonly bucketId: string;
  readonly displayName: string;
  readonly description: string;
  readonly window: string;
  readonly remainingFraction: number | null;
  readonly percentLeft: number | null;
  readonly resetTime: string | null;
}

/** a lane: the group of models that share one limit. */
export interface AntigravityUsageLane {
  readonly id: string;
  readonly displayName: string;
  readonly description: string;
  readonly buckets: readonly AntigravityUsageBucket[];
}

/** one model, with the lane it draws from and what is left of that lane. */
export interface AntigravityUsageModel {
  readonly id: string;
  readonly model: string;
  readonly displayName: string;
  readonly provider: string;
  /** null when the server puts this model under no shared limit -- then the
   *  row has no percentage and no reset time either, and says so. */
  readonly lane: string | null;
  readonly window: string | null;
  readonly remainingFraction: number | null;
  readonly percentLeft: number | null;
  readonly resetTime: string | null;
  /** the server's own sentence about the limit ("you have hit your weekly
   *  limit, it refreshes in 3 days, 21 hours..."). */
  readonly note: string | null;
  /** true for the models the IDE offers in its own picker. */
  readonly inPicker: boolean;
}

export interface AntigravityUsage {
  readonly checkedAt: string;
  readonly account: AntigravityUsageAccount;
  /** what the reading says: 'spent' (the limit was drawn from), 'untouched'
   *  (the window is open, but nothing has been spent from it yet) or
   *  'not-started' (the ide reports no window at all).
   *
   *  before the account's first request the ide answers 100% and a refill
   *  date that moves with every read, so the card says THAT instead of
   *  showing a number to trust. */
  readonly state: string;
  readonly note: string | null;
  /** true when the reading was written into the account's own profile. */
  readonly recorded: boolean;
  readonly recordedFor: string | null;
  readonly recordError: string | null;
  readonly lanes: readonly AntigravityUsageLane[];
  readonly models: readonly AntigravityUsageModel[];
  readonly counts: {
    readonly lanes: number;
    readonly models: number;
    readonly metered: number;
    readonly unmetered: number;
    readonly picker: number;
  };
  readonly source: string;
}

function readUsageBucket(raw: unknown): AntigravityUsageBucket {
  const row = asRecord(raw, 'lanes[].buckets[] entry');
  return {
    bucketId: asString(row['bucketId'], 'lanes[].buckets[].bucketId') ?? '',
    displayName: asString(row['displayName'], 'lanes[].buckets[].displayName') ?? '',
    description: asString(row['description'], 'lanes[].buckets[].description') ?? '',
    window: asString(row['window'], 'lanes[].buckets[].window') ?? '',
    remainingFraction: asNumber(row['remainingFraction'], 'lanes[].buckets[].remainingFraction'),
    percentLeft: asNumber(row['percentLeft'], 'lanes[].buckets[].percentLeft'),
    resetTime: asString(row['resetTime'], 'lanes[].buckets[].resetTime'),
  };
}

function readUsageLane(raw: unknown): AntigravityUsageLane {
  const row = asRecord(raw, 'lanes[] entry');
  const id = asString(row['id'], 'lanes[].id');
  if (!id) {
    throw new AntigravityError(
      `a lane came back without an id: ${JSON.stringify(raw)}`,
      'antigravity-account.ps1 usage must name every lane it reports',
    );
  }
  const buckets = row['buckets'];
  if (!Array.isArray(buckets)) {
    throw new AntigravityError(
      `the Antigravity helper reported lanes[].buckets as ${JSON.stringify(buckets)}`,
      'antigravity-account.ps1 usage must always emit an array of buckets, even an empty one',
    );
  }
  return {
    id,
    displayName: asString(row['displayName'], 'lanes[].displayName') ?? id,
    description: asString(row['description'], 'lanes[].description') ?? '',
    buckets: buckets.map(readUsageBucket),
  };
}

function readUsageModel(raw: unknown): AntigravityUsageModel {
  const row = asRecord(raw, 'models[] entry');
  const id = asString(row['id'], 'models[].id');
  if (!id) {
    throw new AntigravityError(
      `a model row came back without an id: ${JSON.stringify(raw)}`,
      'antigravity-account.ps1 usage must name every model it reports',
    );
  }
  return {
    id,
    model: asString(row['model'], 'models[].model') ?? '',
    displayName: asString(row['displayName'], 'models[].displayName') ?? id,
    provider: asString(row['provider'], 'models[].provider') ?? '',
    lane: asString(row['lane'], 'models[].lane'),
    window: asString(row['window'], 'models[].window'),
    remainingFraction: asNumber(row['remainingFraction'], 'models[].remainingFraction'),
    percentLeft: asNumber(row['percentLeft'], 'models[].percentLeft'),
    resetTime: asString(row['resetTime'], 'models[].resetTime'),
    note: asString(row['note'], 'models[].note'),
    inPicker: asBoolean(row['inPicker'], 'models[].inPicker'),
  };
}

function buildUsage(payload: HelperPayload): AntigravityUsage {
  if (payload['ok'] === undefined) {
    throw new AntigravityError(
      'the Antigravity helper answered without an ok field',
      'antigravity-account.ps1 usage -Json must emit the whole usage object',
    );
  }
  const account = asRecord(payload['account'], 'account');
  const counts = asRecord(payload['counts'], 'counts');
  const lanesRaw = payload['lanes'];
  const modelsRaw = payload['models'];
  if (!Array.isArray(lanesRaw)) {
    throw new AntigravityError(
      `the Antigravity helper reported lanes as ${JSON.stringify(lanesRaw)}`,
      'antigravity-account.ps1 usage must always emit an array of lanes, even an empty one',
    );
  }
  if (!Array.isArray(modelsRaw)) {
    throw new AntigravityError(
      `the Antigravity helper reported models as ${JSON.stringify(modelsRaw)}`,
      'antigravity-account.ps1 usage must always emit an array of model rows, even an empty one',
    );
  }

  return {
    checkedAt: asString(payload['checkedAt'], 'checkedAt') ?? new Date().toISOString(),
    state: asString(payload['state'], 'state') ?? 'spent',
    note: asString(payload['note'], 'note'),
    recorded: asBoolean(payload['recorded'], 'recorded'),
    recordedFor: asString(payload['recordedFor'], 'recordedFor'),
    recordError: asString(payload['recordError'], 'recordError'),
    account: {
      email: asString(account['email'], 'account.email'),
      name: asString(account['name'], 'account.name'),
      plan: asString(account['plan'], 'account.plan'),
      tier: asString(account['tier'], 'account.tier'),
      promptCredits: asNumber(account['promptCredits'], 'account.promptCredits'),
      flowCredits: asNumber(account['flowCredits'], 'account.flowCredits'),
    },
    lanes: lanesRaw.map(readUsageLane),
    models: modelsRaw.map(readUsageModel),
    counts: {
      lanes: asNumber(counts['lanes'], 'counts.lanes') ?? lanesRaw.length,
      models: asNumber(counts['models'], 'counts.models') ?? modelsRaw.length,
      metered: asNumber(counts['metered'], 'counts.metered') ?? 0,
      unmetered: asNumber(counts['unmetered'], 'counts.unmetered') ?? 0,
      picker: asNumber(counts['picker'], 'counts.picker') ?? 0,
    },
    source: asString(payload['source'], 'source') ?? '',
  };
}

/** the usage read costs three rpcs into the running IDE, so it is cached for a
 *  moment -- but a press of the button asks for it fresh. */
const USAGE_TIMEOUT_MS = 60_000;
const USAGE_TTL_MS = 15_000;

let usageCache: { at: number; usage: AntigravityUsage } | null = null;
let usageInflight: Promise<AntigravityUsage> | null = null;

export async function readAntigravityUsage(fresh = false): Promise<AntigravityUsage> {
  if (!fresh && usageCache && Date.now() - usageCache.at < USAGE_TTL_MS) return usageCache.usage;
  let inflight = usageInflight;
  if (!inflight) {
    inflight = runHelper(['usage', '-Json'], USAGE_TIMEOUT_MS, 'antigravity-account.ps1 usage')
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

/**
 * the quota keeper: the reading is taken by itself, so nobody has to press
 * "show usage" for the pool to know what is left of the live account.
 *
 * the read costs three rpcs into the RUNNING ide, so it is not taken on
 * every poll -- every KEEPER_MS the api asks the helper for the quota, and
 * the helper writes the reading into the live account's own profile (that is
 * what the `usage` verb does now). a closed ide or a signed-out one is not a
 * fault here: the helper says why in its own words and the next tick tries
 * again.
 *
 * the cadence is a constant and not a setting: the quota only moves when the
 * account is used, and the weekly window it belongs to lasts days. two
 * minutes is short enough that a request shows up while the operator is
 * still looking at the panel, and the read is three rpcs into the ide's own
 * language server.
 */
const KEEPER_MS = 2 * 60_000;

let keeper: NodeJS.Timeout | null = null;

export function startAntigravityQuotaKeeper(): void {
  if (keeper) return;
  // one pass right away: a restart is a good moment to refresh the reading.
  void keepAntigravityQuotaFresh();
  keeper = setInterval(() => {
    void keepAntigravityQuotaFresh();
  }, KEEPER_MS);
  // the timer must not be a reason to keep the process alive on its own.
  keeper.unref?.();
}

async function keepAntigravityQuotaFresh(): Promise<void> {
  try {
    const report = await readAntigravity();
    if (!report.app.running) return;
    if (!report.live.signedIn || report.live.anonymous) return;
    const usage = await readAntigravityUsage(true);
    if (usage.recordError) {
      console.warn(`[antigravity] the quota was read but not recorded: ${usage.recordError}`);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // a closed or signed-out ide is a normal state here, not a fault: the
    // helper's refusal says why, and the next tick tries again.
    console.warn(`[antigravity] the quota keeper could not read the quota: ${message}`);
  }
}
