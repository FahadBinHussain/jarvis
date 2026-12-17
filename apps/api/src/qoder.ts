import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';

/**
 * Qoder multi-account, through the qoder helper.
 *
 * Qoder (the alibaba ai coding ide, a vs code fork) keeps ONE signed-in
 * account, and vs code keeps every secret the same way: in the state
 * database next to the app's `Local State`.
 *
 *   %APPDATA%\Qoder\User\globalStorage\state.vscdb   (sqlite: ItemTable)
 *     secret://aicoding.auth.userInfo      the sign-in
 *     secret://aicoding.auth.userPlan      the tier
 *     secret://aicoding.auth.creditUsage   the credits
 *
 * a `secret://` value is a json buffer (`{"type":"Buffer","data":[..]}`) whose
 * bytes are a chromium os_crypt blob -- "v10" + nonce + AES-256-GCM(cipher,
 * tag) -- with the key in `%APPDATA%\Qoder\Local State`
 * (`os_crypt.encrypted_key` = base64 of "DPAPI" + a dpapi blob).
 *
 * THE RESTART IS THE SWITCH. the ide holds the state database open while it
 * runs, so the helper closes it, writes the target's three rows and reopens
 * it; the ide reads its secrets at start-up, so it comes up as the other
 * account.
 *
 * WHAT THE ALLOWANCE READ CAN AND CANNOT DO. qoder's account api is on
 * `https://api.qoder.com` (`/api/v2/quota/usage`, `/api/v2/user/plan`,
 * `/api/v1/userinfo`), but it answers **401** for every credential the
 * stored sign-in offers: the store keeps a *device* token (`dt-...`) and its
 * refresh token (`drt-...`), and the api wants the session token the ide
 * derives from those at runtime and never writes to disk. so the panel shows
 * the numbers the IDE itself wrote into its own store -- the plan row for the
 * tier and the credit row for the quota -- and a switch waits for the ide to
 * publish a fresh reading for the account it just became. `refresh` on an
 * account that is not the live one says so out loud instead of pretending.
 *
 * All of that belongs to the helper named by SECTION_QODER_HELPER
 * (qoder.com\qoder-account.ps1 in the private repo -- NOT a mainframe
 * helper).
 *
 * The api does exactly two things, same as the minimax, adcode, trae,
 * antigravity and freebuff transports:
 *  - run `status-all -Json` and render what the helper says;
 *  - run `use` / `refresh` / `harvest` / `open` / `usage` when a button is
 *    pressed.
 *
 * WHAT THIS IS NOT: the sign-in is the account. Moving it makes the ide *be*
 * the other account; it does not move one account's chats to the other.
 */

export const QODER_HELPER_ENV = 'SECTION_QODER_HELPER';

const SHELL = 'pwsh';
/** status-all reads the secure store and the pool. it never touches the
 *  network (the identity comes out of the store itself), so it stays cheap
 *  enough to ride the panel's poll -- and the budget still has room for a
 *  cold pwsh on a busy machine, so a slow machine is not a red panel. */
const STATUS_TIMEOUT_MS = 60_000;
/** a switch closes the ide (up to 25s), writes the rows and reopens it, then
 *  waits for the ide to publish a reading (up to 60s more). */
const ACTION_TIMEOUT_MS = 240_000;
const STATUS_TTL_MS = 20_000;

export class QoderError extends Error {
  constructor(
    message: string,
    readonly hint: string,
  ) {
    super(message);
  }
}

export interface QoderApp {
  readonly running: boolean;
  readonly processes: number | null;
  readonly exe: string | null;
}

export interface QoderLive {
  readonly signedIn: boolean;
  readonly email: string | null;
  readonly name: string | null;
  readonly id: string | null;
  readonly userType: string | null;
  readonly userTag: string | null;
  readonly source: string | null;
  readonly detail: string;
}

/** the credit pool, as the ide wrote it. `unit` is 'credits' today; it is
 *  carried through rather than assumed. */
export interface QoderCredits {
  readonly total: number | null;
  readonly used: number | null;
  readonly remaining: number | null;
  readonly percentage: number | null;
  readonly unit: string | null;
}

/** one credit bucket of the live quota reading: the plan credits, or the
 *  add-on credits (the resource package the daily gift lands in). */
export interface QoderCreditPool {
  readonly total: number | null;
  readonly used: number | null;
  readonly remaining: number | null;
  /** 0-100. the api reports a fraction; the helper scales it the way the ide
   *  does, so the panel and the ide read the same number. */
  readonly percentage: number | null;
  readonly unit: string | null;
}

