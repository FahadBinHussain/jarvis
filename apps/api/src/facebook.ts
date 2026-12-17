import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Facebook multi-account, through the facebook helper.
 *
 * A facebook web session IS its cookie set: c_user / xs / datr plus the rest
 * of the .facebook.com jar. The loaded facebook.com page itself proves which
 * account those cookies belong to (its rendered user id / profile link), and
 * only a logout ends a session. So an account can be captured once and replayed
 * later -- a switch is a cookie replay over CDP, with no logout, no password
 * and no vault round-trip. The "See all profiles" panel does not respond to
 * automation at all, which is why the replay exists.
 *
 * All of that belongs to the helper named by SECTION_FACEBOOK_HELPER
 * (facebook.com\facebook-account.ps1 in this repo -- NOT a mainframe helper).
 * The api does exactly two things, same as the muse transport it mirrors:
 *  - run `status-all -Json` and render what the helper says;
 *  - run `use` / `capture` / `forget` / `tab` / `untab` / `open` / `close` /
 *    `relabel` / `blank` when a button is pressed.
 *
 * TAB vs WINDOW: a managed TAB (`tab` / `untab`) lives in the main window --
 * the facebook tab warden rewrites that tab's Cookie header per request, so
 * the tab IS that account while the main tab keeps the shared jar. a WINDOW
 * (`open` / `close`) is a separate browser context with its own cookie jar,
 * and a context always gets its own window. same naming as the muse pool:
 * tab = warden, open = window.
 *
 * WHY THE STATUS READ IS CHEAP: the helper's status verb does not touch the
 * browser. it reads the plaintext metadata index that sits beside the
 * DPAPI-encrypted snapshots (name, c_user, capture time, cookie NAMES -- no
 * cookie value ever leaves the store). that keeps the panel's poll free.
 *
 * WHAT THIS IS NOT: a replay does not move one account's anything to the
 * other -- it makes the browser session BE the other account, exactly like
 * moving a sign-in file makes an app be the other account.
 */

export const FACEBOOK_HELPER_ENV = 'SECTION_FACEBOOK_HELPER';

/**
 * the snapshot store the helper reads: %USERPROFILE%\.facebook-accounts by
 * default. its PLAINTEXT files (index.json) are what the panel polls for, and
 * reading them here costs a file read instead of a pwsh spawn.
 */
export const FACEBOOK_STORE_ENV = 'SECTION_FACEBOOK_STORE';

const SHELL = 'pwsh';
/** status-all reads one json file, so it is cheap enough to ride the poll. */
const STATUS_TIMEOUT_MS = 20_000;
/** a switch drives the real browser: inject cookies, reload, verify. */
const ACTION_TIMEOUT_MS = 240_000;
/** the direct store read is a file read - it can be fresh every time. */
const STATUS_TTL_MS = 2_000;

export class FacebookError extends Error {
  constructor(
    message: string,
    readonly hint: string,
  ) {
    super(message);
  }
}

export interface FacebookLive {
  /** a session is live in the browser right now (as far as the last run knew). */
  readonly signedIn: boolean;
  readonly cUser: string | null;
  /** the stored profile whose c_user is the live one. */
  readonly profile: string | null;
  /** when that was observed. */
  readonly at: string | null;
}

export interface FacebookProfile {
  /** the account name the snapshot was captured under (a display name, in practice). */
  readonly name: string;
  readonly cUser: string | null;
  readonly capturedAt: string | null;
  /** 'capture' (taken from a live session). */
  readonly source: string | null;
  /** the cookie NAMES the snapshot carries. never the values. */
  readonly cookies: readonly string[];
  /** 'live' when this profile is the one in the browser right now. */
  readonly state: string;
}

/** one account running as its own TAB inside the operator's window. the tab
 * warden rewrites that tab's cookies per request, so the tab stays that
 * account even after a reload. */
export interface FacebookTabRow {
  readonly profile: string;
  readonly cUser: string | null;
  readonly expected: string | null;
  readonly alive: boolean;
  readonly targetId: string;
  readonly error: string | null;
}

/** a BLANK login tab the operator is signing an account in by hand. it has its
 * own browser context, so the next capture lifts that session out of it. */
export interface FacebookBlankLogin {
  readonly pending: boolean;
  readonly targetId: string | null;
  readonly openedAt: string | null;
}

