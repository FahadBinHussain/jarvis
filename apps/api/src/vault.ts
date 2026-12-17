import { execFile, spawn } from 'node:child_process';
import { existsSync, openSync, closeSync } from 'node:fs';
import { appendFile, mkdir, open, readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDevice } from './devices.js';
import { runPowerShell } from './device-ssh.js';

/**
 * Bitwarden CLI lock state.
 *
 * The vault has no address, so there is nothing to probe: the api asks the cli
 * itself (`bw status`) and reports what it says. Two things make that answer
 * useful rather than decorative:
 *
 *  - `bw status` without a session ALWAYS says "locked", even while a session
 *    key sits on disk. so the collector replays what
 *    `bitwarden.com\get-session.ps1` does: read the session key, honour its
 *    GRANTED ttl (the `session.ttl` file - 720 for a 12-hour approval, 60
 *    minutes by default), and only then ask `bw status --session <key>`. that
 *    is the difference between "locked" and "usable right now".
 *  - the cli keeps no history of its own, so the api keeps the transition log.
 *    it appends one line per observed state CHANGE (never per poll), which is
 *    what makes "when did it last lock" answerable at all. each line carries
 *    the grant and the window (how long the vault stayed unlocked), and a lock
 *    is only called "manual" when something actually proved a human did it.
 *
 * Same two rules as the other collectors: a missing env var is named, never
 * guessed around; a file that exists but cannot be read is a FAILURE, not an
 * absent condition.
 */

export const VAULT_SESSION_ENV = 'SECTION_VAULT_SESSION';
export const VAULT_STATE_ENV = 'SECTION_VAULT_STATE';

/** the shell that runs the approval helper. hidden: this flow is driven from
 *  the phone, so a console window would be noise on the desktop. */
const SHELL = 'pwsh';

/**
 * The DEFAULT grant: 60 minutes.
 *
 * The grant that actually applies is the one in `session.ttl` next to the key
 * (720 = a 12-hour phone approval). Every helper reads it from that file -
 * get-session.ps1, unlock.ps1, sync-if-stale.ps1, mainframe\vault-secret.psm1 -
 * and this api does the same, so "expired" means "past the grant", not "past
 * an hour".
 */
const DEFAULT_SESSION_TTL_MINUTES = 60;
const SESSION_TTL_MS = DEFAULT_SESSION_TTL_MINUTES * 60 * 1000;

/**
 * Per-`bw` budget. `bw.exe` is a 127 mb single-file binary: warm it answers in
 * ~2.8 s (`status`) / ~1.7 s (`--version`), but a COLD start -- the first one
 * after a reboot, or the first one after windows dropped those pages from the
 * standby cache -- is several times that, and 8 s killed it on exactly those
 * starts. that is the bug behind "the vault tab is red right after i restart":
 * the watchdog had the api up 52 s after boot, the first probe hit a cold
 * binary, `execFile` killed it at 8 s, and the tab painted the timeout.
 *
 * 12 s because the shell's own fetch budget is 15 s (apps/web/src/api.ts) and a
 * probe must finish inside it -- with the version cached below, a probe is ONE
 * spawn, so 12 s is the whole worst case, not half of it.
 */
const BW_TIMEOUT_MS = 25_000;
const VAULT_CACHE_TTL_MS = 20_000;
/** how many transitions the panel shows. the file itself is never truncated. */
const HISTORY_LIMIT = 60;

const BW = process.platform === 'win32' ? 'bw.exe' : 'bw';

export class VaultError extends Error {
  constructor(
    message: string,
    readonly hint: string,
  ) {
    super(message);
  }
}

export type VaultState = 'unlocked' | 'locked' | 'unauthenticated';

export interface VaultTransition {
  readonly at: string;
  readonly from: VaultState | 'unknown';
  readonly to: VaultState;
  readonly agent?: string | null;
  readonly model?: string | null;
  readonly context?: string | null;
  readonly host?: string | null;
  /** the grant the unlock was given, in minutes (unlock rows). null = unknown
   *  (rows written before this field existed). */
  readonly ttlMinutes?: number | null;
  /** how long the vault actually stayed unlocked (lock rows). */
  readonly unlockedForSeconds?: number | null;
  /** the lock happened before the granted ttl ran out. null = not judged. */
  readonly expiredEarly?: boolean | null;
}

/** the grant + the window, for one history row. */
export interface TransitionFacts {
  readonly ttlMinutes?: number | null;
  readonly unlockedForSeconds?: number | null;
  readonly expiredEarly?: boolean | null;
}

export interface TransitionIdentity {
  readonly agent?: string | null;
  readonly model?: string | null;
  readonly context?: string | null;
  readonly host?: string | null;
}

export interface VaultAccount {
  readonly email: string | null;
  readonly server: string | null;
  readonly userId: string | null;
  readonly lastSync: string | null;
  readonly lastSyncAgeSeconds: number | null;
}

