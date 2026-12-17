import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';

/**
 * ADCode multi-account, through the ADCode helper.
 *
 * ADCode keeps ONE Firebase identity per data dir, in
 * %APPDATA%\@adcode\desktop\ads\ads\identity.json, and reads it once per
 * launch: swapping the file under a running app changes nothing. So a switch
 * closes ADCode, installs the profile's account files and reopens it -- all of
 * that, plus the file set that travels with an account and the anonymous
 * (no email) refusal, belongs to adcode.bluethenics.com\adcode-account.ps1
 * (the private repo).
 *
 * The api does exactly two things, same as the minimax transport:
 *  - run `status-all -Json` and render what the helper says;
 *  - run `use` / `refresh` / `harvest` / `open` when a button is pressed.
 *
 * The app is signed in by hand (there is no device-code flow in ADCode's
 * bundle), so `open` plus `harvest` is the "add account" path: open the IDE,
 * sign in with Google/GitHub/email, then bank that sign-in.
 */

export const ADCODE_HELPER_ENV = 'SECTION_ADCODE_HELPER';

const SHELL = 'pwsh';
/** status-all may refresh + look up an unnamed live sign-in; the helper caches
 *  that answer, but the first call after a sign-in pays for it. */
const STATUS_TIMEOUT_MS = 40_000;
/** a switch closes ADCode (up to 30s of save prompts), refreshes, swaps,
 *  reopens and waits up to 15s for the window. */
const ACTION_TIMEOUT_MS = 180_000;
const STATUS_TTL_MS = 20_000;

export class AdcodeError extends Error {
  constructor(
    message: string,
    readonly hint: string,
  ) {
    super(message);
  }
}

export interface AdcodeApp {
  readonly running: boolean;
  readonly windows: number | null;
  readonly processes: number | null;
}

export interface AdcodeLive {
  readonly signedIn: boolean;
  readonly uid: string | null;
  readonly uidFingerprint: string | null;
  readonly email: string | null;
  readonly displayName: string | null;
  readonly providers: readonly string[];
  /** 'profile' when a stored row owns this identity, 'firebase' when only the
   *  lookup could name it, null when neither could. */
  readonly emailSource: string | null;
  readonly profile: string | null;
  /** a Firebase account with no Google/GitHub/email linked yet: it has no
   *  address to key a profile by, so the helper refuses to bank it. */
  readonly anonymous: boolean;
  readonly tokenFingerprint: string | null;
  readonly identityFile: string | null;
  readonly identityError: string | null;
  readonly detail: string;
}

export interface AdcodeProfile {
  readonly email: string;
  readonly uid: string | null;
  readonly uidFingerprint: string | null;
  readonly displayName: string | null;
  readonly providers: readonly string[];
  readonly emailSource: string | null;
  readonly state: string;
  readonly isActive: boolean;
  readonly isLive: boolean;
  readonly grantDead: boolean;
  readonly grantDeadReason: string | null;
  readonly tokenFingerprint: string | null;
  readonly savedAt: string | null;
  readonly updatedAt: string | null;
  /** when this profile last became the active one (switch/harvest). the monitor
   *  tints a row red when this lands on today's date. */
  readonly switchedAt: string | null;
  readonly chainCheckedAt: string | null;
  readonly identityError: string | null;
  readonly folder: string | null;
}

export interface AdcodeReport {
  readonly checkedAt: string;
  readonly app: AdcodeApp;
  readonly active: string | null;
  readonly live: AdcodeLive;
  readonly profiles: readonly AdcodeProfile[];
  readonly counts: {
    readonly profiles: number;
    readonly signedIn: boolean;
    readonly appRunning: boolean;
    readonly grantDead: number;
  };
  readonly helper: string;
  readonly accountRoot: string | null;
  readonly userData: string | null;
  readonly identityFile: string | null;
  readonly accountFiles: readonly string[];
  /** the profile whose stored token was behind the app's own rotation and has
   *  just been re-banked by this read. null when nothing moved. */
  readonly rebankedProfile: string | null;
  readonly rebankError: string | null;
}

/** the helper's -Json payload, exactly as adcode-account.ps1 writes it. */
interface HelperPayload {
  readonly [key: string]: unknown;
}