export interface FacebookReport {
  readonly checkedAt: string;
  readonly helper: string;
  readonly store: string;
  readonly live: FacebookLive;
  readonly counts: {
    readonly profiles: number;
    readonly signedIn: boolean;
    readonly parallel: number;
    readonly tabs: number;
  };
  readonly profiles: readonly FacebookProfile[];
  /** accounts running in their own WINDOW, each in its own browser context. */
  readonly parallel: readonly { profile: string; cUser: string | null; targetId: string }[];
  /** accounts running as their own TAB in the main window (the warden's tabs). */
  readonly tabs: readonly FacebookTabRow[];
  /** a blank login tab waiting for the operator to sign an account in. */
  readonly blankLogin: FacebookBlankLogin | null;
  /** where this report came from: the store's own files, or the helper process. */
  readonly via: 'store' | 'helper';
}

export interface FacebookActionResult {
  readonly ok: boolean;
  readonly action: string;
  readonly profile: string | null;
  readonly cUser: string | null;
  readonly message: string;
  /** what the tool reported as the expected identity, when it knew one. */
  readonly expectedCUser: string | null;
  readonly live: FacebookLive | null;
}

/** the helper's -Json payload, exactly as facebook-account.ps1 writes it. */
interface HelperPayload {
  readonly [key: string]: unknown;
}