export interface VaultSession {
  readonly file: string | null;
  readonly present: boolean;
  readonly ageSeconds: number | null;
  /** seconds until the granted ttl drops the key. negative = expired. */
  readonly expiresInSeconds: number | null;
  readonly expired: boolean;
  /** the granted ttl in minutes, read from the `session.ttl` file next to the
   *  key. null = no ttl file on disk (the 60-minute default applies). the ttl
   *  file can outlive the key, and that is the fingerprint of a helper that
   *  purged the key on its own (see resolveTransitionIdentity). */
  readonly ttlMinutes: number | null;
  /** set when the session file itself could not be used; the state below is
   *  then read from a plain `bw status` and is therefore the weaker answer. */
  readonly error: string | null;
}

export interface VaultReport {
  readonly state: VaultState;
  readonly detail: string;
  readonly account: VaultAccount;
  readonly session: VaultSession;
  readonly cli: { readonly version: string | null };
  readonly history: readonly VaultTransition[];
  readonly historyFile: string | null;
  readonly historyError: string | null;
  /** the in-flight (or last) phone-approval request, null when none was ever
   *  made on this machine. the panel shows its code and phase. */
  readonly request: UnlockRequestState | null;
}

/** what vault-unlock.ps1 writes while it runs. phases, in order:
 *  requesting -> sent -> waiting -> unlocking -> unlocked, or timeout/failed. */
export interface UnlockRequestState {
  readonly phase: string;
  readonly message: string;
  readonly code: string | null;
  readonly url: string | null;
  readonly updatedAt: string;
}

interface BwStatus {
  readonly serverUrl?: string;
  readonly lastSync?: string | null;
  readonly userEmail?: string;
  readonly userId?: string;
  readonly status?: string;
}

function runBw(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(BW, args, { timeout: BW_TIMEOUT_MS, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      const failure = err as (NodeJS.ErrnoException & { killed?: boolean }) | null;
      if (failure?.code === 'ENOENT') {
        reject(
          new VaultError(
            `the bitwarden cli (${BW}) is not on PATH, so the vault state cannot be read`,
            'install it (scoop install bitwarden-cli) or fix PATH, then restart the api',
          ),
        );
        return;
      }
      if (failure?.killed) {
        reject(
          new VaultError(
            `bw ${args[0] ?? ''} did not answer within ${BW_TIMEOUT_MS}ms`,
            `bw.exe is a 127 mb single-file binary, so a cold start (just after a reboot, or once windows has dropped it from the standby cache) is slow. run "bw ${args[0] ?? 'status'}" by hand: if it answers in a few seconds the budget in apps/api/src/vault.ts is still too tight for this machine; if it hangs, the cli is stuck on something it is not printing`,
          ),
        );
        return;
      }
      // a non-zero exit still carries a usable body for some commands, so the
      // caller decides -- only "no output at all" is fatal here.
      resolve(stdout ?? '');
    });
  });
}

/** `bw` prints a single json object; tolerate a stray banner before it. */
function parseStatus(raw: string, what: string): BwStatus {
  const start = raw.indexOf('{');
  if (start < 0) {
    throw new VaultError(
      `${what} printed no json -- got ${JSON.stringify(raw.slice(0, 200))}`,
      'run the same bw command by hand; the cli is probably asking for something (login, 2fa) instead of answering',
    );
  }
  try {
    return JSON.parse(raw.slice(start)) as BwStatus;
  } catch (err) {
    throw new VaultError(
      `${what} printed unparseable json -- ${(err as Error).message}`,
      'run the same bw command by hand and check whether a warning line was prepended',
    );
  }
}

function asState(raw: string | undefined): VaultState {
  if (raw === 'unlocked' || raw === 'locked' || raw === 'unauthenticated') return raw;
  throw new VaultError(
    `bw status reported an unknown state ${JSON.stringify(raw)}`,
    'the cli changed its vocabulary; update asState() in apps/api/src/vault.ts',
  );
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

/**
 * The granted ttl, from the `session.ttl` file next to the key.
 *
 * It is read even when the key is ALREADY gone, because the ttl file can
 * outlive it - and that is exactly the evidence that tells a helper purge
 * apart from a deliberate lock (mainframe's Lock-VaultSession purges both
 * files; a helper that expires the key on its own purges only the key).
 */
async function readTtlMinutes(sessionFile: string): Promise<number | null> {
  const ttlFile = sessionFile.replace(/\.key$/, '.ttl');
  try {
    const raw = (await readFile(ttlFile, 'utf8')).trim();
    const minutes = parseInt(raw, 10);
    if (!Number.isNaN(minutes) && minutes > 0) return minutes;
    return null;
  } catch {
    return null;
  }
}

/** the session key + its ttl, mirroring bitwarden.com\get-session.ps1. */
async function readSession(): Promise<{ session: VaultSession; key: string | null }> {
  const file = process.env[VAULT_SESSION_ENV]?.trim() || null;
  if (!file) {
    return {
      session: {
        file: null,
        present: false,
        ageSeconds: null,
        expiresInSeconds: null,
        expired: false,
        ttlMinutes: null,
        error: `${VAULT_SESSION_ENV} is not set in apps/api/.env, so the session key cannot be located`,
      },
      key: null,
    };
  }

  const ttlMinutes = await readTtlMinutes(file);
  const ttlMs = (ttlMinutes ?? DEFAULT_SESSION_TTL_MINUTES) * 60 * 1000;

  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        session: { file, present: false, ageSeconds: null, expiresInSeconds: null, expired: false, ttlMinutes, error: null },
        key: null,
      };
    }
    throw new VaultError(
      `the session key at ${file} exists but cannot be read -- ${(err as Error).message}`,
      'check the file permissions; this is a real fault, not "no session"',
    );
  }

  const ageMs = Date.now() - info.mtimeMs;
  const ageSeconds = Math.round(ageMs / 1000);
  const expiresInSeconds = Math.round((ttlMs - ageMs) / 1000);
  const expired = ageMs >= ttlMs;

  let key: string | null = null;
  let error: string | null = null;
  if (expired) {
    error = `the key is ${span(ageSeconds)} old, past the ${ttlMs / 60_000}-minute ttl get-session.ps1 enforces`;
  } else {
    const raw = (await readFile(file, 'utf8')).trim();
    if (raw.length === 0) error = 'the session key file is empty';
    else key = raw;
  }

  return {
    session: { file, present: true, ageSeconds, expiresInSeconds, expired, ttlMinutes, error },
    key,
  };
}

