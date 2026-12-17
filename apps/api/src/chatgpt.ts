import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';

/**
 * ChatGPT desktop app multi-account, through the chatgpt helper.
 *
 * The ChatGPT Windows desktop app ships as the MSIX package `OpenAI.Codex`
 * (executable `app/ChatGPT.exe`) and keeps ONE sign-in, in plaintext, at:
 *
 *   ~/.codex/auth.json
 *     { auth_mode: "chatgpt",
 *       OPENAI_API_KEY: null,
 *       tokens: { id_token, access_token, refresh_token, account_id },
 *       last_refresh }
 *
 * The account identity is not stated anywhere by the app -- it is a claim
 * inside the id_token. The helper decodes that claim and keys the pool by the
 * `email` in it, never by the user-typed `name` claim.
 *
 * THE RESTART IS THE SWITCH. The app reads auth.json at launch and keeps the
 * sign-in in memory, rewriting the file whenever it rotates the refresh token,
 * so the helper closes the app, installs the target's credential and reopens
 * it. Nothing is ever signed out in the UI -- signing out destroys the token
 * that would have been banked.
 *
 * An account's allowance is readable on its own, with that account's own
 * token and no app at all:
 *
 *   GET https://chatgpt.com/backend-api/wham/usage
 *   Authorization: Bearer <the account's access_token>
 *   chatgpt-account-id: <the account's account_id>
 *
 * which answers `plan_type` and a `rate_limit.primary_window` carrying
 * `used_percent`, `limit_window_seconds` and `reset_at`.
 *
 * All of that belongs to the helper named by SECTION_CHATGPT_HELPER
 * (openai.com\chatgpt-account.ps1 in the private repo -- NOT a mainframe
 * helper). The api does exactly two things, same as the minimax, adcode, trae,
 * antigravity and freebuff transports:
 *  - run `status-all -Json` and render what the helper says;
 *  - run `use` / `refresh` / `harvest` / `forget` when a button is pressed.
 *
 * The api never touches ~/.codex itself and never does token math.
 */

export const CHATGPT_HELPER_ENV = 'SECTION_CHATGPT_HELPER';

const SHELL = 'pwsh';
/** status-all reads one json file and the pool, so it stays cheap enough to
 *  ride the panel's poll. */
const STATUS_TIMEOUT_MS = 40_000;
/** a switch closes the app (up to 25s), installs the credential, waits up to
 *  6s for the pickup and reopens it. */
const ACTION_TIMEOUT_MS = 240_000;
const STATUS_TTL_MS = 20_000;

export class ChatgptError extends Error {
  constructor(
    message: string,
    readonly hint: string,
  ) {
    super(message);
  }
}

export interface ChatgptApp {
  readonly running: boolean;
  readonly processIds: readonly number[];
  readonly installed: boolean;
  readonly version: string | null;
  readonly installPath: string | null;
  readonly aumid: string | null;
}

export interface ChatgptLive {
  readonly signedIn: boolean;
  /** 'chatgpt' for a normal sign-in, 'api-key' when only a key is installed. */
  readonly kind: string | null;
  readonly email: string | null;
  readonly name: string | null;
  readonly accountId: string | null;
  readonly planType: string | null;
  readonly authProvider: string | null;
  readonly tokenExpiresAt: string | null;
  readonly tokenFingerprint: string | null;
  /** why the live sign-in could not name an account, when it cannot. */
  readonly identityError: string | null;
  readonly detail: string;
}

/** one rate-limit window, as the server reports it. */
export interface ChatgptWindow {
  readonly name: string;
  readonly usedPercent: number | null;
  readonly resetsAt: string | null;
  readonly resetAfterSeconds: number | null;
  readonly windowSeconds: number | null;
  readonly windowMinutes: number | null;
  readonly windowDays: number | null;
}

export interface ChatgptCredits {
  readonly hasCredits: boolean;
  readonly unlimited: boolean;
  readonly balance: number | null;
}

/** an account's allowance, as the server reports it. */
export interface ChatgptAllowance {
  readonly readAt: string;
  readonly planType: string | null;
  /** true when the server says the limit is reached right now. */
  readonly limited: boolean | null;
  readonly windows: readonly ChatgptWindow[];
  readonly windowCount: number;
  readonly credits: ChatgptCredits | null;
  /** a sentence when the payload carried no window we could read. */
  readonly raw: string | null;
}