function resolveHelper(): string {
  const helper = process.env[FACEBOOK_HELPER_ENV]?.trim() || null;
  if (!helper) {
    throw new FacebookError(
      `${FACEBOOK_HELPER_ENV} is not set in apps/api/.env, so there is no facebook helper to run`,
      `set it to facebook.com\\facebook-account.ps1 (expanded, not %APPDATA%-style relative), then restart the api`,
    );
  }
  if (!existsSync(helper)) {
    throw new FacebookError(
      `the facebook helper at ${helper} does not exist`,
      `fix ${FACEBOOK_HELPER_ENV} in apps/api/.env; the api will not inline the switch logic`,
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
            new FacebookError(
              `${SHELL} is not on PATH for the api, so ${what} cannot run`,
              `install PowerShell 7 (scoop install pwsh7) or set PATH for the api process`,
            ),
          );
          return;
        }
        if (failure?.killed) {
          reject(
            new FacebookError(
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
            new FacebookError(
              reason || `${what} printed no json${err ? ` (${err.message})` : ''}`,
              reason
                ? `the facebook helper refused. run "pwsh -File ${helper} ${args.join(' ')}" by hand to see it yourself`
                : `run "pwsh -File ${helper} ${args.join(' ')}" by hand; stderr: (empty)`,
            ),
          );
          return;
        }
        try {
          resolve(JSON.parse(stdout.slice(start)) as HelperPayload);
        } catch (parseErr) {
          reject(
            new FacebookError(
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
  throw new FacebookError(
    `the helper reported ${field} as ${JSON.stringify(value)}`,
    'the helper must report every field as a string, a number or null',
  );
}

function asBoolean(value: unknown, field: string): boolean {
  if (typeof value === 'boolean') return value;
  if (value === null || value === undefined) return false;
  throw new FacebookError(
    `the helper reported ${field} as ${JSON.stringify(value)}`,
    'the helper must report every flag as true or false',
  );
}

function asRecord(value: unknown, field: string): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  throw new FacebookError(
    `the helper reported ${field} as ${JSON.stringify(value)}`,
    'status-all -Json must emit an object there',
  );
}

function asStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) {
    throw new FacebookError(
      `the helper reported ${field} as ${JSON.stringify(value)}`,
      'status-all -Json must always emit an array there, even an empty one',
    );
  }
  return value.map((entry, i) => {
    if (typeof entry !== 'string') {
      throw new FacebookError(
        `the helper reported ${field}[${i}] as ${JSON.stringify(entry)}`,
        'every entry must be a string',
      );
    }
    return entry;
  });
}

function buildReport(payload: HelperPayload, via: 'store' | 'helper'): FacebookReport {
  if (payload['ok'] === undefined) {
    throw new FacebookError(
      'the facebook helper answered without an ok field',
      'facebook-account.ps1 status-all -Json must emit the whole report object',
    );
  }
  const live = asRecord(payload['live'], 'live');
  const counts = asRecord(payload['counts'], 'counts');
  const profilesRaw = payload['profiles'];
  if (!Array.isArray(profilesRaw)) {
    throw new FacebookError(
      `the facebook helper reported profiles as ${JSON.stringify(profilesRaw)}`,
      'status-all -Json must always emit an array of profile rows, even an empty one',
    );
  }
  const parallelRaw = payload['parallel'] ?? [];
  if (!Array.isArray(parallelRaw)) {
    throw new FacebookError(
      'the facebook helper reported parallel in an unusable shape',
      'status-all -Json must emit an array for parallel',
    );
  }
  const tabsRaw = payload['tabs'] ?? [];
  if (!Array.isArray(tabsRaw)) {
    throw new FacebookError(
      'the facebook helper reported tabs in an unusable shape',
      'status-all -Json must emit an array for tabs',
    );
  }

  const profiles: FacebookProfile[] = profilesRaw.map((raw, i) => {
    const row = asRecord(raw, `profiles[${i}]`);
    const name = asString(row['name'], `profiles[${i}].name`);
    if (!name) {
      throw new FacebookError(
        `the facebook helper reported profiles[${i}] without a name`,
        'a profile row without a name cannot be switched to',
      );
    }
    return {
      name,
      cUser: asString(row['cUser'], `profiles[${i}].cUser`),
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
      cUser: asString(live['cUser'], 'live.cUser'),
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
        cUser: asString(row['cUser'], `parallel[${i}].cUser`),
        targetId: asString(row['targetId'], `parallel[${i}].targetId`) ?? '',
      };
    }),
    tabs: tabsRaw.map((raw, i) => {
      const row = asRecord(raw, `tabs[${i}]`);
      return {
        profile: asString(row['profile'], `tabs[${i}].profile`) ?? '',
        cUser: asString(row['cUser'], `tabs[${i}].cUser`),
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
function parseBlankLogin(raw: unknown): FacebookBlankLogin | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  return {
    pending: asBoolean(row['pending'], 'blankLogin.pending'),
    targetId: asString(row['targetId'], 'blankLogin.targetId'),
    openedAt: asString(row['openedAt'], 'blankLogin.openedAt'),
  };
}

/** where the store lives: %USERPROFILE%\.facebook-accounts unless configured. */
function storeDir(): string {
  const configured = process.env[FACEBOOK_STORE_ENV]?.trim();
  return configured && configured.length > 0 ? configured : join(homedir(), '.facebook-accounts');
}

function readJsonFile(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * the pool straight out of the store's PLAINTEXT files.
 *
 * the helper's status verb does the same reads - but it does them in a pwsh
 * process, and the panel polls every few seconds. reading the files here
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
  const ctxDoc = readJsonFile(join(dir, 'contexts.json')) as Record<string, unknown> | null;
  const tabsStatusDoc = readJsonFile(join(dir, 'tabs-status.json')) as Record<string, unknown> | null;
  const blankDoc = readJsonFile(join(dir, 'blank-login.json')) as Record<string, unknown> | null;

  const live = (index['live'] ?? null) as Record<string, unknown> | null;
  const liveCUser = live ? asString(live['cUser'], 'live.cUser') : null;
  const profilesRaw = (index['profiles'] as Record<string, unknown>[] | undefined) ?? [];
  const profiles = profilesRaw.map((row, i) => {
    const name = String(row['name'] ?? '');
    const cUser = asString(row['cUser'], `profiles[${i}].cUser`);
    return {
      name,
      cUser,
      capturedAt: asString(row['capturedAt'], `profiles[${i}].capturedAt`),
      source: asString(row['source'], `profiles[${i}].source`),
      cookies: asStringArray(row['cookies'] ?? [], `profiles[${i}].cookies`),
      state: liveCUser && cUser === liveCUser ? 'live' : 'stored',
    };
  });
  const parallelRaw = (ctxDoc?.['contexts'] as Record<string, unknown>[] | undefined) ?? [];
  const parallel = parallelRaw.map((row, i) => ({
    profile: String(row['profile'] ?? ''),
    cUser: asString(row['cUser'], `parallel[${i}].cUser`),
    targetId: String(row['targetId'] ?? ''),
  }));
  const tabsRaw = (tabsStatusDoc?.['tabs'] as Record<string, unknown>[] | undefined) ?? [];
  const tabs = tabsRaw.map((row, i) => ({
    profile: String(row['profile'] ?? ''),
    cUser: asString(row['cUser'], `tabs[${i}].cUser`),
    expected: asString(row['expectedCUser'], `tabs[${i}].expectedCUser`),
    alive: asBoolean(row['alive'], `tabs[${i}].alive`),
    targetId: String(row['targetId'] ?? ''),
    error: asString(row['error'], `tabs[${i}].error`),
  }));
  return {
    ok: true,
    checkedAt: new Date().toISOString(),
    helper: process.env[FACEBOOK_HELPER_ENV]?.trim() ?? '',
    store: dir,
    live: {
      signedIn: Boolean(liveCUser),
      cUser: liveCUser,
      profile: live ? asString(live['name'], 'live.name') : null,
      at: live ? asString(live['at'], 'live.at') : null,
    },
    counts: {
      profiles: profiles.length,
      signedIn: Boolean(liveCUser),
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

let statusCache: { at: number; report: FacebookReport } | null = null;
let statusInflight: Promise<FacebookReport> | null = null;

/** one read shared by the health probe and the panel poll: whoever asks first
 * pays for the helper process, the rest await the same promise. a failure is
 * never cached.
 *
 * the fast path reads the store's own files (no process spawn). when they are
 * not readable the helper answers instead - and the report says which path it
 * was, so a panel on the slow path is never mistaken for a fresh one. */
export async function readFacebook(fresh = false): Promise<FacebookReport> {
  const load = async (): Promise<FacebookReport> => {
    const direct = readStoreDirect();
    if (direct) {
      const report = buildReport(direct, 'store');
      statusCache = { at: Date.now(), report };
      return report;
    }
    const payload = await runHelper(['status-all', '-Json'], STATUS_TIMEOUT_MS, 'facebook-account.ps1 status-all');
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
export function facebookDetail(report: FacebookReport): string {
  const parts: string[] = [];
  if (report.counts.profiles === 0) {
    parts.push('no captured account yet');
  } else {
    parts.push(`${report.counts.profiles} captured account(s)`);
  }
  if (report.live.signedIn) {
    parts.push(`live: ${report.live.profile ?? 'a session with no captured profile'} (c_user ${report.live.cUser ?? 'unknown'})`);
  } else {
    parts.push('no live session recorded');
  }
  return parts.join('; ');
}

function normalizedName(value: string | undefined, what: string): string {
  const name = value?.trim();
  if (!name) {
    throw new FacebookError(`${what} needs an account name`, 'send the profile name as the account field');
  }
  return name;
}

function actionResult(payload: HelperPayload, action: string, profile: string | null): FacebookActionResult {
  const liveRaw = payload['live'];
  let live: FacebookLive | null = null;
  if (liveRaw && typeof liveRaw === 'object' && !Array.isArray(liveRaw)) {
    const row = liveRaw as Record<string, unknown>;
    const cUser = asString(row['cUser'], 'live.cUser');
    // the tool's live block carries the c_user, not a separate flag: a live
    // session IS an id we can name.
    live = {
      signedIn: cUser !== null,
      cUser,
      profile: asString(row['name'], 'live.name'),
      at: asString(row['at'], 'live.at'),
    };
  }
  return {
    ok: payload['ok'] === true,
    action,
    profile: asString(payload['profile'], 'profile') ?? profile,
    cUser: asString(payload['cUser'], 'cUser'),
    message: asString(payload['message'], 'message') ?? '',
    expectedCUser: asString(payload['expectedCUser'], 'expectedCUser'),
    live,
  };
}

/** become that account: inject the stored cookies into the real Edge tab over
 * CDP, reload, and verify the loaded page proves it is that account. one
 * action at a time -- two switches against one session is how the wrong
 * account ends up installed. */
export async function switchAccount(name: string | undefined): Promise<FacebookActionResult> {
  const profile = normalizedName(name, 'switching facebook accounts');
  const payload = await runHelper(['use', profile, '-Json'], ACTION_TIMEOUT_MS, `facebook-account.ps1 use ${profile}`);
  return actionResult(payload, 'switch', profile);
}

/** snapshot the account that is logged in right now, so it can be switched back
 * to later. needs the real browser: the cookies come from its jar. */
export async function captureAccount(name: string | undefined): Promise<FacebookActionResult> {
  const profile = normalizedName(name, 'capturing a facebook account');
  const payload = await runHelper(['capture', '-Name', profile, '-Json'], ACTION_TIMEOUT_MS, `facebook-account.ps1 capture ${profile}`);
  return actionResult(payload, 'capture', profile);
}

/** drop a stored snapshot. the file is moved aside, so this is the one
 * destructive verb here -- the panel asks for the name out loud before
 * sending it. */
export async function forgetAccount(name: string | undefined): Promise<FacebookActionResult> {
  const profile = normalizedName(name, 'forgetting a facebook account');
  const payload = await runHelper(['forget', profile, '-Json'], ACTION_TIMEOUT_MS, `facebook-account.ps1 forget ${profile}`);
  return actionResult(payload, 'forget', profile);
}

/** run that account in its OWN TAB in the main window, at the same time as the
 * main one.
 *
 * The tab lives in the DEFAULT browser context -- no new context, so it lands
 * as a tab beside the others -- and the facebook tab warden rewrites that
 * tab's Cookie header per request, so the tab IS that account while the main
 * tab keeps the shared jar. The warden proves the tab's identity server-side
 * through the rewritten session; a tab that would not prove it is closed
 * again instead of left showing the wrong account. A dead warden is a loud
 * failure: `tab` never opens a tab without the rewrite. */
export async function openTab(name: string | undefined): Promise<FacebookActionResult> {
  const profile = normalizedName(name, 'opening a facebook account in its own tab');
  const payload = await runHelper(['tab', profile, '-Json'], ACTION_TIMEOUT_MS, `facebook-account.ps1 tab ${profile}`);
  return actionResult(payload, 'tab', profile);
}

/** close that account's own tab and release its cookie rewrite. the snapshot
 * stays stored, so the account can be opened again with one click. */
export async function closeTab(name: string | undefined): Promise<FacebookActionResult> {
  const profile = normalizedName(name, 'closing a facebook account tab');
  const payload = await runHelper(['untab', profile, '-Json'], ACTION_TIMEOUT_MS, `facebook-account.ps1 untab ${profile}`);
  return actionResult(payload, 'untab', profile);
}

/** run that account in its OWN WINDOW, at the same time as the main one.
 *
 * The window lives in a fresh browser context with its own cookie jar, so the
 * main facebook tab is never touched and the accounts keep running side by
 * side. A context always gets its own window, which is why this is the window
 * option and `openTab` is the tab. The helper installs the snapshot's cookies
 * in that context and verifies the loaded page proves it is that account,
 * server-side -- a window that would not prove its identity is closed again
 * instead of left half logged in. */
export async function openWindow(name: string | undefined): Promise<FacebookActionResult> {
  const profile = normalizedName(name, 'opening a facebook account in its own window');
  const payload = await runHelper(['open', profile, '-Json'], ACTION_TIMEOUT_MS, `facebook-account.ps1 open ${profile}`);
  return actionResult(payload, 'open', profile);
}

/** close that account's own window and dispose its browser context. the snapshot
 * stays stored, so the account can be opened again with one click. */
export async function closeWindow(name: string | undefined): Promise<FacebookActionResult> {
  const profile = normalizedName(name, 'closing a facebook account window');
  const payload = await runHelper(['close', profile, '-Json'], ACTION_TIMEOUT_MS, `facebook-account.ps1 close ${profile}`);
  return actionResult(payload, 'close', profile);
}

/**
 * rename a stored account.
 *
 * A LABEL IS OPERATOR-CHOSEN, so it can be wrong: the account was captured under
 * whatever name was typed at the time, and the ground truth for a signed-in
 * session is the name facebook renders. A rename fixes the label without
 * touching the session -- the same cookie set, the same c_user.
 *
 * It is not a text edit: the snapshot file stem IS the label, and the index,
 * the context registry and the tabs registry name the account too. The helper
 * does that surgery (decrypt, re-encrypt under the new stem, re-point the
 * registries, park the old blob in `forgotten\`), so the pool cannot end up
 * with a name the snapshot does not have.
 *
 * It needs no browser: a parallel window running that account keeps running --
 * it holds the cookies, not the label -- and a managed tab keeps running too,
 * because the warden re-reads the re-pointed tabs.json every second.
 */
export async function relabelAccount(
  name: string | undefined,
  newName: string | undefined,
): Promise<FacebookActionResult> {
  const profile = normalizedName(name, 'renaming a facebook account');
  const target = newName?.trim();
  if (!target) {
    throw new FacebookError(
      'renaming a facebook account needs the new label',
      'send it as the newName field: {"email":"<current label>","newName":"<new label>"}',
    );
  }
  const payload = await runHelper(
    ['relabel', profile, '-NewName', target, '-Json'],
    ACTION_TIMEOUT_MS,
    `facebook-account.ps1 relabel ${profile}`,
  );
  return actionResult(payload, 'relabel', profile);
}

/** open a BLANK facebook login tab for the operator to sign an account in BY HAND.
 *
 * the tab lives in its own browser context, so its cookie jar is EMPTY and the
 * login screen always shows -- the shared jar may already hold another account.
 * the next `capture` lifts that session out of this context. */
export async function openBlankLogin(): Promise<FacebookActionResult> {
  const payload = await runHelper(['blank', '-Json'], ACTION_TIMEOUT_MS, 'facebook-account.ps1 blank');
  return actionResult(payload, 'blank', null);
}