// ---- transition history ----------------------------------------------------

let writeLock: Promise<void> = Promise.resolve();

async function historyFile(): Promise<string | null> {
  const dir = process.env[VAULT_STATE_ENV]?.trim() || null;
  if (!dir) return null;
  await mkdir(dir, { recursive: true });
  return join(dir, 'vault-history.jsonl');
}

async function readHistory(file: string): Promise<VaultTransition[]> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new VaultError(
      `the transition log at ${file} exists but cannot be read -- ${(err as Error).message}`,
      'delete or fix that file; the live state above is still the cli’s own answer',
    );
  }
  const out: VaultTransition[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as VaultTransition;
      if (parsed && typeof parsed.at === 'string' && typeof parsed.to === 'string') {
        out.push({
          at: parsed.at,
          from: parsed.from,
          to: parsed.to,
          agent: parsed.agent ?? null,
          model: parsed.model ?? null,
          context: parsed.context ?? null,
          host: parsed.host ?? null,
          ttlMinutes: parsed.ttlMinutes ?? null,
          unlockedForSeconds: parsed.unlockedForSeconds ?? null,
          expiredEarly: parsed.expiredEarly ?? null,
        });
      }
    } catch {
      // one corrupt line must not hide the rest of the history
    }
  }
  return deriveWindows(out);
}

/**
 * Fill in the window for rows written before the api recorded it.
 *
 * The time between an unlock row and the lock row that closes it is pure
 * arithmetic on the log - nothing is guessed - so the panel can show how long
 * the vault stayed unlocked for EVERY historical lock, not only the new ones.
 * The grant stays null when the log never recorded one, and "expired early"
 * then stays null too: without the grant, nobody can say whether the window
 * was short.
 */
function deriveWindows(rows: VaultTransition[]): VaultTransition[] {
  let lastUnlock: VaultTransition | null = null;
  return rows.map((row) => {
    if (row.to === 'unlocked') {
      lastUnlock = row;
      return row;
    }
    if (row.to !== 'locked' || !lastUnlock) return row;
    if (row.unlockedForSeconds !== null && row.unlockedForSeconds !== undefined) return row;
    const seconds = Math.max(0, Math.round((Date.parse(row.at) - Date.parse(lastUnlock.at)) / 1000));
    const grantedTtl = lastUnlock.ttlMinutes ?? null;
    return {
      ...row,
      unlockedForSeconds: seconds,
      expiredEarly: grantedTtl === null ? null : seconds < grantedTtl * 60,
    };
  });
}

/** append only when the state actually changed -- one line per transition. */
async function recordTransition(
  file: string,
  from: VaultState | 'unknown',
  to: VaultState,
  identity?: TransitionIdentity,
  facts?: TransitionFacts,
): Promise<void> {
  const entry: VaultTransition = {
    at: new Date().toISOString(),
    from,
    to,
    agent: identity?.agent ?? null,
    model: identity?.model ?? null,
    context: identity?.context ?? null,
    host: identity?.host ?? null,
    ttlMinutes: facts?.ttlMinutes ?? null,
    unlockedForSeconds: facts?.unlockedForSeconds ?? null,
    expiredEarly: facts?.expiredEarly ?? null,
  };
  writeLock = writeLock.then(async () => {
    const existing = await readHistory(file);
    if (existing.at(-1)?.to === to) return;
    await appendFile(file, `${JSON.stringify(entry)}\n`, 'utf8');
  });
  return writeLock;
}

/** the most recent unlock row, which is the session a later lock closes. */
function findLastUnlock(history: readonly VaultTransition[]): VaultTransition | null {
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const row = history[i];
    if (row && row.to === 'unlocked') return row;
  }
  return null;
}