export interface ChatgptProfile {
  readonly email: string;
  readonly name: string | null;
  readonly accountId: string | null;
  readonly userId: string | null;
  readonly planType: string | null;
  readonly authProvider: string | null;
  /** how the account's address got on the profile: 'id-token' when the token
   *  said it, 'stated' when an operator typed it. */
  readonly emailSource: string | null;
  /** where the credential was banked from. */
  readonly source: string | null;
  readonly savedAt: string | null;
  readonly updatedAt: string | null;
  readonly switchedAt: string | null;
  readonly tokenExpiresAt: string | null;
  readonly tokenFingerprint: string | null;
  readonly hasCredential: boolean;
  /** true when the server refused this account's grant; it needs a new
   *  sign-in, and the panel stops offering "switch" for it. */
  readonly grantDead: boolean;
  readonly grantDeadReason: string | null;
  /** a corrupt profile.json -- the row is banked but cannot be trusted. */
  readonly metadataError: string | null;
  /** 'live' when the app holds this account, 'stored' otherwise. */
  readonly state: string;
  readonly usage: ChatgptAllowance | null;
}

export interface ChatgptReport {
  readonly checkedAt: string;
  readonly app: ChatgptApp;
  readonly live: ChatgptLive;
  readonly profiles: readonly ChatgptProfile[];
  readonly counts: {
    readonly profiles: number;
    readonly signedIn: boolean;
    readonly appRunning: boolean;
  };
  readonly helper: string;
  readonly accountRoot: string | null;
  readonly authPath: string | null;
  /** the account the live sign-in was re-banked into on this read. */
  readonly rebankedProfile: string | null;
  readonly rebankError: string | null;
}

export interface ChatgptActionResult {
  readonly ok: boolean;
  readonly action: string;
  readonly profile: string | null;
  readonly message: string;
  readonly email: string | null;
  readonly usage: ChatgptAllowance | null;
  readonly usageError: string | null;
  /** true when the action changed the account the app is signed in as. */
  readonly liveUpdated: boolean;
  /** true when the app was running and was restarted around the switch. */
  readonly restarted: boolean;
  /** true when the running app rewrote auth.json with a newer token -- the
   *  app actually picked the account up. */
  readonly appPickedUp: boolean;
  /** whether the live auth.json holds the account that was installed. */
  readonly liveMatchesInstall: boolean | null;
  /** the account the app held before this switch, re-banked first. */
  readonly outgoingEmail: string | null;
  readonly outgoingBankError: string | null;
}

/** the helper's -Json payload, exactly as chatgpt-account.ps1 writes it. */
interface HelperPayload {
  readonly [key: string]: unknown;
}

function resolveHelper(): string {
  const helper = process.env[CHATGPT_HELPER_ENV]?.trim() || null;
  if (!helper) {
    throw new ChatgptError(
      `${CHATGPT_HELPER_ENV} is not set in apps/api/.env, so there is no ChatGPT helper to run`,
      `set it to openai.com\\chatgpt-account.ps1 (expanded, not %APPDATA%-style relative), then restart the api`,
    );
  }
  if (!existsSync(helper)) {
    throw new ChatgptError(
      `the ChatGPT helper at ${helper} does not exist`,
      `fix ${CHATGPT_HELPER_ENV} in apps/api/.env; the api will not inline the switch logic`,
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
            new ChatgptError(
              `${SHELL} is not on PATH for the api, so ${what} cannot run`,
              `install PowerShell 7 (scoop install pwsh7) or set PATH for the api process`,
            ),
          );
          return;
        }
        if (failure?.killed) {
          reject(
            new ChatgptError(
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
            new ChatgptError(
              reason || `${what} printed no json${err ? ` (${err.message})` : ''}`,
              reason
                ? `the chatgpt helper refused. run "pwsh -File ${helper} ${args.join(' ')}" by hand to see it yourself`
                : `run "pwsh -File ${helper} ${args.join(' ')}" by hand; stderr: (empty)`,
            ),
          );
          return;
        }
        try {
          resolve(JSON.parse(stdout.slice(start)) as HelperPayload);
        } catch (parseErr) {
          reject(
            new ChatgptError(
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
  throw new ChatgptError(
    `the helper reported ${field} as ${JSON.stringify(value)}`,
    `chatgpt-account.ps1 changed its payload shape; apps/api/src/chatgpt.ts reads it as a string`,
  );
}

function asNumber(value: unknown, field: string): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throw new ChatgptError(
      `the helper reported ${field} as ${JSON.stringify(value)}, which is not a number`,
      `chatgpt-account.ps1 changed its payload shape; apps/api/src/chatgpt.ts reads it as a number`,
    );
  }
  return n;
}

function asBoolean(value: unknown, field: string): boolean {
  if (typeof value === 'boolean') return value;
  if (value === null || value === undefined) return false;
  throw new ChatgptError(
    `the helper reported ${field} as ${JSON.stringify(value)}, which is not true or false`,
    `chatgpt-account.ps1 changed its payload shape; fix the field or apps/api/src/chatgpt.ts`,
  );
}

function asOptionalBoolean(value: unknown, field: string): boolean | null {
  if (value === null || value === undefined) return null;
  return asBoolean(value, field);
}

function asRecord(value: unknown, field: string): HelperPayload {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as HelperPayload;
  throw new ChatgptError(
    `the helper reported ${field} as ${JSON.stringify(value)}`,
    `chatgpt-account.ps1 changed its payload shape; this api expects an object there`,
  );
}

function asRecordArray(value: unknown, field: string): readonly HelperPayload[] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new ChatgptError(
      `the helper reported ${field} as ${JSON.stringify(value)}`,
      `chatgpt-account.ps1 changed its payload shape; this api expects an array there`,
    );
  }
  return value as readonly HelperPayload[];
}