function resolveHelper(): string {
  const helper = process.env[ADCODE_HELPER_ENV]?.trim() || null;
  if (!helper) {
    throw new AdcodeError(
      `${ADCODE_HELPER_ENV} is not set in apps/api/.env, so there is no ADCode helper to run`,
      `set it to adcode.bluethenics.com\\adcode-account.ps1 (the private repo, expanded not %APPDATA%-style relative), then restart the api`,
    );
  }
  if (!existsSync(helper)) {
    throw new AdcodeError(
      `the ADCode helper at ${helper} does not exist`,
      `fix ${ADCODE_HELPER_ENV} in apps/api/.env; the api will not inline the switch logic`,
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
            new AdcodeError(
              `${SHELL} is not on PATH for the api, so ${what} cannot run`,
              `install PowerShell 7 (scoop install pwsh7) or set PATH for the api process`,
            ),
          );
          return;
        }
        if (failure?.killed) {
          reject(
            new AdcodeError(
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
            new AdcodeError(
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
            new AdcodeError(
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
  throw new AdcodeError(
    `the helper reported ${field} as ${JSON.stringify(value)}`,
    `adcode-account.ps1 changed its payload shape; apps/api/src/adcode.ts reads it as a string`,
  );
}

function asNumber(value: unknown, field: string): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throw new AdcodeError(
      `the helper reported ${field} as ${JSON.stringify(value)}, which is not a number`,
      `adcode-account.ps1 changed its payload shape; apps/api/src/adcode.ts reads it as a number`,
    );
  }
  return n;
}

function asBoolean(value: unknown, field: string): boolean {
  if (typeof value === 'boolean') return value;
  if (value === null || value === undefined) return false;
  throw new AdcodeError(
    `the helper reported ${field} as ${JSON.stringify(value)}, which is not true or false`,
    `adcode-account.ps1 changed its payload shape; fix the field or apps/api/src/adcode.ts`,
  );
}

function asRecord(value: unknown, field: string): HelperPayload {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as HelperPayload;
  throw new AdcodeError(
    `the helper reported ${field} as ${JSON.stringify(value)}`,
    `adcode-account.ps1 changed its payload shape; this api expects an object there`,
  );
}

function asStringArray(value: unknown, field: string): readonly string[] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new AdcodeError(
      `the helper reported ${field} as ${JSON.stringify(value)}`,
      `adcode-account.ps1 changed its payload shape; this api expects an array of strings`,
    );
  }
  return value.map((item) => asString(item, field) ?? '');
}

function readProfileRow(raw: unknown): AdcodeProfile {
  const row = asRecord(raw, 'profiles[] entry');
  const email = asString(row['email'], 'profiles[].email');
  if (!email) {
    throw new AdcodeError(
      `a profile row came back without an email: ${JSON.stringify(raw)}`,
      'profiles are keyed by account email only; adcode-account.ps1 must always name one',
    );
  }
  return {
    email,
    uid: asString(row['uid'], 'profiles[].uid'),
    uidFingerprint: asString(row['uidFingerprint'], 'profiles[].uidFingerprint'),
    displayName: asString(row['displayName'], 'profiles[].displayName'),
    providers: asStringArray(row['providers'], 'profiles[].providers'),
    emailSource: asString(row['emailSource'], 'profiles[].emailSource'),
    state: asString(row['state'], 'profiles[].state') ?? 'unknown',
    isActive: asBoolean(row['isActive'], 'profiles[].isActive'),
    isLive: asBoolean(row['isLive'], 'profiles[].isLive'),
    grantDead: asBoolean(row['grantDead'], 'profiles[].grantDead'),
    grantDeadReason: asString(row['grantDeadReason'], 'profiles[].grantDeadReason'),
    tokenFingerprint: asString(row['tokenFingerprint'], 'profiles[].tokenFingerprint'),
    savedAt: asString(row['savedAt'], 'profiles[].savedAt'),
    updatedAt: asString(row['updatedAt'], 'profiles[].updatedAt'),
    switchedAt: asString(row['switchedAt'], 'profiles[].switchedAt'),
    chainCheckedAt: asString(row['chainCheckedAt'], 'profiles[].chainCheckedAt'),
    identityError: asString(row['identityError'], 'profiles[].identityError'),
    folder: asString(row['folder'], 'profiles[].folder'),
  };
}

// ---- the report ------------------------------------------------------------

let statusCache: { at: number; report: AdcodeReport } | null = null;
let statusInflight: Promise<AdcodeReport> | null = null;

function buildReport(payload: HelperPayload): AdcodeReport {
  if (payload['ok'] === undefined) {
    throw new AdcodeError(
      'the ADCode helper answered without an ok field',
      'adcode-account.ps1 status-all -Json must emit the whole report object',
    );
  }
  const live = asRecord(payload['live'], 'live');
  const app = asRecord(payload['app'], 'app');
  const counts = asRecord(payload['counts'], 'counts');
  const profilesRaw = payload['profiles'];
  if (!Array.isArray(profilesRaw)) {
    throw new AdcodeError(
      `the ADCode helper reported profiles as ${JSON.stringify(profilesRaw)}`,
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
      providers: asStringArray(live['providers'], 'live.providers'),
      emailSource: asString(live['emailSource'], 'live.emailSource'),
      profile: asString(live['profile'], 'live.profile'),
      anonymous: asBoolean(live['anonymous'], 'live.anonymous'),
      tokenFingerprint: asString(live['tokenFingerprint'], 'live.tokenFingerprint'),
      identityFile: asString(live['identityFile'], 'live.identityFile'),
      identityError: asString(live['identityError'], 'live.identityError'),
      detail: asString(live['detail'], 'live.detail') ?? 'the helper reported no detail',
    },
    profiles: profilesRaw.map(readProfileRow),
    counts: {
      profiles: asNumber(counts['profiles'], 'counts.profiles') ?? profilesRaw.length,
      signedIn: asBoolean(counts['signedIn'], 'counts.signedIn'),
      appRunning: asBoolean(counts['appRunning'], 'counts.appRunning'),
      grantDead: asNumber(counts['grantDead'], 'counts.grantDead') ?? 0,
    },
    helper: asString(payload['helper'], 'helper') ?? '',
    accountRoot: asString(payload['accountRoot'], 'accountRoot'),
    userData: asString(payload['userData'], 'userData'),
    identityFile: asString(payload['identityFile'], 'identityFile'),
    accountFiles: asStringArray(payload['accountFiles'], 'accountFiles'),
    rebankedProfile: asString(payload['rebankedProfile'], 'rebankedProfile'),
    rebankError: asString(payload['rebankError'], 'rebankError'),
  };
}

/** one refresh shared by the health probe and the panel poll: whoever asks
 *  first pays for the pwsh process, the rest await the same promise. a failure
 *  is never cached. */
export async function readAdcode(fresh = false): Promise<AdcodeReport> {
  if (!fresh && statusCache) {
    if (Date.now() - statusCache.at >= STATUS_TTL_MS && !statusInflight) {
      statusInflight = runHelper(['status-all', '-Json'], STATUS_TIMEOUT_MS, 'adcode-account.ps1 status-all')
        .then((payload) => {
          const report = buildReport(payload);
          statusCache = { at: Date.now(), report };
          return report;
        })
        .catch((err) => {
          console.warn('[adcode] background refresh failed:', err);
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
    inflight = runHelper(['status-all', '-Json'], STATUS_TIMEOUT_MS, 'adcode-account.ps1 status-all')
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

/** the one-line verdict the strip shows. "nobody signed in" and "the live
 *  sign-in is anonymous" are NORMAL states: the helper answered, the panel
 *  carries the verdict. a dead grant is different and says so, because that
 *  profile cannot be switched to until it signs in again. */
export function adcodeDetail(report: AdcodeReport): string {
  const parts: string[] = [];
  if (report.live.signedIn) {
    if (report.live.email) parts.push(`live: ${report.live.email}`);
    else if (report.live.profile) parts.push(`live: ${report.live.profile}`);
    else parts.push('live: an anonymous sign-in (no email linked) -- link Google/GitHub/email inside ADCode');
  } else {
    parts.push('no live sign-in');
  }

  parts.push(
    report.counts.grantDead > 0
      ? `${report.counts.profiles} profile(s), ${report.counts.grantDead} needing a new sign-in`
      : `${report.counts.profiles} profile(s)`,
  );
  if (report.rebankedProfile) parts.push(`re-banked ${report.rebankedProfile}'s newest token`);
  parts.push(
    report.app.running
      ? `app running (${report.app.windows ?? '?'} window(s))`
      : 'app not running',
  );

  return `adcode: ${parts.join(' · ')}. ${
    report.live.signedIn
      ? `switching closes ADCode, swaps its account files and reopens it -- the app reads identity.json once per launch, so the restart is the switch.`
      : `press "open ADCode", sign in, then "bank this sign-in".`
  }`;
}

// ---- actions ---------------------------------------------------------------

let actionInFlight: Promise<HelperPayload> | null = null;

function normalizedEmail(email: string | undefined, what: string): string {
  const value = (email ?? '').trim().toLowerCase();
  if (!value) {
    throw new AdcodeError(
      `${what} needs an account email`,
      'profiles are keyed by account email only -- press a stored profile row, which sends its email',
    );
  }
  // same shape the helper asserts in Normalize-ProfileName; a mismatch here would
  // let a label through and the helper would be the one to reject it, mid-action.
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
    throw new AdcodeError(
      `"${email}" is not an account email`,
      'the account pool is keyed by email; pass the exact email of a stored profile',
    );
  }
  return value;
}

/** switches close and reopen ADCode and every action touches the live identity,
 *  so they run ONE at a time: two switches racing on one data dir is how a
 *  refresh token gets burned. */
async function runAction(args: readonly string[], what: string): Promise<HelperPayload> {
  if (actionInFlight) {
    throw new AdcodeError(
      'another ADCode account action is still running',
      'the helper holds the app while it switches; wait for it and press again',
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

export interface AdcodeActionResult {
  readonly ok: boolean;
  readonly action: string | null;
  readonly profile: string | null;
  readonly message: string;
  readonly uid: string | null;
  readonly tokenFingerprint: string | null;
  readonly emailSource?: string | null;
  readonly firebaseError?: string | null;
  /** only `use` observes the app, so only it answers these. undefined means
   *  "this verb did not report it" -- the panel omits the chip rather than
   *  printing a false verdict. */
  readonly appRunning?: boolean;
  readonly appLaunched?: boolean;
  readonly launchError?: string | null;
  readonly liveUpdated?: boolean;
}

function actionResult(payload: HelperPayload, fallback: string): AdcodeActionResult {
  return {
    ok: asBoolean(payload['ok'], 'ok'),
    action: asString(payload['action'], 'action'),
    profile: asString(payload['profile'], 'profile'),
    message: asString(payload['message'], 'message') ?? fallback,
    uid: asString(payload['uid'], 'uid'),
    tokenFingerprint: asString(payload['tokenFingerprint'], 'tokenFingerprint'),
    ...(payload['emailSource'] === undefined
      ? {}
      : { emailSource: asString(payload['emailSource'], 'emailSource') }),
    ...(payload['firebaseError'] === undefined
      ? {}
      : { firebaseError: asString(payload['firebaseError'], 'firebaseError') }),
    ...(payload['appRunning'] === undefined
      ? {}
      : { appRunning: asBoolean(payload['appRunning'], 'appRunning') }),
    ...(payload['appLaunched'] === undefined
      ? {}
      : { appLaunched: asBoolean(payload['appLaunched'], 'appLaunched') }),
    ...(payload['launchError'] === undefined
      ? {}
      : { launchError: asString(payload['launchError'], 'launchError') }),
    ...(payload['liveUpdated'] === undefined
      ? {}
      : { liveUpdated: asBoolean(payload['liveUpdated'], 'liveUpdated') }),
  };
}

export async function switchAccount(email: string | undefined): Promise<AdcodeActionResult> {
  const profile = normalizedEmail(email, 'switching ADCode accounts');
  const payload = await runAction(['use', profile], `adcode-account.ps1 use ${profile}`);
  return actionResult(payload, `switched to ${profile}`);
}

export async function refreshAccount(email: string | undefined): Promise<AdcodeActionResult> {
  const profile = normalizedEmail(email, 'renewing an ADCode token');
  const payload = await runAction(['refresh', profile], `adcode-account.ps1 refresh ${profile}`);
  return actionResult(payload, `renewed ${profile}`);
}

/** adopt the sign-in ADCode is holding right now as a profile. the helper takes
 *  the address from Firebase, never from the panel: ADCode stores no email, and
 *  an anonymous account has none to give, so an unnamed live sign-in is refused
 *  with the link-first instruction instead of being saved under a guess. */
export async function harvestAccount(email?: string): Promise<AdcodeActionResult> {
  const profile = email && email.trim() ? normalizedEmail(email, 'banking an ADCode account') : null;
  const args = profile ? ['harvest', profile] : ['harvest'];
  const payload = await runAction(args, `adcode-account.ps1 ${args.join(' ')}`);
  return actionResult(payload, profile ? `banked ${profile}` : 'banked the live sign-in under its own email');
}

/** start ADCode so a human can sign in inside it. the api never sees a
 *  credential and never waits: the panel re-reads status on its next poll. */
export async function openApp(): Promise<AdcodeActionResult> {
  const payload = await runAction(['open'], 'adcode-account.ps1 open');
  return actionResult(payload, 'started ADCode');
}

// ---- ai usage --------------------------------------------------------------

/** one allowance window: the five-hour session or the week. `spent` is
 *  `used + held`, exactly what ADCode's own usage dialog shows, and `percent`
 *  is that over `limit`. */
export interface AdcodeUsageWindow {
  readonly limit: number;
  readonly used: number;
  readonly held: number;
  readonly spent: number;
  readonly remaining: number;
  readonly percent: number;
  readonly startedAt: string | null;
  readonly resetsAt: string | null;
}

export interface AdcodeUsageReport {
  readonly profile: string;
  readonly uid: string | null;
  readonly available: boolean;
  /** the server is refusing this account right now (bars at 100%). */
  readonly blocked: boolean;
  /** no windows apply: the plan is uncapped. */
  readonly unlimited: boolean;
  readonly checkedAt: string;
  readonly plan: {
    readonly sessionHours: number | null;
    readonly sessionCredits: number | null;
    readonly weeklyCredits: number | null;
  };
  readonly session: AdcodeUsageWindow;
  readonly weekly: AdcodeUsageWindow;
}

function readUsageWindow(raw: unknown, field: string): AdcodeUsageWindow {
  const window = asRecord(raw, field);
  return {
    limit: asNumber(window['limit'], `${field}.limit`) ?? 0,
    used: asNumber(window['used'], `${field}.used`) ?? 0,
    held: asNumber(window['held'], `${field}.held`) ?? 0,
    spent: asNumber(window['spent'], `${field}.spent`) ?? 0,
    remaining: asNumber(window['remaining'], `${field}.remaining`) ?? 0,
    percent: asNumber(window['percent'], `${field}.percent`) ?? 0,
    startedAt: asString(window['startedAt'], `${field}.startedAt`),
    resetsAt: asString(window['resetsAt'], `${field}.resetsAt`),
  };
}

function buildUsageReport(payload: HelperPayload): AdcodeUsageReport {
  const profile = asString(payload['profile'], 'profile');
  if (!profile) {
    throw new AdcodeError(
      'the ADCode helper read usage without naming the profile it belongs to',
      'adcode-account.ps1 usage -Json must name the email the numbers are for',
    );
  }
  const plan = asRecord(payload['plan'], 'plan');
  return {
    profile,
    uid: asString(payload['uid'], 'uid'),
    available: asBoolean(payload['available'], 'available'),
    blocked: asBoolean(payload['blocked'], 'blocked'),
    unlimited: asBoolean(payload['unlimited'], 'unlimited'),
    checkedAt: asString(payload['checkedAt'], 'checkedAt') ?? new Date().toISOString(),
    plan: {
      sessionHours: asNumber(plan['sessionHours'], 'plan.sessionHours'),
      sessionCredits: asNumber(plan['sessionCredits'], 'plan.sessionCredits'),
      weeklyCredits: asNumber(plan['weeklyCredits'], 'plan.weeklyCredits'),
    },
    session: readUsageWindow(payload['session'], 'session'),
    weekly: readUsageWindow(payload['weekly'], 'weekly'),
  };
}

/** the AI allowance is one Firebase refresh plus one API call to read. that is
 *  not free enough for the 10s pool poll, but it is also not an action: the
 *  helper writes nothing and this project's refresh tokens do not rotate there.
 *  so it gets its own single-flight slot and a minute of cache per profile. */
const USAGE_TTL_MS = 60_000;
const usageCache = new Map<string, { at: number; report: AdcodeUsageReport }>();
let usageInflight: Promise<AdcodeUsageReport> | null = null;

export async function readAdcodeUsage(email: string | undefined, fresh = false): Promise<AdcodeUsageReport> {
  const profile = email && email.trim() ? normalizedEmail(email, 'reading ADCode AI usage') : null;
  const key = profile ?? '';
  if (!fresh) {
    const hit = usageCache.get(key);
    if (hit && Date.now() - hit.at < USAGE_TTL_MS) return hit.report;
  }
  let inflight = usageInflight;
  if (!inflight) {
    const args = profile ? ['usage', profile, '-Json'] : ['usage', '-Json'];
    inflight = runHelper(args, STATUS_TIMEOUT_MS, `adcode-account.ps1 usage${profile ? ` ${profile}` : ''}`)
      .then((payload) => {
        const report = buildUsageReport(payload);
        usageCache.set(key, { at: Date.now(), report });
        usageCache.set(report.profile.toLowerCase(), { at: Date.now(), report });
        return report;
      })
      .finally(() => {
        usageInflight = null;
      });
    usageInflight = inflight;
  }
  return inflight;
}