/**
 * The grant and the window for one history row.
 *
 * - on an unlock row: the grant that is in force right now (the ttl file wins,
 *   the 60-minute default is the fallback).
 * - on a lock row: how long the vault stayed unlocked, measured from the
 *   unlock row that opened it, and whether that is less than the grant - which
 *   is the difference between "the grant ran out" and "it was cut short".
 */
function describeWindow(
  state: VaultState,
  session: VaultSession,
  lastUnlock: VaultTransition | null,
): TransitionFacts {
  if (state === 'unlocked') {
    return {
      ttlMinutes: session.ttlMinutes ?? DEFAULT_SESSION_TTL_MINUTES,
      unlockedForSeconds: null,
      expiredEarly: null,
    };
  }
  if (state !== 'locked') {
    return { ttlMinutes: null, unlockedForSeconds: null, expiredEarly: null };
  }

  const unlockedForSeconds = lastUnlock
    ? Math.max(0, Math.round((Date.now() - Date.parse(lastUnlock.at)) / 1000))
    : null;
  // the grant of the session that just ended: the unlock row knows it, and
  // when that row is older than this api the ttl file still does (a helper
  // purge leaves it behind).
  const grantedTtl = lastUnlock?.ttlMinutes ?? session.ttlMinutes ?? null;
  const expiredEarly =
    unlockedForSeconds !== null && grantedTtl !== null ? unlockedForSeconds < grantedTtl * 60 : null;

  return { ttlMinutes: grantedTtl, unlockedForSeconds, expiredEarly };
}

async function resolveTransitionIdentity(
  from: VaultState | 'unknown',
  to: VaultState,
  session: VaultSession,
  facts: TransitionFacts,
): Promise<TransitionIdentity> {
  if (to === 'locked') {
    // A lock is NOT "manual" unless something proved a human did it. what the
    // api can actually see:
    //
    //  - the key is gone but its ttl file survived: the key was purged on its
    //    own and the grant was left behind. that is the fingerprint of
    //    bitwarden.com\get-session.ps1 (it deletes the key, not the ttl) - a
    //    helper, not a person.
    //  - the key is still on disk and past its ttl: the normal expiry path.
    //  - the session ended before its grant ran out: it was cut short.
    //
    // anything else is reported as unknown. "manual lock" was a guess about a
    // human that the api could not support, and it is what hid the real cause
    // on 2026-11-06 (a 12-hour grant killed 4h31m in).
    const ttlSurvived = !session.present && session.ttlMinutes !== null;
    if (session.expired) {
      return { agent: 'system', model: null, context: 'session expired (TTL)', host: null };
    }
    if (ttlSurvived) {
      return {
        agent: 'cli',
        model: null,
        context: 'session key purged on its own (the ttl file survived)',
        host: null,
      };
    }
    if (facts.expiredEarly === true) {
      return { agent: 'cli', model: null, context: 'locked before the grant ran out', host: null };
    }
    if (facts.expiredEarly === false) {
      return { agent: 'cli', model: null, context: 'the grant ran out', host: null };
    }
    return { agent: 'cli', model: null, context: 'locked (cause not recorded)', host: null };
  }

  if (to === 'unauthenticated') {
    // Nobody signed the CLI out by hand: an expiry LOCKS it (mainframe's
    // Expire-VaultSession runs `bw lock` and purges the local session), so
    // the only way to reach unauthenticated is the CLI signing ITSELF out -
    // a dead refresh token during `bw sync`, or the stale-key heal in
    // unlock-inner.ps1 (which logs out and logs straight back in).
    return {
      agent: 'cli',
      model: null,
      context: 'the cli signed itself out (dead refresh token in a sync, or the stale-key heal) - no human did this',
      host: null,
    };
  }

  let agent: string | null = null;
  let model: string | null = null;
  let context: string | null = null;
  let host: string | null = null;

  // 1. Check vault-unlock-request.json from monitor
  try {
    const reqFile = await requestStateFile();
    if (reqFile && existsSync(reqFile)) {
      const parsed = JSON.parse(await readFile(reqFile, 'utf8')) as Record<string, any>;
      const updatedAt = parsed.updatedAt ? Date.parse(parsed.updatedAt) : 0;
      if (Date.now() - updatedAt < 10 * 60_000) {
        agent = parsed.agent ?? null;
        model = parsed.model ?? null;
        context = parsed.context ?? null;
        host = parsed.host ?? null;
        if (!agent && parsed.url) {
          try {
            const u = new URL(parsed.url);
            const hash = u.hash.startsWith('#') ? u.hash.slice(1) : u.hash;
            const params = new URLSearchParams(hash || u.search);
            agent = params.get('agent') || agent;
            model = params.get('model') || model;
            context = params.get('ctx') || context;
            host = params.get('host') || host;
          } catch {}
        }
      }
    }
  } catch {}

  // 2. Check mainframe accounts bitwarden directory
  try {
    const appData = process.env.APPDATA || '';
    if (appData) {
      const bwDir = join(appData, 'mainframe', 'accounts', 'bitwarden');
      const lastApprovalFile = join(bwDir, 'last-approval.json');
      if (existsSync(lastApprovalFile)) {
        const parsed = JSON.parse(await readFile(lastApprovalFile, 'utf8')) as Record<string, any>;
        const at = parsed.at ? Date.parse(parsed.at) : 0;
        if (Date.now() - at < 10 * 60_000) {
          agent = parsed.agent ?? agent;
          model = parsed.model ?? model;
          context = parsed.context ?? context;
          host = parsed.host ?? host;
        }
      }
      if (!agent) {
        const lockFile = join(bwDir, 'approval.lock');
        if (existsSync(lockFile)) {
          const parsed = JSON.parse(await readFile(lockFile, 'utf8')) as Record<string, any>;
          agent = parsed.agent ?? agent;
          model = parsed.model ?? model;
          context = parsed.context ?? context;
          host = parsed.host ?? host;
        }
      }
    }
  } catch {}

  if (agent) {
    return { agent, model, context, host };
  }

  return {
    agent: 'cli',
    model: null,
    context: 'direct CLI unlock',
    host: process.env.COMPUTERNAME ?? null,
  };
}