function asNumberArray(value: unknown, field: string): readonly number[] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new ChatgptError(
      `the helper reported ${field} as ${JSON.stringify(value)}`,
      `chatgpt-account.ps1 changed its payload shape; this api expects an array of numbers there`,
    );
  }
  return (value as readonly unknown[]).map((entry, index) => {
    const n = Number(entry);
    if (!Number.isFinite(n)) {
      throw new ChatgptError(
        `the helper reported ${field}[${index}] as ${JSON.stringify(entry)}, which is not a number`,
        `chatgpt-account.ps1 changed its payload shape; apps/api/src/chatgpt.ts reads it as a number`,
      );
    }
    return n;
  });
}

function readWindow(raw: unknown): ChatgptWindow {
  const row = asRecord(raw, 'usage.windows[] entry');
  return {
    name: asString(row['name'], 'usage.windows[].name') ?? '',
    usedPercent: asNumber(row['usedPercent'], 'usage.windows[].usedPercent'),
    resetsAt: asString(row['resetsAt'], 'usage.windows[].resetsAt'),
    resetAfterSeconds: asNumber(row['resetAfterSeconds'], 'usage.windows[].resetAfterSeconds'),
    windowSeconds: asNumber(row['windowSeconds'], 'usage.windows[].windowSeconds'),
    windowMinutes: asNumber(row['windowMinutes'], 'usage.windows[].windowMinutes'),
    windowDays: asNumber(row['windowDays'], 'usage.windows[].windowDays'),
  };
}

function readCredits(raw: unknown): ChatgptCredits | null {
  if (raw === null || raw === undefined) return null;
  // the endpoint's own snake_case names are what the helper passes through.
  const row = asRecord(raw, 'usage.credits');
  const has = row['has_credits'] ?? row['hasCredits'];
  const unlimited = row['unlimited'];
  return {
    hasCredits: asBoolean(has, 'usage.credits.has_credits'),
    unlimited: asBoolean(unlimited, 'usage.credits.unlimited'),
    balance: asNumber(row['balance'], 'usage.credits.balance'),
  };
}

function readAllowance(raw: unknown): ChatgptAllowance | null {
  if (raw === null || raw === undefined) return null;
  const row = asRecord(raw, 'profiles[].usage');
  const windows = asRecordArray(row['windows'], 'profiles[].usage.windows').map(readWindow);
  return {
    readAt: asString(row['readAt'], 'profiles[].usage.readAt') ?? '',
    planType: asString(row['planType'], 'profiles[].usage.planType'),
    limited: asOptionalBoolean(row['limited'], 'profiles[].usage.limited'),
    windows,
    windowCount: asNumber(row['windowCount'], 'profiles[].usage.windowCount') ?? windows.length,
    credits: readCredits(row['credits']),
    raw: asString(row['raw'], 'profiles[].usage.raw'),
  };
}

