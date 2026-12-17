import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Muse multi-account, through the muse helper.
 *
 * A Muse web session IS the cookie set: five httpOnly cookies on .muse.ai
 * (`hatch_sess`, `hatch_gw`, `hatch_vml`, `__Host-hatch_one_tap`,
 * `hatch_native_auth_device`). `POST /api/auth/check` turns those cookies into
 * the account's `viewer_id`, and only `POST /api/logout` /
 * `POST /api/auth/session/reset` end a session. So an account can be captured
 * once and replayed later -- a switch is a cookie replay over CDP, with no
 * logout, no password and no email code.
 *
 * All of that belongs to the helper named by SECTION_MUSE_HELPER
 * (muse.ai\muse-account.ps1 in this repo -- NOT a mainframe helper). The api
 * does exactly two things, same as the minimax, adcode, trae, freebuff and
 * chatgpt transports:
 *  - run `status-all -Json` and render what the helper says;
 *  - run `use` / `capture` / `forget` when a button is pressed.
 *
 * WHY THE STATUS READ IS CHEAP: the helper's status verb does not touch the
 * browser. it reads the plaintext metadata index that sits beside the
 * DPAPI-encrypted snapshots (name, viewer id, capture time, cookie NAMES -- no
 * cookie value ever leaves the store). that keeps the panel's 10s poll free,
 * where the other helpers read their own profile files.
 *
 * WHAT THIS IS NOT: a replay does not move one account's chats to the other --
 * it makes the browser session BE the other account, exactly like moving a
 * sign-in file makes an app be the other account.
 */

export const MUSE_HELPER_ENV = 'SECTION_MUSE_HELPER';

/**
 * the snapshot store the helper reads: %USERPROFILE%\.muse-accounts by default.
 * its PLAINTEXT files (index.json, tabs-status.json) are what the panel polls
 * for, and reading them here costs a file read instead of a pwsh spawn.
 */
export const MUSE_STORE_ENV = 'SECTION_MUSE_STORE';

const SHELL = 'pwsh';
/** status-all reads one json file, so it is cheap enough to ride the poll. */
const STATUS_TIMEOUT_MS = 20_000;
/** a switch drives the real browser: inject cookies, reload, verify. */
const ACTION_TIMEOUT_MS = 240_000;
/** the direct store read is a file read - it can be fresh every time. */
const STATUS_TTL_MS = 2_000;

export class MuseError extends Error {
  constructor(
    message: string,
    readonly hint: string,
  ) {
    super(message);
  }
}

export interface MuseLive {
  /** a session is live in the browser right now (as far as the last run knew). */
  readonly signedIn: boolean;
  readonly viewerId: string | null;
  /** the stored profile whose viewer id is the live one. */
  readonly profile: string | null;
  /** when that was observed. */
  readonly at: string | null;
}

export interface MuseProfile {
  /** the account name the snapshot was captured under (an email, in practice). */
  readonly name: string;
  readonly email: string;
  readonly viewerId: string | null;
  readonly capturedAt: string | null;
  /** 'capture' (taken from a live session) or 'import:<file>'. */
  readonly source: string | null;
  /** the cookie NAMES the snapshot carries. never the values. */
  readonly cookies: readonly string[];
  /** 'live' when this profile is the one in the browser right now. */
  readonly state: string;
}

/** one account running as its own TAB inside the operator's window. */
export interface MuseTabRow {
  readonly profile: string;
  readonly viewerId: string | null;
  readonly expected: string | null;
  readonly alive: boolean;
  readonly targetId: string;
  readonly error: string | null;
}

/** a BLANK login tab the operator is signing an account in by hand. it has its
 * own browser context, so the next capture lifts that session out of it. */
export interface MuseBlankLogin {
  readonly pending: boolean;
  readonly targetId: string | null;
  readonly openedAt: string | null;
}