// ---- sync now: refresh the cli cache with the shared helper ----------------
//
// the button does not call `bw sync` itself. the guard ladder (unlocked? how
// stale? did the sync sign the cli out?) lives in
// automata-private\bitwarden.com\sync-if-stale.ps1, because agents need exactly
// the same policy at their point of use -- env-sync / find-note / env-audit run
// it before reading. one ladder, one place to fix it. the api only launches it
// and reports what it said.

export const VAULT_SYNC_ENV = 'SECTION_VAULT_SYNC_HELPER';
const SYNC_TIMEOUT_MS = 150_000;

export interface VaultSyncResult {
  readonly ok: boolean;
  readonly action: 'fresh' | 'synced' | 'no-session' | 'not-unlocked' | 'failed' | 'logged-out';
  readonly state: string | null;
  readonly lastSync: string | null;
  readonly lastSyncAgeSeconds: number | null;
  readonly message: string;
}

let syncInFlight: Promise<VaultSyncResult> | null = null;

/** Refresh the cli cache. Serialized: two bw processes writing the same
 *  data.json is how the cache gets corrupted. */
export function syncVault(): Promise<VaultSyncResult> {
  if (syncInFlight) {
    throw new VaultError(
      'a vault sync is already running',
      'the helper takes a few seconds and this panel re-reads the vault every 10s, so wait for it instead of firing a second one',
    );
  }
  const promise = runSyncHelper().finally(() => {
    syncInFlight = null;
  });
  syncInFlight = promise;
  return promise;
}

function runSyncHelper(): Promise<VaultSyncResult> {
  return new Promise((resolve, reject) => {
    const helper = process.env[VAULT_SYNC_ENV]?.trim() || null;
    if (!helper) {
      reject(
        new VaultError(
          `${VAULT_SYNC_ENV} is not set in apps/api/.env, so there is no sync helper to run`,
          `set it to automata-private\\bitwarden.com\\sync-if-stale.ps1, then restart the api`,
        ),
      );
      return;
    }
    if (!existsSync(helper)) {
      reject(
        new VaultError(
          `the sync helper at ${helper} does not exist`,
          `fix ${VAULT_SYNC_ENV} in apps/api/.env; the api will not inline or guess this logic`,
        ),
      );
      return;
    }

    execFile(
      SHELL,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helper, '-Force', '-Json'],
      { timeout: SYNC_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        const start = stdout.indexOf('{');
        if (start < 0) {
          reject(
            new VaultError(
              `the sync helper printed no json (${err ? err.message : 'no output'})`,
              `run "${helper} -Force -Json" by hand; stderr: ${stderr.trim() || '(empty)'}`,
            ),
          );
          return;
        }
        let parsed: Partial<VaultSyncResult>;
        try {
          parsed = JSON.parse(stdout.slice(start)) as Partial<VaultSyncResult>;
        } catch (parseErr) {
          reject(
            new VaultError(
              `the sync helper printed unparseable json -- ${(parseErr as Error).message}`,
              `run "${helper} -Force -Json" by hand and check what else reached stdout`,
            ),
          );
          return;
        }
        if (typeof parsed.message !== 'string' || typeof parsed.action !== 'string') {
          reject(
            new VaultError(
              'the sync helper answered without action/message',
              'update sync-if-stale.ps1 so -Json emits { ok, action, state, lastSync, lastSyncAgeSeconds, message }',
            ),
          );
          return;
        }
        // a non-zero exit is not a transport failure: the helper's json already
        // names what went wrong (locked, signed out, timeout), and the panel
        // prints that message verbatim.
        resolve(parsed as VaultSyncResult);
      },
    );
  });
}

// ---- the collector ---------------------------------------------------------

/**
 * The cli's version cannot change while this process lives, and asking for it
 * is a WHOLE second `bw` start (~1.7 s warm, far more when cold). Asking once
 * and reusing the answer is what halves the cost of every probe -- the old code
 * paid for two spawns per poll and made the 8 s budget cover only one of them.
 */
