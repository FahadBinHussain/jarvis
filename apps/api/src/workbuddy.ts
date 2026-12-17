import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';

/**
 * WorkBuddy AI multi-account, through the workbuddy helper.
 *
 * WorkBuddy (the tencent ai desktop app) keeps ONE signed-in account, and it
 * keeps it in ONE file:
 *
 *   %LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth\workbuddy-desktop-ai.info
 *
 * that file IS the session (`{ account: {...}, auth: { accessToken, ... } }`).
 * the tokens and the nickname are sealed at rest: each sealed field is
 * `{ "$wbEncrypted": 1, "envelope": "<base64 aes-256-gcm envelope>" }`, and the
 * key behind it (`sha256(<the build's at-rest secret>)`) only exists inside a
 * native api of workbuddy's own electron build. so the pool NEVER decrypts a
 * token -- it banks the sealed session file verbatim and puts it back when
 * that account is wanted again. the app seals and unseals it; the pool moves
 * bytes.
 *
 * the plain half of the file is what the panel shows: `account.uid`,
 * `account.uin`, `account.type` and the session's own clocks. the account
 * snapshot next to it (~/.workbuddy-ai/storage/skeleton/account-snapshot.json)
 * carries the nickname, the edition (`free` / `pro`) and `isPro`, in plain
 * text.
 *
 * THE SWITCH IS A FILE SWAP. workbuddy watches the folder the session lives in
 * and reconciles itself when the file changes, so writing the target's sealed
 * session back makes the running app become that account -- no restart.
 *
 * THE ALLOWANCE READ GOES THROUGH THE APP. workbuddy's own api
 * (`GET /v2/user/cloudagent/quota`) wants the session token, and that token
 * only exists inside the running app. the app publishes a local named pipe
 * (~/.workbuddy-ai/wbipc/endpoint.json holds `{endpoint, ticket}`) and that
 * pipe exposes one `http.fetch` method which makes the request with the app's
 * own credentials. so the helper speaks that pipe and reads the live
 * allowance of the account that is signed in right now. a banked account that
 * is not the active one has no live reading -- switch to it first.
 *
 * All of that belongs to the helper named by SECTION_WORKBUDDY_HELPER
 * (workbuddy.ai\workbuddy-account.ps1 in the private repo -- NOT a mainframe
 * helper).
 *
 * The api does exactly two things, same as the minimax, adcode, trae,
 * antigravity, freebuff and qoder transports:
 *  - run `status-all -Json` and render what the helper says;
 *  - run `use` / `refresh` / `harvest` / `open` / `usage` when a button is
 *    pressed.
 *
 * WHAT THIS IS NOT: the sign-in is the account. Moving it makes the app *be*
 * the other account; it does not move one account's chats to the other.
 */

export const WORKBUDDY_HELPER_ENV = 'SECTION_WORKBUDDY_HELPER';

const SHELL = 'pwsh';
/** status-all reads the session file, the snapshot and the pool. it never
 *  touches the network, so it stays cheap enough to ride the panel's poll. */
const STATUS_TIMEOUT_MS = 40_000;
/** a switch rewrites the live session and re-reads it, and a usage read goes
 *  through the running app's pipe. */
const ACTION_TIMEOUT_MS = 240_000;
const STATUS_TTL_MS = 20_000;

export class WorkBuddyError extends Error {
  constructor(
    message: string,
    readonly hint: string,
  ) {
    super(message);
  }
}

export interface WorkBuddyApp {
  readonly running: boolean;
  readonly processes: number | null;
  readonly exe: string | null;
}

export interface WorkBuddyLive {
  readonly signedIn: boolean;
  /** the pool key: the account address, or the uid when the account has none. */
  readonly label: string | null;
  readonly nickname: string | null;
  readonly uid: string | null;
  readonly uin: string | null;
  readonly type: string | null;
  /** the edition: 'free', 'pro', ... */
  readonly tier: string | null;
  readonly isPro: boolean;
  readonly expiresAt: string | null;
  readonly refreshExpiresAt: string | null;
  readonly detail: string;
  readonly source: string | null;
}

export interface WorkBuddyAccount {
  readonly label: string;
  readonly nickname: string | null;
  readonly uid: string | null;
  readonly uin: string | null;
  readonly type: string | null;
  readonly tier: string | null;
  readonly isPro: boolean;
  readonly isAdmin: boolean;
  readonly tokenType: string | null;
  readonly scope: string | null;
  readonly domain: string | null;
  readonly expiresAt: string | null;
  readonly refreshExpiresAt: string | null;
  readonly lastRefreshTime: string | null;
  readonly recordedAt: string | null;
  readonly savedAt: string | null;
  readonly source: string | null;
}