export interface MuseReport {
  readonly checkedAt: string;
  readonly helper: string;
  readonly store: string;
  readonly live: MuseLive;
  readonly counts: {
    readonly profiles: number;
    readonly signedIn: boolean;
    readonly parallel: number;
    readonly tabs: number;
  };
  readonly profiles: readonly MuseProfile[];
  /** windows that run a second account in its own browser context. */
  readonly parallel: readonly { profile: string; viewerId: string | null; targetId: string }[];
  /** accounts running as their own tab, held by the tab warden. */
  readonly tabs: readonly MuseTabRow[];
  /** a blank login tab waiting for the operator to sign an account in. */
  readonly blankLogin: MuseBlankLogin | null;
  /** where this report came from: the store's own files, or the helper process. */
  readonly via: 'store' | 'helper';
}

export interface MuseActionResult {
  readonly ok: boolean;
  readonly action: string;
  readonly profile: string | null;
  readonly viewerId: string | null;
  readonly message: string;
  /** what the tool reported as the expected identity, when it knew one. */
  readonly expectedViewerId: string | null;
  readonly live: MuseLive | null;
  /** whether the operator's Instagram/Facebook session was seeded into that tab.
   * null = the action does not seed anything. */
  readonly providerSeeded: boolean | null;
}

/** the helper's -Json payload, exactly as muse-account.ps1 writes it. */
interface HelperPayload {
  readonly [key: string]: unknown;
}