let cliVersionPromise: Promise<string | null> | null = null;

function readCliVersion(): Promise<string | null> {
  cliVersionPromise ??= runBw(['--version'])
    .then((out) => out.trim().split(/\r?\n/).at(-1)?.trim() || null)
    .catch(() => null) // cosmetic only: never fail the section over the banner
    .then((version) => {
      // a failed read must not be cached for the life of the process: the next
      // probe retries instead of showing "unknown" forever.
      if (!version) cliVersionPromise = null;
      return version;
    });
  return cliVersionPromise;
}

/**
 * One probe at a time. The panel polls every 10 s and the section health
 * collector asks for the same report, so a slow cli would otherwise stack
 * several `bw` processes against one data.json -- each slower than the last,
 * and that is the exact shape that corrupts the cache (see syncVault below).
 * A caller that arrives mid-probe gets that probe's answer, a few seconds old
 * at worst, instead of starting a competing one.
 */
let cachedVaultReport: VaultReport | null = null;
let lastVaultCollectTime = 0;
let reportInFlight: Promise<VaultReport> | null = null;

export function readVault(fresh = false): Promise<VaultReport> {
  const now = Date.now();
  if (fresh) {
    cachedVaultReport = null;
  }
  if (!fresh && !runningHelper && cachedVaultReport) {
    if (now - lastVaultCollectTime > VAULT_CACHE_TTL_MS && !reportInFlight) {
      reportInFlight = collectVault()
        .then((report) => {
          cachedVaultReport = report;
          lastVaultCollectTime = Date.now();
          return report;
        })
        .catch((err) => {
          console.warn('[vault] background revalidation error:', err instanceof Error ? err.message : err);
          return cachedVaultReport!;
        })
        .finally(() => {
          reportInFlight = null;
        });
    }
    return Promise.resolve(cachedVaultReport);
  }

  reportInFlight ??= collectVault()
    .then((report) => {
      cachedVaultReport = report;
      lastVaultCollectTime = Date.now();
      return report;
    })
    .catch((err) => {
      if (cachedVaultReport) {
        return {
          ...cachedVaultReport,
          detail: `${cachedVaultReport.detail} (re-check: ${err instanceof Error ? err.message : String(err)})`,
        };
      }
      throw err;
    })
    .finally(() => {
      reportInFlight = null;
    });

  return reportInFlight;
}

async function collectVault(): Promise<VaultReport> {
  const { session, key } = await readSession();

  const statusArgs = key ? ['status', '--session', key] : ['status'];
  const status = parseStatus(await runBw(statusArgs), `bw ${statusArgs[0]}${key ? ' --session <key>' : ''}`);
  const state = asState(status.status);

  const cliVersion = await readCliVersion();

  const lastSync = status.lastSync ?? null;
  const lastSyncAgeSeconds = lastSync ? Math.round((Date.now() - Date.parse(lastSync)) / 1000) : null;

  const file = await historyFile();
  let history: VaultTransition[] = [];
  let historyError: string | null = null;
  if (!file) {
    historyError = `${VAULT_STATE_ENV} is not set in apps/api/.env, so transitions are not being recorded`;
  } else {
    try {
      const before = await readHistory(file);
      const previous = before.at(-1)?.to ?? 'unknown';
      if (previous !== state) {
        const lastUnlock = findLastUnlock(before);
        const facts = describeWindow(state, session, lastUnlock);
        const identity = await resolveTransitionIdentity(previous, state, session, facts);
        await recordTransition(file, previous, state, identity, facts);
      }
      history = (await readHistory(file)).slice(-HISTORY_LIMIT).reverse();
    } catch (err) {
      historyError = err instanceof Error ? err.message : String(err);
    }
  }

  const parts: string[] = [state];
  if (state === 'unlocked') {
    const grantedSeconds = (session.ttlMinutes ?? DEFAULT_SESSION_TTL_MINUTES) * 60;
    if (session.expiresInSeconds !== null && session.expiresInSeconds > 0) {
      parts.push(
        `session ${span(session.ageSeconds ?? 0)} old, granted ${span(grantedSeconds)}, expires in ${span(session.expiresInSeconds)}`,
      );
    } else {
      parts.push(`session key on disk but no ttl left (granted ${span(grantedSeconds)})`);
    }
  } else if (!session.present) {
    parts.push('no session key on disk');
  } else if (session.expired) {
    parts.push(`session key expired ${span(session.ageSeconds ?? 0)} ago`);
  }
  if (status.userEmail) parts.push(status.userEmail);
  if (lastSyncAgeSeconds !== null) parts.push(`last sync ${ago(lastSyncAgeSeconds)}`);

  const detail = `vault: ${parts.join(' · ')}. ${
    state === 'unlocked'
      ? 'env-sync and any agent needing secrets can read it right now.'
      : `run bitwarden.com\\unlock.ps1 before any workflow that needs a secret; the monitor cannot unlock it (that needs the master password).`
  }`;

  return {
    state,
    detail,
    account: {
      email: status.userEmail ?? null,
      server: status.serverUrl ?? null,
      userId: status.userId ?? null,
      lastSync,
      lastSyncAgeSeconds,
    },
    session,
    cli: { version: cliVersion },
    history,
    historyFile: file,
    historyError,
    request: await readUnlockRequest(state),
  };
}