/**
 * The account's LIVE credit balance, read from the quota api.
 *
 * This is not the ide's stored row. that row is a snapshot the ide writes when
 * it runs, and a stale one reports zero for an account that holds credits.
 */
export interface QoderLiveCredits {
  readonly plan: QoderCreditPool;
  readonly addOn: QoderCreditPool;
  readonly total: number | null;
  readonly used: number | null;
  readonly remaining: number | null;
  readonly percentage: number | null;
  readonly unit: string | null;
  readonly totalUsagePercentage: number | null;
  readonly isQuotaExceeded: boolean;
  readonly source: string | null;
  readonly readAt: string | null;
}

/** the daily gift's claim window: 10:00 to 10:00 the next day, UTC+8. */
export interface QoderDailyWindow {
  readonly open: boolean;
  readonly opensAt: string | null;
  readonly closesAt: string | null;
  readonly zone: string | null;
}

export interface QoderAccount {
  readonly email: string;
  readonly name: string | null;
  readonly id: string | null;
  /** the plan tier: 'Free', 'Pro', ... */
  readonly tier: string | null;
  readonly userType: string | null;
  readonly userTag: string | null;
  readonly isPaidPlan: boolean;
  readonly credits: QoderCredits;
  /** where the credits came from: the live quota api, or the ide's stored
   *  row (which is a snapshot and can be stale). */
  readonly creditSource: string | null;
  readonly creditError: string | null;
  readonly totalUsagePercentage: number | null;
  readonly isQuotaExceeded: boolean;
  readonly quota: number | null;
  readonly tokenFingerprint: string | null;
  readonly expiresAt: string | null;
  readonly recordedAt: string | null;
  readonly savedAt: string | null;
  readonly source: string | null;
}

export interface QoderProfile extends QoderAccount {
  /** 'live' when the ide is signed in as this account, 'stored' otherwise. */
  readonly state: string;
}

export interface QoderReport {
  readonly checkedAt: string;
  readonly app: QoderApp;
  readonly live: QoderLive;
  readonly profiles: readonly QoderProfile[];
  readonly counts: {
    readonly profiles: number;
    readonly appRunning: boolean;
  };
  readonly helper: string;
  readonly secureStore: string | null;
  readonly localState: string | null;
  readonly poolRoot: string | null;
  readonly paths: {
    readonly stateDb: string | null;
    readonly localState: string | null;
    readonly poolRoot: string | null;
    readonly install: string | null;
    readonly exe: string | null;
  };
}

export interface QoderActionResult {
  readonly ok: boolean;
  readonly action: string;
  readonly profile: string | null;
  readonly message: string;
  readonly tier: string | null;
  readonly remaining: number | null;
  /** true when the ide published a reading for the account it became. */
  readonly refreshed: boolean;
}

/** the helper's -Json payload, exactly as qoder-account.ps1 writes it. */
interface HelperPayload {
  readonly [key: string]: unknown;
}