function readProfileRow(raw: unknown): ChatgptProfile {
  const row = asRecord(raw, 'profiles[] entry');
  const email = asString(row['email'], 'profiles[].email');
  if (!email) {
    throw new ChatgptError(
      `a profile row came back without an email: ${JSON.stringify(raw)}`,
      'profiles are keyed by account email only; chatgpt-account.ps1 must always name one',
    );
  }
  return {
    email,
    name: asString(row['name'], 'profiles[].name'),
    accountId: asString(row['accountId'], 'profiles[].accountId'),
    userId: asString(row['userId'], 'profiles[].userId'),
    planType: asString(row['planType'], 'profiles[].planType'),
    authProvider: asString(row['authProvider'], 'profiles[].authProvider'),
    emailSource: asString(row['emailSource'], 'profiles[].emailSource'),
    source: asString(row['source'], 'profiles[].source'),
    savedAt: asString(row['savedAt'], 'profiles[].savedAt'),
    updatedAt: asString(row['updatedAt'], 'profiles[].updatedAt'),
    switchedAt: asString(row['switchedAt'], 'profiles[].switchedAt'),
    tokenExpiresAt: asString(row['tokenExpiresAt'], 'profiles[].tokenExpiresAt'),
    tokenFingerprint: asString(row['tokenFingerprint'], 'profiles[].tokenFingerprint'),
    hasCredential: asBoolean(row['hasCredential'], 'profiles[].hasCredential'),
    grantDead: asBoolean(row['grantDead'], 'profiles[].grantDead'),
    grantDeadReason: asString(row['grantDeadReason'], 'profiles[].grantDeadReason'),
    metadataError: asString(row['metadataError'], 'profiles[].metadataError'),
    state: asString(row['state'], 'profiles[].state') ?? 'unknown',
    usage: readAllowance(row['usage']),
  };
}

// ---- the report ------------------------------------------------------------

let statusCache: { at: number; report: ChatgptReport } | null = null;
let statusInflight: Promise<ChatgptReport> | null = null;