// ---- unlock request: mainframe's 1-tap phone approval ----------------------
//
// The button does NOT invent its own push channel. mainframe already owns this
// flow (vault-approval.psm1): ephemeral RSA keypair -> ntfy push with an Unlock
// action -> the phone posts the master password back encrypted to that key ->
// the holder decrypts locally. apps/api/vault-unlock.ps1 composes those
// primitives, unlocks the cli and writes the session key.
//
// so the api only launches that helper (hidden, detached) and reports its
// phase file. it never sees the password, the private key, or the topic.

export const VAULT_APPROVAL_ENV = 'SECTION_VAULT_APPROVAL';

const REQUEST_FILE = 'vault-unlock-request.json';

/** keep the running helper referenced so node does not garbage-collect it. */
let runningHelper: import('node:child_process').ChildProcess | null = null;
/** a request older than this is stale: the helper's own wait window is 300s. */
const REQUEST_STALE_MS = 6 * 60_000;

async function requestStateFile(): Promise<string | null> {
  const dir = process.env[VAULT_STATE_ENV]?.trim() || null;
  if (!dir) return null;
  await mkdir(dir, { recursive: true });
  return join(dir, REQUEST_FILE);
}

/** the helper's phase file, or null when nothing was ever requested. a file
 *  that exists but cannot be parsed is reported as a failed phase, never as
 *  "no request" -- a silent null would hide a real fault. */
export async function readUnlockRequest(vaultState?: VaultState): Promise<UnlockRequestState | null> {
  const file = await requestStateFile();
  if (!file || !existsSync(file)) return null;
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as Partial<UnlockRequestState>;
    if (typeof parsed.phase !== 'string') throw new Error('no phase field');
    const updatedAt = parsed.updatedAt ?? new Date().toISOString();
    const phase = parsed.phase;
    const inFlight = phase === 'requesting' || phase === 'sent' || phase === 'waiting' || phase === 'unlocking';
    const ageMs = Date.now() - Date.parse(updatedAt);

    // If vault is already unlocked, any timeout/failed or pending request is obsolete!
    if (vaultState === 'unlocked') {
      if (phase === 'unlocked' && ageMs < 30_000) {
        return {
          phase,
          message: parsed.message ?? 'approved and unlocked',
          code: parsed.code ?? null,
          url: parsed.url ?? null,
          updatedAt,
        };
      }
      return null;
    }

    // A phase that stopped moving means the helper died (api restarted, process
    // killed). say so instead of showing "waiting" forever.
    if (inFlight && ageMs > REQUEST_STALE_MS) {
      return {
        phase: 'timeout',
        message: 'the helper stopped reporting (killed, or the api restarted mid-approval)',
        code: parsed.code ?? null,
        url: parsed.url ?? null,
        updatedAt,
      };
    }

    // Terminal error states (timeout/failed) only linger for 60 seconds
    if (phase === 'timeout' || phase === 'failed') {
      if (ageMs > 60_000) return null;
    }

    // Terminal success state (unlocked) only lingers for 30 seconds
    if (phase === 'unlocked') {
      if (ageMs > 30_000) return null;
    }

    return {
      phase,
      message: parsed.message ?? '',
      code: parsed.code ?? null,
      url: parsed.url ?? null,
      updatedAt,
    };
  } catch (err) {
    return {
      phase: 'failed',
      message: `the request file ${file} is unreadable -- ${(err as Error).message}`,
      code: null,
      url: null,
      updatedAt: new Date().toISOString(),
    };
  }
}

export interface UnlockRequest {
  readonly sent: boolean;
  readonly channel: string;
  readonly detail: string;
}

/**
 * Launch the approval helper. Returns as soon as the helper process exists --
 * the approval itself takes a human tap, so waiting here would just hang the
 * request; the panel polls /api/vault/status for the phase and the match code.
 */