function resolveHelper(): string {
  const helper = process.env[QODER_HELPER_ENV]?.trim() || null;
  if (!helper) {
    throw new QoderError(
      `${QODER_HELPER_ENV} is not set in apps/api/.env, so there is no Qoder helper to run`,
      `set it to qoder.com\\qoder-account.ps1 (expanded, not %APPDATA%-style relative), then restart the api`,
    );
  }
  if (!existsSync(helper)) {
    throw new QoderError(
      `the Qoder helper at ${helper} does not exist`,
      `fix ${QODER_HELPER_ENV} in apps/api/.env; the api will not inline the switch logic`,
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
            new QoderError(
              `${SHELL} is not on PATH for the api, so ${what} cannot run`,
              `install PowerShell 7 (scoop install pwsh7) or set PATH for the api process`,
            ),
          );
          return;
        }
        if (failure?.killed) {
          reject(
            new QoderError(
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
            new QoderError(
              reason || `${what} printed no json${err ? ` (${err.message})` : ''}`,
              reason
                ? `the qoder helper refused. run "pwsh -File ${helper} ${args.join(' ')}" by hand to see it yourself`
                : `run "pwsh -File ${helper} ${args.join(' ')}" by hand; stderr: (empty)`,
            ),
          );
          return;
        }
        try {
          resolve(JSON.parse(stdout.slice(start)) as HelperPayload);
        } catch (parseErr) {
          reject(
            new QoderError(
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
  throw new QoderError(
    `the helper reported ${field} as ${JSON.stringify(value)}`,
    `qoder-account.ps1 changed its payload shape; apps/api/src/qoder.ts reads it as a string`,
  );
}

function asNumber(value: unknown, field: string): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throw new QoderError(
      `the helper reported ${field} as ${JSON.stringify(value)}, which is not a number`,
      `qoder-account.ps1 changed its payload shape; apps/api/src/qoder.ts reads it as a number`,
    );
  }
  return n;
}

function asBoolean(value: unknown, field: string): boolean {
  if (typeof value === 'boolean') return value;
  if (value === null || value === undefined) return false;
  throw new QoderError(
    `the helper reported ${field} as ${JSON.stringify(value)}, which is not true or false`,
    `qoder-account.ps1 changed its payload shape; fix the field or apps/api/src/qoder.ts`,
  );
}

function asRecord(value: unknown, field: string): HelperPayload {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as HelperPayload;
  throw new QoderError(
    `the helper reported ${field} as ${JSON.stringify(value)}`,
    `qoder-account.ps1 changed its payload shape; this api expects an object there`,
  );
}

function readCredits(raw: unknown): QoderCredits {
  const row = asRecord(raw, 'credits');
  return {
    total: asNumber(row['total'], 'credits.total'),
    used: asNumber(row['used'], 'credits.used'),
    remaining: asNumber(row['remaining'], 'credits.remaining'),
    percentage: asNumber(row['percentage'], 'credits.percentage'),
    unit: asString(row['unit'], 'credits.unit'),
  };
}

function readCreditPool(raw: unknown, field: string): QoderCreditPool {
  const row = asRecord(raw, field);
  return {
    total: asNumber(row['total'], `${field}.total`),
    used: asNumber(row['used'], `${field}.used`),
    remaining: asNumber(row['remaining'], `${field}.remaining`),
    percentage: asNumber(row['percentage'], `${field}.percentage`),
    unit: asString(row['unit'], `${field}.unit`),
  };
}

function readLiveCredits(raw: unknown): QoderLiveCredits | null {
  if (raw === null || raw === undefined) return null;
  const row = asRecord(raw, 'credits');
  return {
    plan: readCreditPool(row['plan'], 'credits.plan'),
    addOn: readCreditPool(row['addOn'], 'credits.addOn'),
    total: asNumber(row['total'], 'credits.total'),
    used: asNumber(row['used'], 'credits.used'),
    remaining: asNumber(row['remaining'], 'credits.remaining'),
    percentage: asNumber(row['percentage'], 'credits.percentage'),
    unit: asString(row['unit'], 'credits.unit'),
    totalUsagePercentage: asNumber(row['totalUsagePercentage'], 'credits.totalUsagePercentage'),
    isQuotaExceeded: asBoolean(row['isQuotaExceeded'], 'credits.isQuotaExceeded'),
    source: asString(row['source'], 'credits.source'),
    readAt: asString(row['readAt'], 'credits.readAt'),
  };
}

function readDailyWindow(raw: unknown): QoderDailyWindow | null {
  if (raw === null || raw === undefined) return null;
  const row = asRecord(raw, 'dailyWindow');
  return {
    open: asBoolean(row['open'], 'dailyWindow.open'),
    opensAt: asString(row['opensAt'], 'dailyWindow.opensAt'),
    closesAt: asString(row['closesAt'], 'dailyWindow.closesAt'),
    zone: asString(row['zone'], 'dailyWindow.zone'),
  };
}

function readAccount(raw: unknown): QoderAccount {
  const row = asRecord(raw, 'account');
  return {
    email: asString(row['email'], 'email') ?? '',
    name: asString(row['name'], 'name'),
    id: asString(row['id'], 'id'),
    tier: asString(row['tier'], 'tier'),
    userType: asString(row['userType'], 'userType'),
    userTag: asString(row['userTag'], 'userTag'),
    isPaidPlan: asBoolean(row['isPaidPlan'], 'isPaidPlan'),
    credits: readCredits(row['credits']),
    creditSource: asString(row['creditSource'], 'creditSource'),
    creditError: asString(row['creditError'], 'creditError'),
    totalUsagePercentage: asNumber(row['totalUsagePercentage'], 'totalUsagePercentage'),
    isQuotaExceeded: asBoolean(row['isQuotaExceeded'], 'isQuotaExceeded'),
    quota: asNumber(row['quota'], 'quota'),
    tokenFingerprint: asString(row['tokenFingerprint'], 'tokenFingerprint'),
    expiresAt: asString(row['expiresAt'], 'expiresAt'),
    recordedAt: asString(row['recordedAt'], 'recordedAt'),
    savedAt: asString(row['savedAt'], 'savedAt'),
    source: asString(row['source'], 'source'),
  };
}

function readProfileRow(raw: unknown): QoderProfile {
  const row = asRecord(raw, 'profiles[] entry');
  const account = readAccount(row);
  if (!account.email) {
    throw new QoderError(
      `a profile row came back without an email: ${JSON.stringify(raw)}`,
      'profiles are keyed by account email only; qoder-account.ps1 must always name one',
    );
  }
  return {
    ...account,
    state: asString(row['state'], 'profiles[].state') ?? 'unknown',
  };
}

// ---- the report ------------------------------------------------------------

let statusCache: { at: number; report: QoderReport } | null = null;
let statusInflight: Promise<QoderReport> | null = null;

function buildReport(payload: HelperPayload): QoderReport {
  if (payload['ok'] === undefined) {
    throw new QoderError(
      'the Qoder helper answered without an ok field',
      'qoder-account.ps1 status-all -Json must emit the whole report object',
    );
  }
  const live = asRecord(payload['live'], 'live');
  const app = asRecord(payload['app'], 'app');
  const counts = asRecord(payload['counts'], 'counts');
  const paths = asRecord(payload['paths'], 'paths');
  const profilesRaw = payload['profiles'];
  if (!Array.isArray(profilesRaw)) {
    throw new QoderError(
      `the Qoder helper reported profiles as ${JSON.stringify(profilesRaw)}`,
      'status-all -Json must always emit an array of profile rows, even an empty one',
    );
  }

  return {
    checkedAt: asString(payload['checkedAt'], 'checkedAt') ?? new Date().toISOString(),
    app: {
      running: asBoolean(app['running'], 'app.running'),
      processes: asNumber(app['processes'], 'app.processes'),
      exe: asString(app['exe'], 'app.exe'),
    },
    live: {
      signedIn: asBoolean(live['signedIn'], 'live.signedIn'),
      email: asString(live['email'], 'live.email'),
      name: asString(live['name'], 'live.name'),
      id: asString(live['id'], 'live.id'),
      userType: asString(live['userType'], 'live.userType'),
      userTag: asString(live['userTag'], 'live.userTag'),
      source: asString(live['source'], 'live.source'),
      detail: asString(live['detail'], 'live.detail') ?? 'the helper reported no detail',
    },
    profiles: profilesRaw.map(readProfileRow),
    counts: {
      profiles: asNumber(counts['profiles'], 'counts.profiles') ?? profilesRaw.length,
      appRunning: asBoolean(counts['appRunning'], 'counts.appRunning'),
    },
    helper: asString(payload['helper'], 'helper') ?? '',
    secureStore: asString(payload['secureStore'], 'secureStore'),
    localState: asString(payload['localState'], 'localState'),
    poolRoot: asString(payload['poolRoot'], 'poolRoot'),
    paths: {
      stateDb: asString(paths['stateDb'], 'paths.stateDb'),
      localState: asString(paths['localState'], 'paths.localState'),
      poolRoot: asString(paths['poolRoot'], 'paths.poolRoot'),
      install: asString(paths['install'], 'paths.install'),
      exe: asString(paths['exe'], 'paths.exe'),
    },
  };
}

/** one refresh shared by the health probe and the panel poll: whoever asks
 *  first pays for the pwsh process, the rest await the same promise. a failure
 *  is never cached. */
export async function readQoder(fresh = false): Promise<QoderReport> {
  if (!fresh && statusCache) {
    if (Date.now() - statusCache.at >= STATUS_TTL_MS && !statusInflight) {
      statusInflight = runHelper(['status-all', '-Json'], STATUS_TIMEOUT_MS, 'qoder-account.ps1 status-all')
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

  const inflight = runHelper(['status-all', '-Json'], STATUS_TIMEOUT_MS, 'qoder-account.ps1 status-all')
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
 *  NORMAL state: the helper answered, the panel carries the verdict. the only
 *  thing that turns the dot red is a helper that cannot run.
 *
 * the credits are the point of this pool, so the live account's remaining
 * credits are in the verdict -- the profile count alone would say nothing
 * about what the pool is worth right now. */
export function qoderDetail(report: QoderReport): string {
  const parts: string[] = [];
  if (report.live.signedIn) {
    parts.push(`live: ${report.live.email ?? 'a sign-in that names no account'}`);
  } else {
    parts.push('no live sign-in');
  }

  parts.push(`${report.counts.profiles} profile(s)`);

  const liveRow = report.profiles.find((profile) => profile.state === 'live');
  const credits = liveRow?.credits?.remaining;
  if (credits !== null && credits !== undefined) {
    parts.push(`${credits} credits left`);
  }
  const tier = liveRow?.tier;
  if (tier) {
    parts.push(`tier ${tier}`);
  }

  parts.push(
    report.app.running
      ? `ide running (${report.app.processes ?? '?'} process(es))`
      : 'ide not running',
  );

  return `qoder: ${parts.join(' · ')}. ${
    report.live.signedIn
      ? `switching closes Qoder, writes the target's three secret rows into the state database and reopens the ide -- the ide reads its secrets at start-up and holds the database open while it runs, so the restart is the switch.`
      : `press "open Qoder", sign in, then "bank this sign-in".`
  }`;
}

/** the pool is keyed by email only, and the sign-in names its own account, so a
 *  label that is not an address never reaches the helper. same shape as the
 *  adcode/trae/antigravity/freebuff transports, so the shared refusal check
 *  reads the same string on every one of them. */
function normalizedEmail(value: string | undefined, what: string): string {
  const email = (value ?? '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new QoderError(
      `"${email}" is not an account email`,
      `the account pool is keyed by email; pass the exact email of a stored profile (${what})`,
    );
  }
  return email;
}

/** switches close and reopen the ide and every action touches the live state
 *  database, so they run ONE at a time: two switches racing on one sign-in is
 *  how the wrong account ends up installed. */
let actionInFlight: Promise<HelperPayload> | null = null;

async function runAction(args: readonly string[], what: string): Promise<HelperPayload> {
  if (actionInFlight) {
    throw new QoderError(
      'another Qoder account action is still running',
      'the helper holds the ide while it switches; wait for it and press again',
    );
  }
  const promise = runHelper([...args, '-Json'], ACTION_TIMEOUT_MS, what);
  actionInFlight = promise;
  try {
    return await promise;
  } finally {
    actionInFlight = null;
    // every action changes what the next status read would say -- the live
    // account and its credits -- so the cached report is dropped, or the panel
    // would keep drawing the state from before the press.
    statusCache = null;
  }
}

function actionResult(payload: HelperPayload, fallback: string): QoderActionResult {
  return {
    ok: asBoolean(payload['ok'], 'ok'),
    action: asString(payload['action'], 'action') ?? '',
    profile: asString(payload['profile'], 'profile'),
    message: asString(payload['message'], 'message') ?? fallback,
    tier: asString(payload['tier'], 'tier'),
    remaining: asNumber(payload['remaining'], 'remaining'),
    refreshed: asBoolean(payload['refreshed'], 'refreshed'),
  };
}

export async function switchAccount(email: string | undefined): Promise<QoderActionResult> {
  const profile = normalizedEmail(email, 'switching Qoder accounts');
  const payload = await runAction(['use', profile], `qoder-account.ps1 use ${profile}`);
  return actionResult(payload, `switched to ${profile}`);
}

/** re-read the live account out of the secure store. a banked account that is
 *  not the live one cannot be read: qoder's account api refuses the stored
 *  device token, and the helper says so out loud instead of pretending. */
export async function refreshAccount(email: string | undefined): Promise<QoderActionResult> {
  const profile = normalizedEmail(email, 're-reading a Qoder account');
  const payload = await runAction(['refresh', profile], `qoder-account.ps1 refresh ${profile}`);
  return actionResult(payload, `re-read ${profile}`);
}

/** adopt the sign-in Qoder is holding right now as a profile. the sign-in
 *  carries its own account address, so the helper never has to guess one. */
export async function harvestAccount(email?: string): Promise<QoderActionResult> {
  const profile = email && email.trim() ? normalizedEmail(email, 'banking a Qoder account') : null;
  const args = profile ? ['harvest', profile] : ['harvest'];
  const payload = await runAction(args, `qoder-account.ps1 ${args.join(' ')}`);
  return actionResult(payload, profile ? `banked ${profile}` : 'banked the live sign-in under its own email');
}

/** start Qoder so a human can sign in inside it. the api never sees a
 *  credential and never waits: the panel re-reads status on its next poll. */
export async function openApp(): Promise<QoderActionResult> {
  const payload = await runAction(['open'], 'qoder-account.ps1 open');
  return actionResult(payload, 'started Qoder');
}

// ---- the live account's credits --------------------------------------------

export interface QoderUsage {
  readonly checkedAt: string;
  readonly account: {
    readonly email: string | null;
    readonly name: string | null;
    readonly id: string | null;
  };
  readonly usage: QoderAccount | null;
  readonly source: string;
}

function buildUsage(payload: HelperPayload): QoderUsage {
  if (payload['ok'] === undefined) {
    throw new QoderError(
      'the Qoder helper answered without an ok field',
      'qoder-account.ps1 usage -Json must emit the whole usage object',
    );
  }
  const account = asRecord(payload['account'], 'account');
  return {
    checkedAt: asString(payload['checkedAt'], 'checkedAt') ?? new Date().toISOString(),
    account: {
      email: asString(account['email'], 'account.email'),
      name: asString(account['name'], 'account.name'),
      id: asString(account['id'], 'account.id'),
    },
    usage: payload['usage'] ? readAccount(payload['usage']) : null,
    source: asString(payload['source'], 'source') ?? '',
  };
}

/** the reading costs one pwsh process, so it is cached for a moment -- but a
 *  press of the button asks for it fresh. */
const USAGE_TIMEOUT_MS = 60_000;
const USAGE_TTL_MS = 15_000;

let usageCache: { at: number; usage: QoderUsage } | null = null;
let usageInflight: Promise<QoderUsage> | null = null;

export async function readQoderUsage(fresh = false): Promise<QoderUsage> {
  if (!fresh && usageCache && Date.now() - usageCache.at < USAGE_TTL_MS) return usageCache.usage;
  let inflight = usageInflight;
  if (!inflight) {
    inflight = runHelper(['usage', '-Json'], USAGE_TIMEOUT_MS, 'qoder-account.ps1 usage')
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

// ---- the daily credit (the campaigns api) ---------------------------------

/**
 * One account's daily-credit offer, as the helper's `checkin-all` verb reports
 * it.
 *
 * `status` is null only when the row could not be read at all (the api
 * refused the account's token) -- and `detail`/`error` then carry the sentence
 * saying so. One dead account must never hide the others.
 *
 * The vocabulary is the minimax one on purpose: 'claimable' | 'claimed' |
 * 'none', so one panel can read both pools.
 */
export interface QoderCheckinRow {
  readonly email: string;
  readonly status: string | null;
  /** the credits the daily grant is worth, when the api says so. */
  readonly benefit: number | null;
  readonly claimStatus: string | null;
  readonly campaignId: string | null;
  readonly windowStart: string | null;
  readonly windowEnd: string | null;
  /** how many campaigns the account carries (promos included). */
  readonly campaigns: number | null;
  readonly detail: string | null;
  readonly error: string | null;
  /** the account's LIVE credit balance, read from the quota api. null when
   *  the api could not answer -- `creditError` then says why. */
  readonly credits: QoderLiveCredits | null;
  readonly creditError: string | null;
  /** the daily gift's claim window (10:00 to 10:00, UTC+8). */
  readonly dailyWindow: QoderDailyWindow | null;
}

export interface QoderCheckinReport {
  readonly checkedAt: string;
  readonly rows: readonly QoderCheckinRow[];
  readonly counts: {
    readonly profiles: number;
    readonly claimable: number;
    readonly claimed: number;
    readonly none: number;
    readonly unreadable: number;
  };
}

function readCheckinRow(raw: unknown): QoderCheckinRow {
  const row = asRecord(raw, 'checkin row');
  const email = asString(row['email'], 'checkin email') ?? '';
  if (!email) {
    throw new QoderError(
      `a check-in row came back without an email: ${JSON.stringify(raw)}`,
      'every check-in row must name the account it belongs to',
    );
  }
  return {
    email,
    status: asString(row['status'], 'checkin status'),
    benefit: asNumber(row['benefit'], 'checkin benefit'),
    claimStatus: asString(row['claimStatus'], 'checkin claimStatus'),
    campaignId: asString(row['campaignId'], 'checkin campaignId'),
    windowStart: asString(row['windowStart'], 'checkin windowStart'),
    windowEnd: asString(row['windowEnd'], 'checkin windowEnd'),
    campaigns: asNumber(row['campaigns'], 'checkin campaigns'),
    detail: asString(row['detail'], 'checkin detail'),
    error: asString(row['error'], 'checkin error'),
    credits: readLiveCredits(row['credits']),
    creditError: asString(row['creditError'], 'checkin creditError'),
    dailyWindow: readDailyWindow(row['dailyWindow']),
  };
}

function buildCheckinReport(payload: HelperPayload): QoderCheckinReport {
  const rowsRaw = payload['rows'];
  if (!Array.isArray(rowsRaw)) {
    throw new QoderError(
      `the Qoder helper reported the check-in rows as ${JSON.stringify(rowsRaw)}`,
      'checkin-all -Json must always emit an array of rows, even an empty one',
    );
  }
  const rows = rowsRaw.map(readCheckinRow);
  return {
    checkedAt: asString(payload['checkedAt'], 'checkedAt') ?? new Date().toISOString(),
    rows,
    counts: {
      profiles: rows.length,
      claimable: rows.filter((r) => r.status === 'claimable').length,
      claimed: rows.filter((r) => r.status === 'claimed').length,
      none: rows.filter((r) => r.status === 'none').length,
      unreadable: rows.filter((r) => r.status === null).length,
    },
  };
}

/** the reading asks the campaigns api once per account, so it is slower than
 *  status-all and cached for a minute. a press of the button asks fresh. */
const CHECKIN_TIMEOUT_MS = 90_000;
const CHECKIN_TTL_MS = 60_000;

let checkinCache: { at: number; report: QoderCheckinReport } | null = null;
let checkinInflight: Promise<QoderCheckinReport> | null = null;

export async function readQoderCheckin(fresh = false): Promise<QoderCheckinReport> {
  if (!fresh && checkinCache && Date.now() - checkinCache.at < CHECKIN_TTL_MS) return checkinCache.report;
  let inflight = checkinInflight;
  if (!inflight) {
    inflight = runHelper(['checkin-all', '-Json'], CHECKIN_TIMEOUT_MS, 'qoder-account.ps1 checkin-all')
      .then((payload) => {
        const report = buildCheckinReport(payload);
        checkinCache = { at: Date.now(), report };
        return report;
      })
      .finally(() => {
        checkinInflight = null;
      });
    checkinInflight = inflight;
  }
  return inflight;
}

export interface QoderCheckinClaimResult {
  readonly ok: boolean;
  readonly action: string;
  readonly profile: string | null;
  readonly message: string;
  /** the credits the claim was worth, when the api said. */
  readonly benefit: number | null;
  /** 'claimed' when the claim landed. */
  readonly status: string | null;
  /** the panel the claim moved, so the row updates without a second round trip. */
  readonly row: QoderCheckinRow | null;
}

/** Claim today's daily credits for one account. */
export async function claimQoderCheckin(email: string | undefined): Promise<QoderCheckinClaimResult> {
  const profile = normalizedEmail(email, 'claiming a Qoder daily credit');
  const payload = await runAction(['claim', profile], `qoder-account.ps1 claim ${profile}`);
  const rowRaw = payload['row'];
  const row = rowRaw === undefined || rowRaw === null ? null : readCheckinRow(rowRaw);

  // keep the cached check-in honest: the row it holds for this account is now
  // stale, and the panel reads it right after the claim.
  if (checkinCache && row) {
    checkinCache = {
      at: Date.now(),
      report: {
        ...checkinCache.report,
        rows: checkinCache.report.rows.map((r) => (r.email === row.email ? row : r)),
        counts: {
          ...checkinCache.report.counts,
          claimable: checkinCache.report.rows.filter((r) => (r.email === row.email ? row : r).status === 'claimable')
            .length,
          claimed: checkinCache.report.rows.filter((r) => (r.email === row.email ? row : r).status === 'claimed').length,
        },
      },
    };
  }

  return {
    ok: asBoolean(payload['ok'], 'ok'),
    action: asString(payload['action'], 'action') ?? 'claim',
    profile: asString(payload['profile'], 'profile') ?? profile,
    message: asString(payload['message'], 'message') ?? `claimed ${profile}'s daily credits`,
    benefit: asNumber(payload['benefit'], 'benefit'),
    status: asString(payload['status'], 'status'),
    row,
  };
}