function resolveHelper(): string {
  const helper = process.env[MUSE_HELPER_ENV]?.trim() || null;
  if (!helper) {
    throw new MuseError(
      `${MUSE_HELPER_ENV} is not set in apps/api/.env, so there is no Muse helper to run`,
      `set it to muse.ai\\muse-account.ps1 (expanded, not %APPDATA%-style relative), then restart the api`,
    );
  }
  if (!existsSync(helper)) {
    throw new MuseError(
      `the Muse helper at ${helper} does not exist`,
      `fix ${MUSE_HELPER_ENV} in apps/api/.env; the api will not inline the switch logic`,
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
            new MuseError(
              `${SHELL} is not on PATH for the api, so ${what} cannot run`,
              `install PowerShell 7 (scoop install pwsh7) or set PATH for the api process`,
            ),
          );
          return;
        }
        if (failure?.killed) {
          reject(
            new MuseError(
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
            new MuseError(
              reason || `${what} printed no json${err ? ` (${err.message})` : ''}`,
              reason
                ? `the muse helper refused. run "pwsh -File ${helper} ${args.join(' ')}" by hand to see it yourself`
                : `run "pwsh -File ${helper} ${args.join(' ')}" by hand; stderr: (empty)`,
            ),
          );
          return;
        }
        try {
          resolve(JSON.parse(stdout.slice(start)) as HelperPayload);
        } catch (parseErr) {
          reject(
            new MuseError(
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
  throw new MuseError(
    `the helper reported ${field} as ${JSON.stringify(value)}`,
    'the helper must report every field as a string, a number or null',
  );
}

function asBoolean(value: unknown, field: string): boolean {
  if (typeof value === 'boolean') return value;
  if (value === null || value === undefined) return false;
  throw new MuseError(
    `the helper reported ${field} as ${JSON.stringify(value)}`,
    'the helper must report every flag as true or false',
  );
}

function asRecord(value: unknown, field: string): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  throw new MuseError(
    `the helper reported ${field} as ${JSON.stringify(value)}`,
    'status-all -Json must emit an object there',
  );
}

function asStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) {
    throw new MuseError(
      `the helper reported ${field} as ${JSON.stringify(value)}`,
      'status-all -Json must always emit an array there, even an empty one',
    );
  }
  return value.map((entry, i) => {
    if (typeof entry !== 'string') {
      throw new MuseError(
        `the helper reported ${field}[${i}] as ${JSON.stringify(entry)}`,
        'every entry must be a string',
      );
    }
    return entry;
  });
}

function buildReport(payload: HelperPayload, via: 'store' | 'helper'): MuseReport {
  if (payload['ok'] === undefined) {
    throw new MuseError(
      'the Muse helper answered without an ok field',
      'muse-account.ps1 status-all -Json must emit the whole report object',
    );
  }
  const live = asRecord(payload['live'], 'live');
  const counts = asRecord(payload['counts'], 'counts');
  const profilesRaw = payload['profiles'];
  if (!Array.isArray(profilesRaw)) {
    throw new MuseError(
      `the Muse helper reported profiles as ${JSON.stringify(profilesRaw)}`,
      'status-all -Json must always emit an array of profile rows, even an empty one',
    );
  }
  const parallelRaw = payload['parallel'] ?? [];
  const tabsRaw = payload['tabs'] ?? [];
  if (!Array.isArray(parallelRaw) || !Array.isArray(tabsRaw)) {
    throw new MuseError(
      'the Muse helper reported parallel/tabs in an unusable shape',
      'status-all -Json must emit arrays for parallel and tabs',
    );
  }

  const profiles: MuseProfile[] = profilesRaw.map((raw, i) => {
    const row = asRecord(raw, `profiles[${i}]`);
    const name = asString(row['name'], `profiles[${i}].name`);
    if (!name) {
      throw new MuseError(
        `the Muse helper reported profiles[${i}] without a name`,
        'a profile row without a name cannot be switched to',
      );
    }
    return {
      name,
      email: asString(row['email'], `profiles[${i}].email`) ?? name,
      viewerId: asString(row['viewerId'], `profiles[${i}].viewerId`),
      capturedAt: asString(row['capturedAt'], `profiles[${i}].capturedAt`),
      source: asString(row['source'], `profiles[${i}].source`),
      cookies: asStringArray(row['cookies'] ?? [], `profiles[${i}].cookies`),
      state: asString(row['state'], `profiles[${i}].state`) ?? 'stored',
    };
  });

  return {
    checkedAt: asString(payload['checkedAt'], 'checkedAt') ?? new Date().toISOString(),
    helper: asString(payload['helper'], 'helper') ?? '',
    store: asString(payload['store'], 'store') ?? '',
    live: {
      signedIn: asBoolean(live['signedIn'], 'live.signedIn'),
      viewerId: asString(live['viewerId'], 'live.viewerId'),
      profile: asString(live['profile'], 'live.profile'),
      at: asString(live['at'], 'live.at'),
    },
    counts: {
      profiles: typeof counts['profiles'] === 'number' ? counts['profiles'] : profiles.length,
      signedIn: asBoolean(counts['signedIn'], 'counts.signedIn'),
      parallel: typeof counts['parallel'] === 'number' ? counts['parallel'] : parallelRaw.length,
      tabs: typeof counts['tabs'] === 'number' ? counts['tabs'] : tabsRaw.length,
    },
    profiles,
    parallel: parallelRaw.map((raw, i) => {
      const row = asRecord(raw, `parallel[${i}]`);
      return {
        profile: asString(row['profile'], `parallel[${i}].profile`) ?? '',
        viewerId: asString(row['viewerId'], `parallel[${i}].viewerId`),
        targetId: asString(row['targetId'], `parallel[${i}].targetId`) ?? '',
      };
    }),
    tabs: tabsRaw.map((raw, i) => {
      const row = asRecord(raw, `tabs[${i}]`);
      return {
        profile: asString(row['profile'], `tabs[${i}].profile`) ?? '',
        viewerId: asString(row['viewerId'], `tabs[${i}].viewerId`),
        expected: asString(row['expected'], `tabs[${i}].expected`),
        alive: asBoolean(row['alive'], `tabs[${i}].alive`),
        targetId: asString(row['targetId'], `tabs[${i}].targetId`) ?? '',
        error: asString(row['error'], `tabs[${i}].error`),
      };
    }),
    blankLogin: parseBlankLogin(payload['blankLogin']),
    via,
  };
}

/** the blank login state, if the helper parked one. absent is a normal state. */
function parseBlankLogin(raw: unknown): MuseBlankLogin | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  return {
    pending: asBoolean(row['pending'], 'blankLogin.pending'),
    targetId: asString(row['targetId'], 'blankLogin.targetId'),
    openedAt: asString(row['openedAt'], 'blankLogin.openedAt'),
  };
}