export interface WorkBuddyProfile extends WorkBuddyAccount {
  /** 'live' when the app is signed in as this account, 'stored' otherwise. */
  readonly state: string;
}

export interface WorkBuddyReport {
  readonly checkedAt: string;
  readonly app: WorkBuddyApp;
  readonly live: WorkBuddyLive;
  readonly profiles: readonly WorkBuddyProfile[];
  readonly counts: {
    readonly profiles: number;
    readonly appRunning: boolean;
  };
  readonly helper: string;
  readonly secureStore: string | null;
  readonly localState: string | null;
  readonly poolRoot: string | null;
  readonly paths: {
    readonly authFile: string | null;
    readonly snapshot: string | null;
    readonly endpoint: string | null;
    readonly poolRoot: string | null;
    readonly install: string | null;
    readonly exe: string | null;
  };
}

export interface WorkBuddyActionResult {
  readonly ok: boolean;
  readonly action: string;
  readonly profile: string | null;
  readonly message: string;
  readonly tier: string | null;
  /** true when the session file now holds the account that was asked for. */
  readonly refreshed: boolean;
}

/** the helper's -Json payload, exactly as workbuddy-account.ps1 writes it. */
interface HelperPayload {
  readonly [key: string]: unknown;
}

function resolveHelper(): string {
  const helper = process.env[WORKBUDDY_HELPER_ENV]?.trim() || null;
  if (!helper) {
    throw new WorkBuddyError(
      `${WORKBUDDY_HELPER_ENV} is not set in apps/api/.env, so there is no WorkBuddy helper to run`,
      `set it to workbuddy.ai\\workbuddy-account.ps1 (expanded, not %APPDATA%-style relative), then restart the api`,
    );
  }
  if (!existsSync(helper)) {
    throw new WorkBuddyError(
      `the WorkBuddy helper at ${helper} does not exist`,
      `fix ${WORKBUDDY_HELPER_ENV} in apps/api/.env; the api will not inline the switch logic`,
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
            new WorkBuddyError(
              `${SHELL} is not on PATH for the api, so ${what} cannot run`,
              `install PowerShell 7 (scoop install pwsh7) or set PATH for the api process`,
            ),
          );
          return;
        }
        if (failure?.killed) {
          reject(
            new WorkBuddyError(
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
            new WorkBuddyError(
              reason || `${what} printed no json${err ? ` (${err.message})` : ''}`,
              reason
                ? `the workbuddy helper refused. run "pwsh -File ${helper} ${args.join(' ')}" by hand to see it yourself`
                : `run "pwsh -File ${helper} ${args.join(' ')}" by hand; stderr: (empty)`,
            ),
          );
          return;
        }
        try {
          resolve(JSON.parse(stdout.slice(start)) as HelperPayload);
        } catch (parseErr) {
          reject(
            new WorkBuddyError(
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
  throw new WorkBuddyError(
    `the helper reported ${field} as ${JSON.stringify(value)}`,
    `workbuddy-account.ps1 changed its payload shape; apps/api/src/workbuddy.ts reads it as a string`,
  );
}

function asNumber(value: unknown, field: string): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throw new WorkBuddyError(
      `the helper reported ${field} as ${JSON.stringify(value)}, which is not a number`,
      `workbuddy-account.ps1 changed its payload shape; apps/api/src/workbuddy.ts reads it as a number`,
    );
  }
  return n;
}

function asBoolean(value: unknown, field: string): boolean {
  if (typeof value === 'boolean') return value;
  if (value === null || value === undefined) return false;
  throw new WorkBuddyError(
    `the helper reported ${field} as ${JSON.stringify(value)}, which is not true or false`,
    `workbuddy-account.ps1 changed its payload shape; fix the field or apps/api/src/workbuddy.ts`,
  );
}

function asRecord(value: unknown, field: string): HelperPayload {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as HelperPayload;
  throw new WorkBuddyError(
    `the helper reported ${field} as ${JSON.stringify(value)}`,
    `workbuddy-account.ps1 changed its payload shape; this api expects an object there`,
  );
}

function readAccount(raw: unknown): WorkBuddyAccount {
  const row = asRecord(raw, 'account');
  return {
    label: asString(row['label'], 'label') ?? '',
    nickname: asString(row['nickname'], 'nickname'),
    uid: asString(row['uid'], 'uid'),
    uin: asString(row['uin'], 'uin'),
    type: asString(row['type'], 'type'),
    tier: asString(row['tier'], 'tier'),
    isPro: asBoolean(row['isPro'], 'isPro'),
    isAdmin: asBoolean(row['isAdmin'], 'isAdmin'),
    tokenType: asString(row['tokenType'], 'tokenType'),
    scope: asString(row['scope'], 'scope'),
    domain: asString(row['domain'], 'domain'),
    expiresAt: asString(row['expiresAt'], 'expiresAt'),
    refreshExpiresAt: asString(row['refreshExpiresAt'], 'refreshExpiresAt'),
    lastRefreshTime: asString(row['lastRefreshTime'], 'lastRefreshTime'),
    recordedAt: asString(row['recordedAt'], 'recordedAt'),
    savedAt: asString(row['savedAt'], 'savedAt'),
    source: asString(row['source'], 'source'),
  };
}

function readProfileRow(raw: unknown): WorkBuddyProfile {
  const row = asRecord(raw, 'profiles[] entry');
  const account = readAccount(row);
  if (!account.label) {
    throw new WorkBuddyError(
      `a profile row came back without a label: ${JSON.stringify(raw)}`,
      'profiles are keyed by the account address (or the uid when it has none); workbuddy-account.ps1 must always name one',
    );
  }
  return {
    ...account,
    state: asString(row['state'], 'profiles[].state') ?? 'unknown',
  };
}

// ---- the report ------------------------------------------------------------

let statusCache: { at: number; report: WorkBuddyReport } | null = null;
let statusInflight: Promise<WorkBuddyReport> | null = null;

function buildReport(payload: HelperPayload): WorkBuddyReport {
  if (payload['ok'] === undefined) {
    throw new WorkBuddyError(
      'the WorkBuddy helper answered without an ok field',
      'workbuddy-account.ps1 status-all -Json must emit the whole report object',
    );
  }
  const live = asRecord(payload['live'], 'live');
  const app = asRecord(payload['app'], 'app');
  const counts = asRecord(payload['counts'], 'counts');
  const paths = asRecord(payload['paths'], 'paths');
  const profilesRaw = payload['profiles'];
  if (!Array.isArray(profilesRaw)) {
    throw new WorkBuddyError(
      `the WorkBuddy helper reported profiles as ${JSON.stringify(profilesRaw)}`,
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
      label: asString(live['label'], 'live.label'),
      nickname: asString(live['nickname'], 'live.nickname'),
      uid: asString(live['uid'], 'live.uid'),
      uin: asString(live['uin'], 'live.uin'),
      type: asString(live['type'], 'live.type'),
      tier: asString(live['tier'], 'live.tier'),
      isPro: asBoolean(live['isPro'], 'live.isPro'),
      expiresAt: asString(live['expiresAt'], 'live.expiresAt'),
      refreshExpiresAt: asString(live['refreshExpiresAt'], 'live.refreshExpiresAt'),
      detail: asString(live['detail'], 'live.detail') ?? 'the helper reported no detail',
      source: asString(live['source'], 'live.source'),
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
      authFile: asString(paths['authFile'], 'paths.authFile'),
      snapshot: asString(paths['snapshot'], 'paths.snapshot'),
      endpoint: asString(paths['endpoint'], 'paths.endpoint'),
      poolRoot: asString(paths['poolRoot'], 'paths.poolRoot'),
      install: asString(paths['install'], 'paths.install'),
      exe: asString(paths['exe'], 'paths.exe'),
    },
  };
}

/** one refresh shared by the health probe and the panel poll: whoever asks
 *  first pays for the pwsh process, the rest await the same promise. a failure
 *  is never cached. */
export async function readWorkBuddy(fresh = false): Promise<WorkBuddyReport> {
  if (!fresh && statusCache) {
    if (Date.now() - statusCache.at >= STATUS_TTL_MS && !statusInflight) {
      statusInflight = runHelper(['status-all', '-Json'], STATUS_TIMEOUT_MS, 'workbuddy-account.ps1 status-all')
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

  const inflight = runHelper(['status-all', '-Json'], STATUS_TIMEOUT_MS, 'workbuddy-account.ps1 status-all')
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

/** the one-line verdict the strip shows. "no signed-in account on this
 *  machine" is a NORMAL state: the helper answered, the panel carries the
 *  verdict. the only thing that turns the dot red is a helper that cannot
 *  run.
 *
 *  the tier is the point of this pool, so the live account's edition is in
 *  the verdict -- the profile count alone would say nothing about what the
 *  pool is worth right now. */
export function workbuddyDetail(report: WorkBuddyReport): string {
  const parts: string[] = [];
  if (report.live.signedIn) {
    parts.push(`live: ${report.live.nickname ?? report.live.label ?? 'an account that names nothing'}`);
  } else {
    parts.push('no signed-in account');
  }

  parts.push(`${report.counts.profiles} account(s)`);

  const liveRow = report.profiles.find((profile) => profile.state === 'live');
  const tier = liveRow?.tier ?? report.live.tier;
  if (tier) {
    parts.push(`tier ${tier}`);
  }
  if (report.live.isPro) {
    parts.push('pro');
  }

  parts.push(
    report.app.running
      ? `app running (${report.app.processes ?? '?'} process(es))`
      : 'app not running',
  );

  return `workbuddy: ${parts.join(' · ')}. ${
    report.live.signedIn
      ? `switching writes the target's sealed session back into place -- workbuddy watches that folder and reconciles itself into the other account. the live allowance is read through the running app, because the session token only exists there.`
      : `press "open workbuddy", sign in, then "bank this account".`
  }`;
}

/** the pool is keyed by the account address, or by the uid when the account
 *  carries no address. a label that is neither never reaches the helper --
 *  same shape as the adcode/trae/antigravity/freebuff/qoder transports, so the
 *  shared refusal check reads the same string on every one of them. */
function normalizedLabel(value: string | undefined, what: string): string {
  const label = (value ?? '').trim().toLowerCase();
  const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(label);
  const isUid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(label);
  if (!isEmail && !isUid) {
    throw new WorkBuddyError(
      `"${label}" is not an account label`,
      `the pool is keyed by the account address, or by the uid when the account has none; pass the exact label of a banked account (${what})`,
    );
  }
  return label;
}

/** every action touches the live session file, so they run ONE at a time:
 *  two switches racing on one sign-in is how the wrong account ends up
 *  installed. */
let actionInFlight: Promise<HelperPayload> | null = null;

async function runAction(args: readonly string[], what: string): Promise<HelperPayload> {
  if (actionInFlight) {
    throw new WorkBuddyError(
      'another WorkBuddy account action is still running',
      'the helper rewrites the live session while it switches; wait for it and press again',
    );
  }
  const promise = runHelper([...args, '-Json'], ACTION_TIMEOUT_MS, what);
  actionInFlight = promise;
  try {
    return await promise;
  } finally {
    actionInFlight = null;
    // every action changes what the next status read would say -- the live
    // account and its tier -- so the cached report is dropped, or the panel
    // would keep drawing the state from before the press.
    statusCache = null;
  }
}

function actionResult(payload: HelperPayload, fallback: string): WorkBuddyActionResult {
  return {
    ok: asBoolean(payload['ok'], 'ok'),
    action: asString(payload['action'], 'action') ?? '',
    profile: asString(payload['profile'], 'profile'),
    message: asString(payload['message'], 'message') ?? fallback,
    tier: asString(payload['tier'], 'tier'),
    refreshed: asBoolean(payload['refreshed'], 'refreshed'),
  };
}

export async function switchAccount(label: string | undefined): Promise<WorkBuddyActionResult> {
  const profile = normalizedLabel(label, 'switching WorkBuddy accounts');
  const payload = await runAction(['use', profile], `workbuddy-account.ps1 use ${profile}`);
  return actionResult(payload, `switched to ${profile}`);
}

/** re-read the live account out of the session file. a banked account that is
 *  not the live one cannot be read: the allowance is read with the running
 *  app's own session, and the helper says so out loud instead of pretending. */
export async function refreshAccount(label: string | undefined): Promise<WorkBuddyActionResult> {
  const profile = normalizedLabel(label, 're-reading a WorkBuddy account');
  const payload = await runAction(['refresh', profile], `workbuddy-account.ps1 refresh ${profile}`);
  return actionResult(payload, `re-read ${profile}`);
}

/** adopt the account WorkBuddy is signed in as right now. the session names
 *  its own account, so the helper never has to guess one. */
export async function harvestAccount(label?: string): Promise<WorkBuddyActionResult> {
  const profile = label && label.trim() ? normalizedLabel(label, 'banking a WorkBuddy account') : null;
  const args = profile ? ['harvest', profile] : ['harvest'];
  const payload = await runAction(args, `workbuddy-account.ps1 ${args.join(' ')}`);
  return actionResult(payload, profile ? `banked ${profile}` : 'banked the live account under its own label');
}

/** start WorkBuddy so a human can sign in inside it. the api never sees a
 *  credential and never waits: the panel re-reads status on its next poll. */
export async function openApp(): Promise<WorkBuddyActionResult> {
  const payload = await runAction(['open'], 'workbuddy-account.ps1 open');
  return actionResult(payload, 'started WorkBuddy');
}

// ---- the live account's allowance ------------------------------------------

export interface WorkBuddyUsage {
  readonly checkedAt: string;
  readonly account: {
    readonly label: string | null;
    readonly nickname: string | null;
    readonly uid: string | null;
    readonly uin: string | null;
    readonly type: string | null;
    readonly tier: string | null;
    readonly isPro: boolean;
  };
  readonly usage: {
    readonly status: number | null;
    /** every field the api answered with, flattened. the exact shape belongs
     *  to the server, so nothing is guessed here. */
    readonly fields: Record<string, unknown>;
    /** the allowance the api answered with, named: the plan, the limit, what
     *  is used and what is left. */
    readonly allowance: {
      readonly plan: string | null;
      readonly limit: number | null;
      readonly used: number | null;
      readonly remaining: number | null;
      readonly unit: string | null;
    } | null;
    readonly data: unknown;
  } | null;
  readonly source: string;
}

function buildUsage(payload: HelperPayload): WorkBuddyUsage {
  if (payload['ok'] === undefined) {
    throw new WorkBuddyError(
      'the WorkBuddy helper answered without an ok field',
      'workbuddy-account.ps1 usage -Json must emit the whole usage object',
    );
  }
  const account = asRecord(payload['account'], 'account');
  const usageRaw = payload['usage'];
  const usage = usageRaw ? asRecord(usageRaw, 'usage') : null;
  const allowanceRaw = usage ? usage['allowance'] : null;
  const allowance = allowanceRaw ? asRecord(allowanceRaw, 'usage.allowance') : null;
  return {
    checkedAt: asString(payload['checkedAt'], 'checkedAt') ?? new Date().toISOString(),
    account: {
      label: asString(account['label'], 'account.label'),
      nickname: asString(account['nickname'], 'account.nickname'),
      uid: asString(account['uid'], 'account.uid'),
      uin: asString(account['uin'], 'account.uin'),
      type: asString(account['type'], 'account.type'),
      tier: asString(account['tier'], 'account.tier'),
      isPro: asBoolean(account['isPro'], 'account.isPro'),
    },
    usage: usage
      ? {
          status: asNumber(usage['status'], 'usage.status'),
          fields: (usage['fields'] && typeof usage['fields'] === 'object' && !Array.isArray(usage['fields'])
            ? usage['fields']
            : {}) as Record<string, unknown>,
          allowance: allowance
            ? {
                plan: asString(allowance['plan'], 'usage.allowance.plan'),
                limit: asNumber(allowance['limit'], 'usage.allowance.limit'),
                used: asNumber(allowance['used'], 'usage.allowance.used'),
                remaining: asNumber(allowance['remaining'], 'usage.allowance.remaining'),
                unit: asString(allowance['unit'], 'usage.allowance.unit'),
              }
            : null,
          data: usage['data'] ?? null,
        }
      : null,
    source: asString(payload['source'], 'source') ?? '',
  };
}

/** the reading costs one pwsh process and one round trip through the app's
 *  pipe, so it is cached for a moment -- but a press of the button asks for
 *  it fresh. */
const USAGE_TIMEOUT_MS = 60_000;
const USAGE_TTL_MS = 15_000;

let usageCache: { at: number; usage: WorkBuddyUsage } | null = null;
let usageInflight: Promise<WorkBuddyUsage> | null = null;

export async function readWorkBuddyUsage(fresh = false): Promise<WorkBuddyUsage> {
  if (!fresh && usageCache && Date.now() - usageCache.at < USAGE_TTL_MS) return usageCache.usage;
  let inflight = usageInflight;
  if (!inflight) {
    inflight = runHelper(['usage', '-Json'], USAGE_TIMEOUT_MS, 'workbuddy-account.ps1 usage')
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