export async function requestUnlock(customIdentity?: TransitionIdentity): Promise<UnlockRequest> {
  const approval = process.env[VAULT_APPROVAL_ENV]?.trim() || null;
  if (!approval) {
    const dev = await getDevice('laptop-main').catch(() => null);
    if (!dev || !dev.tailscaleIp || !dev.sshUser || dev.online === false) {
      throw new VaultError(
        `${VAULT_APPROVAL_ENV} is not set locally and laptop-main is offline on the tailnet`,
        'turn on laptop-main with Tailscale + OpenSSH running, or unlock Bitwarden on the laptop.',
      );
    }
    const ctx = (customIdentity?.context || 'monitor-ui').replace(/[^a-zA-Z0-9._ -]/g, '').slice(0, 64) || 'monitor-ui';
    const ps = [
      `$ErrorActionPreference = 'Stop'`,
      `$script = 'C:\\Users\\Admin\\Downloads\\mainframe\\windows\\vault-unlock-request.ps1'`,
      `if (-not (Test-Path -LiteralPath $script)) { throw "vault-unlock-request.ps1 missing on laptop-main" }`,
      `Start-Process pwsh -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File',$script,'-Context','${ctx}','-NoPhone') -WindowStyle Hidden`,
      `Write-Output 'DISPATCHED'`,
    ].join('\n');
    const res = await runPowerShell({ host: dev.tailscaleIp, username: dev.sshUser }, ps, 20_000);
    if (res.code !== 0 || !res.stdout.includes('DISPATCHED')) {
      throw new VaultError(
        `failed to trigger Jarvis unlock on laptop-main: ${(res.stderr || res.stdout).trim().slice(0, 180)}`,
        'check monitor-device.key and Bitwarden CLI login state on laptop-main.',
      );
    }
    return {
      sent: true,
      channel: 'jarvis relay (via laptop-main)',
      detail: 'Unlock request sent to Jarvis — approve it in the floating toast, then click refresh.',
    };
  }
  if (!existsSync(approval)) {
    throw new VaultError(
      `the approval module at ${approval} does not exist`,
      `fix ${VAULT_APPROVAL_ENV} in apps/api/.env; the monitor will not guess a path`,
    );
  }
  const sessionFile = process.env[VAULT_SESSION_ENV]?.trim() || null;
  if (!sessionFile) {
    throw new VaultError(
      `${VAULT_SESSION_ENV} is not set, so there is nowhere to write the session key`,
      `set it in apps/api/.env (same file get-session.ps1 reads)`,
    );
  }
  const stateFile = await requestStateFile();
  if (!stateFile) {
    throw new VaultError(
      `${VAULT_STATE_ENV} is not set, so the helper has nowhere to report progress`,
      `set it in apps/api/.env (it also holds vault-history.jsonl)`,
    );
  }

  const current = await readUnlockRequest();
  const waiting = current && (current.phase === 'requesting' || current.phase === 'sent' || current.phase === 'waiting' || current.phase === 'unlocking');
  if (waiting && Date.now() - Date.parse(current.updatedAt) < REQUEST_STALE_MS) {
    throw new VaultError(
      `an approval is already waiting${current.code ? ` (code ${current.code})` : ''}`,
      'approve or ignore the push on your phone; it gives up on its own after 5 minutes',
    );
  }

  const helper = fileURLToPath(new URL('../vault-unlock.ps1', import.meta.url));
  if (!existsSync(helper)) {
    throw new VaultError(
      `the approval helper is missing at ${helper}`,
      'restore apps/api/vault-unlock.ps1 from the repo; the api will not inline this logic',
    );
  }

  // the helper's own output goes to a log, not to /dev/null: when the approval
  // flow dies the panel shows the phase file, and the reason is HERE.
  const logPath = join(dirname(stateFile), 'vault-unlock.log');
  const logFd = openSync(logPath, 'a');

  const reqAgent = customIdentity?.agent || 'browser';
  const reqContext = customIdentity?.context || 'monitor unlock request';
  const helperArgs = [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', helper,
    '-ModulePath', approval, '-SessionFile', sessionFile, '-StateFile', stateFile,
    '-Agent', reqAgent, '-PromptContext', reqContext,
  ];
  if (customIdentity?.model) {
    helperArgs.push('-Model', customIdentity.model);
  }

  const child = spawn(
    SHELL,
    helperArgs,
    // NOT detached: the api is long-lived, and a detached child on windows
    // loses the inherited stdio handles, which left the helper silent and
    // stuck. keeping it a normal child is what makes the phase file appear.
    { detached: false, stdio: ['ignore', logFd, logFd], windowsHide: true },
  );
  closeSync(logFd);
  runningHelper = child;

  child.once('exit', () => {
    runningHelper = null;
    cachedVaultReport = null;
  });

  await new Promise<void>((resolve, reject) => {
    child.once('spawn', () => resolve());
    child.once('error', (err) =>
      reject(new VaultError(`could not start the approval helper -- ${err.message}`, `make sure ${SHELL} is on PATH for the api`)),
    );
  });
  child.unref();

  return {
    sent: true,
    channel: 'ntfy',
    detail: 'approval request dispatched — check your phone. the match code appears here once the helper reports back.',
  };
}

// ---- boot warm-up ----------------------------------------------------------

/**
 * Warm the binary once, when this module loads (= api boot). The watchdog
 * brings the api up ~50 s into a reboot, which is the coldest this 127 mb
 * binary ever is, and the first panel probe would otherwise be the one paying
 * for it. Doing it here keeps that cost off the request path.
 *
 * A failure is logged and dropped, never retried in a loop: the probe that
 * follows reports its own error loudly, with the budget and the fix.
 */
void readCliVersion().then((version) => {
  if (!version) {
    console.error('vault: the cli did not answer at boot -- the first probe will pay the cold start itself');
  }
});