/** where the store lives: %USERPROFILE%\.muse-accounts unless it is configured. */
function storeDir(): string {
  const configured = process.env[MUSE_STORE_ENV]?.trim();
  return configured && configured.length > 0 ? configured : join(homedir(), '.muse-accounts');
}

function readJsonFile(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * the pool + the tab state straight out of the store's PLAINTEXT files.
 *
 * the helper's status verb does the same reads - but it does them in a pwsh
 * process, and the panel polls every few seconds. reading the two files here
 * costs a file read instead of a process spawn, which is what makes an
 * instant panel possible without a dent in the machine.
 *
 * returns null when the store is not readable; the caller then runs the helper
 * and the report says which path answered.
 */
function readStoreDirect(): HelperPayload | null {
  const dir = storeDir();
  const index = readJsonFile(join(dir, 'index.json')) as Record<string, unknown> | null;
  if (!index) return null;
  const tabsDoc = readJsonFile(join(dir, 'tabs-status.json')) as Record<string, unknown> | null;
  const ctxDoc = readJsonFile(join(dir, 'contexts.json')) as Record<string, unknown> | null;
  const blankDoc = readJsonFile(join(dir, 'blank-login.json')) as Record<string, unknown> | null;

  const live = (index['live'] ?? null) as Record<string, unknown> | null;
  const liveViewer = live ? asString(live['viewer_id'], 'live.viewer_id') : null;
  const profilesRaw = (index['profiles'] as Record<string, unknown>[] | undefined) ?? [];
  const profiles = profilesRaw.map((row, i) => {
    const name = String(row['name'] ?? '');
    const viewerId = asString(row['viewerId'], `profiles[${i}].viewerId`);
    return {
      name,
      email: name,
      viewerId,
      capturedAt: asString(row['capturedAt'], `profiles[${i}].capturedAt`),
      source: asString(row['source'], `profiles[${i}].source`),
      cookies: asStringArray(row['cookies'] ?? [], `profiles[${i}].cookies`),
      state: liveViewer && viewerId === liveViewer ? 'live' : 'stored',
    };
  });
  const tabsRaw = (tabsDoc?.['tabs'] as Record<string, unknown>[] | undefined) ?? [];
  const tabs = tabsRaw.map((row, i) => ({
    profile: String(row['profile'] ?? ''),
    viewerId: asString(row['viewerId'], `tabs[${i}].viewerId`),
    expected: asString(row['expectedViewerId'], `tabs[${i}].expectedViewerId`),
    alive: asBoolean(row['alive'], `tabs[${i}].alive`),
    targetId: String(row['targetId'] ?? ''),
    error: asString(row['error'], `tabs[${i}].error`),
  }));
  const parallelRaw = (ctxDoc?.['contexts'] as Record<string, unknown>[] | undefined) ?? [];
  const parallel = parallelRaw.map((row, i) => ({
    profile: String(row['profile'] ?? ''),
    viewerId: asString(row['viewerId'], `parallel[${i}].viewerId`),
    targetId: String(row['targetId'] ?? ''),
  }));
  return {
    ok: true,
    checkedAt: new Date().toISOString(),
    helper: process.env[MUSE_HELPER_ENV]?.trim() ?? '',
    store: dir,
    live: {
      signedIn: Boolean(liveViewer),
      viewerId: liveViewer,
      profile: live ? asString(live['name'], 'live.name') : null,
      at: live ? asString(live['at'], 'live.at') : null,
    },
    counts: {
      profiles: profiles.length,
      signedIn: Boolean(liveViewer),
      parallel: parallel.length,
      tabs: tabs.length,
    },
    profiles,
    parallel,
    tabs,
    blankLogin: blankDoc
      ? {
          pending: true,
          targetId: asString(blankDoc['targetId'], 'blankLogin.targetId'),
          openedAt: asString(blankDoc['at'], 'blankLogin.openedAt'),
        }
      : null,
  } as unknown as HelperPayload;
}

let statusCache: { at: number; report: MuseReport } | null = null;
let statusInflight: Promise<MuseReport> | null = null;

/** one read shared by the health probe and the panel poll: whoever asks first
 * pays for the helper process, the rest await the same promise. a failure is
 * never cached.
 *
 * the fast path reads the store's own files (no process spawn). when they are
 * not readable the helper answers instead - and the report says which path it
 * was, so a panel on the slow path is never mistaken for a fresh one. */
export async function readMuse(fresh = false): Promise<MuseReport> {
  const load = async (): Promise<MuseReport> => {
    const direct = readStoreDirect();
    if (direct) {
      const report = buildReport(direct, 'store');
      statusCache = { at: Date.now(), report };
      return report;
    }
    const payload = await runHelper(['status-all', '-Json'], STATUS_TIMEOUT_MS, 'muse-account.ps1 status-all');
    const report = buildReport(payload, 'helper');
    statusCache = { at: Date.now(), report };
    return report;
  };

  if (!fresh && statusCache) {
    if (Date.now() - statusCache.at >= STATUS_TTL_MS && !statusInflight) {
      statusInflight = load().finally(() => {
        statusInflight = null;
      });
      return statusInflight;
    }
    if (statusCache && Date.now() - statusCache.at < STATUS_TTL_MS) return statusCache.report;
    if (statusInflight) return statusInflight;
  }

  const inflight = load().finally(() => {
    statusInflight = null;
  });
  statusInflight = inflight;
  return inflight;
}

/**
 * NORMAL state: the helper answered, the panel carries the verdict. the only
 * thing that turns the dot red is a helper that cannot run.
 *
 * "no snapshot on this machine" is a normal state: the pool is empty until an
 * account is captured, and that is not a fault.
 */
export function museDetail(report: MuseReport): string {
  const parts: string[] = [];
  if (report.counts.profiles === 0) {
    parts.push('no captured account yet');
  } else {
    parts.push(`${report.counts.profiles} captured account(s)`);
  }
  if (report.live.signedIn) {
    parts.push(`live: ${report.live.profile ?? 'a session with no captured profile'} (viewer ${report.live.viewerId ?? 'unknown'})`);
  } else {
    parts.push('no live session recorded');
  }
  return parts.join('; ');
}

function normalizedName(value: string | undefined, what: string): string {
  const name = value?.trim();
  if (!name) {
    throw new MuseError(`${what} needs an account name`, 'send the profile name as the account field');
  }
  return name;
}

function actionResult(payload: HelperPayload, action: string, profile: string | null): MuseActionResult {
  const liveRaw = payload['live'];
  let live: MuseLive | null = null;
  if (liveRaw && typeof liveRaw === 'object' && !Array.isArray(liveRaw)) {
    const row = liveRaw as Record<string, unknown>;
    const viewerId = asString(row['viewer_id'], 'live.viewer_id');
    // the tool's live block carries the viewer id, not a separate flag: a live
    // session IS an id we can name.
    live = {
      signedIn: viewerId !== null,
      viewerId,
      profile: asString(row['name'], 'live.name'),
      at: asString(row['at'], 'live.at'),
    };
  }
  const seededRaw = payload['providerSeeded'];
  const providerSeeded = seededRaw === true ? true : seededRaw === false ? false : null;
  const message = asString(payload['message'], 'message') ?? '';
  const providerMessage = asString(payload['providerMessage'], 'providerMessage');
  return {
    ok: payload['ok'] === true,
    action,
    profile: asString(payload['profile'], 'profile') ?? profile,
    viewerId: asString(payload['viewerId'], 'viewerId'),
    message: providerMessage ? `${message} | ${providerMessage}` : message,
    expectedViewerId: asString(payload['expectedViewerId'], 'expectedViewerId'),
    live,
    providerSeeded,
  };
}

/** become that account: inject the stored cookies into the real Edge tab over
 * CDP, reload, and verify the identity changed. one action at a time -- two
 * switches against one session is how the wrong account ends up installed. */
export async function switchAccount(name: string | undefined): Promise<MuseActionResult> {
  const profile = normalizedName(name, 'switching Muse accounts');
  const payload = await runHelper(['use', profile, '-Json'], ACTION_TIMEOUT_MS, `muse-account.ps1 use ${profile}`);
  return actionResult(payload, 'switch', profile);
}

/** snapshot the account that is logged in right now, so it can be switched back
 * to later. needs the real browser: the cookies come from its jar. */
export async function captureAccount(name: string | undefined): Promise<MuseActionResult> {
  const profile = normalizedName(name, 'capturing a Muse account');
  const payload = await runHelper(['capture', '-Name', profile, '-Json'], ACTION_TIMEOUT_MS, `muse-account.ps1 capture ${profile}`);
  return actionResult(payload, 'capture', profile);
}

/** drop a stored snapshot. the file is deleted, so this is the one destructive
 * verb here -- the panel asks for the name out loud before sending it. */
export async function forgetAccount(name: string | undefined): Promise<MuseActionResult> {
  const profile = normalizedName(name, 'forgetting a Muse account');
  const payload = await runHelper(['forget', profile, '-Json'], ACTION_TIMEOUT_MS, `muse-account.ps1 forget ${profile}`);
  return actionResult(payload, 'forget', profile);
}

/** open that account as its own TAB in the operator's own window.
 *
 * The tab warden holds a per-tab cookie rewrite for it, so the tab's requests -- and
 * therefore the token it fetches for its agent connection -- belong to that account,
 * while the profile's shared jar stays untouched. The warden has to be running; the
 * helper says so loudly when it is not. */
export async function openTab(name: string | undefined): Promise<MuseActionResult> {
  const profile = normalizedName(name, 'opening a Muse account as a tab');
  const payload = await runHelper(['tab', profile, '-Json'], ACTION_TIMEOUT_MS, `muse-account.ps1 tab ${profile}`);
  return actionResult(payload, 'tab', profile);
}

/** close that account's tab and release the rewrite. */
export async function closeTab(name: string | undefined): Promise<MuseActionResult> {
  const profile = normalizedName(name, 'closing a Muse account tab');
  const payload = await runHelper(['untab', profile, '-Json'], ACTION_TIMEOUT_MS, `muse-account.ps1 untab ${profile}`);
  return actionResult(payload, 'untab', profile);
}

/** open a BLANK Muse login tab for the operator to sign an account in BY HAND.
 *
 * the tab lives in its own browser context, so its cookie jar is EMPTY and the
 * login screen always shows -- the shared jar may already hold another account.
 * the next `capture` lifts that session out of this context. */
export async function openBlankLogin(): Promise<MuseActionResult> {
  const payload = await runHelper(['blank', '-Json'], ACTION_TIMEOUT_MS, 'muse-account.ps1 blank');
  return actionResult(payload, 'blank', null);
}

/**
 * rename a stored account.
 *
 * A LABEL IS OPERATOR-CHOSEN, so it can be wrong: the account was captured under
 * whatever name was typed at the time, and the ground truth for a signed-in
 * session is the address the app renders. A rename fixes the label without
 * touching the session -- the same cookie set, the same viewer id.
 *
 * It is not a text edit: the snapshot file stem IS the label, and the index and
 * the tab registry name the account too. The helper does that surgery (decrypt,
 * re-encrypt under the new stem, re-point the registries, park the old blob in
 * `forgotten\`), so the pool cannot end up with a name the snapshot does not have.
 *
 * It needs no browser: the warden re-attaches a tab whose profile name changed
 * on its own, and it finds the new snapshot file because the helper writes it
 * before it re-points the registry.
 */
export async function relabelAccount(
  name: string | undefined,
  newName: string | undefined,
): Promise<MuseActionResult> {
  const profile = normalizedName(name, 'renaming a Muse account');
  const target = newName?.trim();
  if (!target) {
    throw new MuseError(
      'renaming a Muse account needs the new label',
      'send it as the newName field: {"email":"<current label>","newName":"<new label>"}',
    );
  }
  const payload = await runHelper(
    ['relabel', profile, '-NewName', target, '-Json'],
    ACTION_TIMEOUT_MS,
    `muse-account.ps1 relabel ${profile}`,
  );
  return actionResult(payload, 'relabel', profile);
}