function buildReport(payload: HelperPayload): ChatgptReport {
  if (payload['ok'] === undefined) {
    throw new ChatgptError(
      'the ChatGPT helper answered without an ok field',
      'chatgpt-account.ps1 status-all -Json must emit the whole report object',
    );
  }
  const live = asRecord(payload['live'], 'live');
  const app = asRecord(payload['app'], 'app');
  const counts = asRecord(payload['counts'], 'counts');
  const profilesRaw = payload['profiles'];
  if (!Array.isArray(profilesRaw)) {
    throw new ChatgptError(
      `the ChatGPT helper reported profiles as ${JSON.stringify(profilesRaw)}`,
      'status-all -Json must always emit an array of profile rows, even an empty one',
    );
  }

  const processIds = asNumberArray(app['processIds'], 'app.processIds');

  return {
    checkedAt: asString(payload['checkedAt'], 'checkedAt') ?? new Date().toISOString(),
    app: {
      running: asBoolean(app['running'], 'app.running'),
      processIds: processIds,
      installed: asBoolean(app['installed'], 'app.installed'),
      version: asString(app['version'], 'app.version'),
      installPath: asString(app['installPath'], 'app.installPath'),
      aumid: asString(app['aumid'], 'app.aumid'),
    },
    live: {
      signedIn: asBoolean(live['signedIn'], 'live.signedIn'),
      kind: asString(live['kind'], 'live.kind'),
      email: asString(live['email'], 'live.email'),
      name: asString(live['name'], 'live.name'),
      accountId: asString(live['accountId'], 'live.accountId'),
      planType: asString(live['planType'], 'live.planType'),
      authProvider: asString(live['authProvider'], 'live.authProvider'),
      tokenExpiresAt: asString(live['tokenExpiresAt'], 'live.tokenExpiresAt'),
      tokenFingerprint: asString(live['tokenFingerprint'], 'live.tokenFingerprint'),
      identityError: asString(live['identityError'], 'live.identityError'),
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
    authPath: asString(payload['authPath'], 'authPath'),
    rebankedProfile: asString(payload['rebankedProfile'], 'rebankedProfile'),
    rebankError: asString(payload['rebankError'], 'rebankError'),
  };
}

/** one refresh shared by the health probe and the panel poll: whoever asks
 *  first pays for the pwsh process, the rest await the same promise. a failure
 *  is never cached. */
export async function readChatgpt(fresh = false): Promise<ChatgptReport> {
  if (!fresh && statusCache) {
    if (Date.now() - statusCache.at >= STATUS_TTL_MS && !statusInflight) {
      statusInflight = runHelper(['status-all', '-Json'], STATUS_TIMEOUT_MS, 'chatgpt-account.ps1 status-all')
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

  const inflight = runHelper(['status-all', '-Json'], STATUS_TIMEOUT_MS, 'chatgpt-account.ps1 status-all')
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
 * thing that turns the dot red is a helper that cannot run. */
export function chatgptDetail(report: ChatgptReport): string {
  const parts: string[] = [];
  if (report.live.signedIn && report.live.email) {
    parts.push(`live: ${report.live.email}`);
    if (report.live.planType) parts.push(report.live.planType);
  } else if (report.live.identityError) {
    parts.push(`live sign-in names no account: ${report.live.identityError}`);
  } else {
    parts.push('no live sign-in');
  }

  parts.push(`${report.counts.profiles} profile(s)`);

  const liveRow = report.profiles.find((profile) => profile.state === 'live');
  const window = liveRow?.usage?.windows?.[0];
  if (window && window.usedPercent !== null && window.usedPercent !== undefined) {
    parts.push(`${window.usedPercent}% of its ${window.name} window used`);
  }

  parts.push(
    report.app.running
      ? `app running (${report.app.processIds.length} process(es))`
      : 'app not running',
  );

  return `chatgpt: ${parts.join(' · ')}. ${
    report.live.signedIn
      ? `switching closes ChatGPT, installs the target's auth.json and reopens it -- the app reads that file at launch and rewrites it on every refresh, so the restart is the switch.`
      : `sign in inside the ChatGPT app, then press "bank this sign-in".`
  }`;
}

/** the pool is keyed by email only, and the sign-in names its own account, so a
 *  label that is not an address never reaches the helper. same shape as the
 *  other pool transports, so the shared refusal check reads the same string. */
function normalizedEmail(value: string | undefined, what: string): string {
  const email = (value ?? '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new ChatgptError(
      `"${email}" is not an account email`,
      `the account pool is keyed by email; pass the exact email of a stored profile (${what})`,
    );
  }
  return email;
}

/** switches close and reopen the app and every action touches the live
 *  sign-in, so they run ONE at a time: two switches racing on one auth.json is
 *  how the wrong account ends up installed. */
let actionInFlight: Promise<HelperPayload> | null = null;

async function runAction(args: readonly string[], what: string): Promise<HelperPayload> {
  if (actionInFlight) {
    throw new ChatgptError(
      'another ChatGPT account action is still running',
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

function actionResult(payload: HelperPayload, fallback: string): ChatgptActionResult {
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
    appPickedUp: asBoolean(payload['appPickedUp'], 'appPickedUp'),
    liveMatchesInstall: asOptionalBoolean(payload['liveMatchesInstall'], 'liveMatchesInstall'),
    outgoingEmail: asString(payload['outgoingEmail'], 'outgoingEmail'),
    outgoingBankError: asString(payload['outgoingBankError'], 'outgoingBankError'),
  };
}

export async function switchAccount(email: string | undefined): Promise<ChatgptActionResult> {
  const profile = normalizedEmail(email, 'switching ChatGPT accounts');
  const payload = await runAction(['use', profile], `chatgpt-account.ps1 use ${profile}`);
  return actionResult(payload, `switched to ${profile}`);
}

/** re-read an account's own allowance. the token travels with the account, so
 *  this works for a stored account with the app closed. */
export async function refreshAccount(email: string | undefined): Promise<ChatgptActionResult> {
  const profile = normalizedEmail(email, 're-reading a ChatGPT allowance');
  const payload = await runAction(['refresh', profile], `chatgpt-account.ps1 refresh ${profile}`);
  return actionResult(payload, `re-read ${profile}'s allowance`);
}

/** adopt the sign-in the app is holding right now as a profile. the id_token
 *  carries its own account address, so the helper never has to guess one. */
export async function harvestAccount(email?: string): Promise<ChatgptActionResult> {
  const profile = email && email.trim() ? normalizedEmail(email, 'banking a ChatGPT account') : null;
  const args = profile ? ['harvest', profile] : ['harvest'];
  const payload = await runAction(args, `chatgpt-account.ps1 ${args.join(' ')}`);
  return actionResult(payload, profile ? `banked ${profile}` : 'banked the live sign-in under its own email');
}

/** move a stored account aside. the helper keeps it under `forgotten\`, so
 *  nothing is destroyed -- a wrong press is recoverable. */
export async function forgetAccount(email: string | undefined): Promise<ChatgptActionResult> {
  const profile = normalizedEmail(email, 'forgetting a ChatGPT account');
  const payload = await runAction(['forget', profile], `chatgpt-account.ps1 forget ${profile}`);
  return actionResult(payload, `forgot ${profile}`);
}
