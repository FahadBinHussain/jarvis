// minimax-live: the live account, owned by the cloud database.
//
// v1 kept the live chain laptop-only: the app rotates it hourly and
// the cloud had no write-back path. v2 closes that gap: the DB is the
// single source of truth for ALL chains including the live one, and
// the cloud reaches the laptop's live files over plain ssh (no agent,
// no job queue -- the service joins the tailnet itself, see
// tailnet.ts + render-start.mjs, then sshes to laptop-main like the
// vm does today).
//
// THE SWITCH (cloud -> laptop), replaying the helper's Invoke-Use:
//   1. bank the outgoing live head into the DB first -- a switch
//      that loses the outgoing chain is a chain burned, so this step
//      refuses loudly when the outgoing sign-in has no DB row.
//   2. renew the target when lapsed (db row lock, same as the claim).
//   3. flip is_live to the target BEFORE touching the laptop. the
//      flip is a plain UPDATE, so it blocks on any renewal still
//      holding the row lock and serializes ahead of it; after the
//      flip the read path never renews the live row again.
//   4. re-read the target row fresh (the head to install), take the
//      laptop auth lock, re-read the live files (the app may have
//      rotated the outgoing head since step 1 -- re-bank it if so),
//      install with generation = max(live, target) + 1, verify the
//      join, write current.json, release the lock.
//   5. if any step fails the live files still hold the OLD account
//      and the DB still holds its head -- the switch is refused,
//      never half-applied.
//
// THE LIVE CLAIM: sync the live head from the laptop first (the app
// may have rotated it since the last sync), claim through the cloud
// runner, then write the new head back into the laptop files under
// the auth lock and verify. if ssh is down the claim is refused
// LOUDLY -- a claim that rotates the db head without writing it back
// leaves the running app on a spent token.
//
// SINGLE-FLIGHT: switches run one at a time (a module-level mutex,
// same shape as the helper's runAction). a claim for the live account
// waits for an in-flight switch, and a switch waits for in-flight
// claims for both accounts it touches (waitForClaim, exported from
// minimax-cloud.ts) -- each operation waits for the OTHER kind
// before taking its own lock, never after, so they cannot deadlock.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  assertCredentialContract,
  claimMinimaxSigninCloud,
  credentialFromRow,
  getCloudAccount,
  getLiveAccount,
  renewCloudCredential,
  setLiveAccount,
  syncLiveHead,
  updateCloudCredential,
  waitForClaim,
  type MinimaxCloudDeps,
  type MinimaxCredential,
} from './minimax-cloud.js';
import {
  acquireLockScript,
  installLiveScript,
  minimaxLivePathsForUser,
  minimaxRecordKey,
  parseInstallResult,
  parseLiveRead,
  probeScript,
  readLiveScript,
  releaseLockScript,
  runPowerShell,
  writeCurrentScript,
  type InstallLiveResult,
  type MinimaxLivePaths,
  type SshTarget,
} from './device-ssh.js';
import { MinimaxError, type MinimaxSigninClaimResult } from './minimax.js';
import { getDevice, type DeviceRow } from './devices.js';

export interface LiveSnapshot {
  credential: MinimaxCredential | null;
  generation: number | null;
  status: string | null;
  expiresAtMs: number | null;
  loginEpoch: string | null;
  signedIn: boolean;
  /** the state generation matches no record -- a torn write, never installed over. */
  torn: boolean;
  currentProfile: string | null;
}

export interface LiveFiles {
  readLive(): Promise<LiveSnapshot>;
  installLive(cred: MinimaxCredential, generation: number): Promise<InstallLiveResult>;
  readCurrent(): Promise<string | null>;
  writeCurrent(email: string): Promise<void>;
  acquireLock(): Promise<void>;
  releaseLock(): Promise<void>;
}

export interface MinimaxLiveDeps extends MinimaxCloudDeps {
  /** override the live-files backend (tests inject a fake). */
  liveFiles?: LiveFiles;
  /** the device holding the live files; default MINIMAX_DEVICE_ID, then laptop-main. */
  deviceId?: string;
}

const AUTH_LOCK_STALE_MS = 30_000;
const AUTH_LOCK_TIMEOUT_MS = 25_000;

function defaultLiveDir(): string {
  return process.env['MINIMAX_LIVE_DIR'] ?? join(homedir(), '.minimax', 'auth', 'prod', 'en', 'mcode-public');
}

function defaultPoolDir(): string {
  return (
    process.env['MINIMAX_POOL_DIR'] ??
    join(homedir(), 'AppData', 'Roaming', 'mainframe', 'accounts', 'minimax')
  );
}

/** parse the two live files into a snapshot. the credential is
 *  asserted against the same contract the cloud runner asserts --
 *  a file the app itself would refuse is torn, not installed over. */
export function parseLiveSnapshot(
  authText: string | null,
  stateText: string | null,
  currentText: string | null,
): LiveSnapshot {
  let credential: MinimaxCredential | null = null;
  let generation: number | null = null;
  let status: string | null = null;
  let expiresAtMs: number | null = null;
  let loginEpoch: string | null = null;
  let signedIn = false;
  let torn = false;
  if (authText && stateText) {
    try {
      const auth = JSON.parse(authText) as Record<string, unknown>;
      const state = JSON.parse(stateText) as Record<string, unknown>;
      const stateGen = typeof state['generation'] === 'number' ? state['generation'] : null;
      const records = auth['records'];
      if (stateGen !== null && records && typeof records === 'object' && !Array.isArray(records)) {
        for (const key of Object.keys(records as Record<string, unknown>)) {
          const rec = (records as Record<string, unknown>)[key];
          if (rec && typeof rec === 'object' && (rec as Record<string, unknown>)['generation'] === stateGen) {
            credential = assertCredentialContract(rec, 'the laptop live auth.json');
            generation = stateGen;
            status = typeof state['status'] === 'string' ? state['status'] : null;
            expiresAtMs = credential.expiresAtMs;
            loginEpoch = credential.loginEpoch;
            signedIn = status === 'authenticated';
            break;
          }
        }
        if (!credential) torn = true;
      } else {
        torn = true;
      }
    } catch {
      torn = true;
    }
  }
  let currentProfile: string | null = null;
  if (currentText) {
    try {
      const current = JSON.parse(currentText) as Record<string, unknown>;
      currentProfile = typeof current['profile'] === 'string' ? current['profile'] : null;
    } catch {
      currentProfile = null;
    }
  }
  return { credential, generation, status, expiresAtMs, loginEpoch, signedIn, torn, currentProfile };
}

function verifyInstalled(
  authText: string,
  stateText: string,
  writtenGeneration: number,
  expectedLoginEpoch: string,
): InstallLiveResult {
  const snap = parseLiveSnapshot(authText, stateText, null);
  return {
    signedIn: snap.signedIn && snap.loginEpoch === expectedLoginEpoch,
    generation: snap.generation ?? -1,
    loginEpoch: snap.loginEpoch,
    appRewrote: snap.generation !== null && snap.generation !== writtenGeneration,
  };
}

// ---- the local backend: the api itself runs on the laptop ---------------

class LocalLiveFiles implements LiveFiles {
  constructor(
    private readonly liveDir: string,
    private readonly poolDir: string,
  ) {}

  private readText(path: string): string | null {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return null;
    }
  }

  private writeAtomic(path: string, text: string): void {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, text, 'utf8');
    let ok = false;
    for (let i = 0; i < 20 && !ok; i++) {
      try {
        renameSync(tmp, path);
        ok = true;
      } catch {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      }
    }
    if (!ok) {
      rmSync(tmp, { force: true });
      throw new MinimaxError(`atomic write failed for ${path}`, 'the laptop disk refused the write -- retry the switch.');
    }
  }

  async readLive(): Promise<LiveSnapshot> {
    return parseLiveSnapshot(
      this.readText(join(this.liveDir, 'auth.json')),
      this.readText(join(this.liveDir, 'auth-state.json')),
      this.readText(join(this.poolDir, 'current.json')),
    );
  }

  async installLive(cred: MinimaxCredential, generation: number): Promise<InstallLiveResult> {
    const credential = { ...cred, generation };
    const authHome = this.liveDir.replace(/\\prod\\en\\mcode-public$/, '').replace(/\/prod\/en\/mcode-public$/, '');
    const dataDir = authHome.replace(/\\auth$/, '').replace(/\/auth$/, '');
    const authJson = JSON.stringify({ records: { [minimaxRecordKey(authHome)]: credential }, schemaVersion: 1 });
    const stateJson = JSON.stringify({
      scopes: credential.scopes,
      storeKind: 'file',
      generation,
      schemaVersion: 2,
      status: 'authenticated',
      audience: credential.audience,
      clientId: credential.clientId,
      buildEnv: 'prod',
      expiresAtMs: credential.expiresAtMs,
      region: 'en',
    });
    this.writeAtomic(join(this.liveDir, 'auth.json'), authJson);
    this.writeAtomic(join(this.liveDir, 'auth-state.json'), stateJson);
    rmSync(join(dataDir, 'local-runtime.auth.json'), { force: true });
    rmSync(join(this.liveDir, 'refresh', 'auth.json'), { force: true });
    await new Promise((resolve) => setTimeout(resolve, 600));
    const authText = this.readText(join(this.liveDir, 'auth.json'));
    const stateText = this.readText(join(this.liveDir, 'auth-state.json'));
    if (!authText || !stateText) {
      throw new MinimaxError('the live files vanished right after the install -- the app or another process removed them.', 're-read the laptop live dir; the install did not stick.');
    }
    return verifyInstalled(authText, stateText, generation, credential.loginEpoch);
  }

  async readCurrent(): Promise<string | null> {
    return (await this.readLive()).currentProfile;
  }

  async writeCurrent(email: string): Promise<void> {
    this.writeAtomic(
      join(this.poolDir, 'current.json'),
      JSON.stringify({ updatedAt: new Date().toISOString(), service: 'MiniMax Code', profile: email, tool: 'minimax' }),
    );
  }

  async acquireLock(): Promise<void> {
    const lockDir = join(this.liveDir, 'auth.lock.lock');
    const marker = join(lockDir, 'update');
    const deadline = Date.now() + AUTH_LOCK_TIMEOUT_MS;
    for (;;) {
      try {
        mkdirSync(lockDir);
        writeFileSync(marker, '', 'utf8');
        return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
      try {
        const mtime = statSync(marker).mtimeMs;
        if (Date.now() - mtime > AUTH_LOCK_STALE_MS) {
          rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch {
        // the holder released between our checks -- loop and take it.
        continue;
      }
      if (Date.now() > deadline) {
        throw new MinimaxError('auth lock busy: another process holds it (not stale after 25s).', 'wait for the app to finish its own renewal, then retry the switch.');
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  async releaseLock(): Promise<void> {
    rmSync(join(this.liveDir, 'auth.lock.lock'), { recursive: true, force: true });
  }
}

// ---- the ssh backend: the api runs on render -----------------------------

class SshLiveFiles implements LiveFiles {
  constructor(
    private readonly target: SshTarget,
    private readonly paths: MinimaxLivePaths,
  ) {}

  private async run(script: string, timeoutMs = 60_000): Promise<{ code: number; stdout: string; stderr: string }> {
    let res: { code: number; stdout: string; stderr: string };
    try {
      res = await runPowerShell(this.target, script, timeoutMs);
    } catch (err) {
      // the transport error is an SshError, not a MinimaxError -- the
      // api's routes only turn MinimaxError into a loud 502, so an
      // SshError would surface as a bare 500 html page. convert it
      // here, at the minimax layer, with the fix attached.
      throw new MinimaxError(
        `could not reach the laptop over ssh: ${(err as Error).message}`,
        'the service is not on the tailnet, or the laptop is offline -- the devices tab shows the tailnet state; test-ssh there proves the path.',
      );
    }
    if (res.code !== 0) {
      throw new MinimaxError(
        `the laptop refused the live-files step (${res.stderr.trim().slice(0, 300) || `exit ${res.code}`})`,
        'ssh reached the laptop but the powershell step failed -- check the laptop is awake and the live dir is writable.',
      );
    }
    return res;
  }

  async readLive(): Promise<LiveSnapshot> {
    const res = await this.run(readLiveScript(this.paths));
    const read = parseLiveRead(res.stdout);
    const decode = (b64: string | null): string | null => (b64 ? Buffer.from(b64, 'base64').toString('utf8') : null);
    return parseLiveSnapshot(decode(read.authB64), decode(read.stateB64), decode(read.currentB64));
  }

  async installLive(cred: MinimaxCredential, generation: number): Promise<InstallLiveResult> {
    const res = await this.run(installLiveScript(this.paths, cred, generation));
    return parseInstallResult(res.stdout);
  }

  async readCurrent(): Promise<string | null> {
    return (await this.readLive()).currentProfile;
  }

  async writeCurrent(email: string): Promise<void> {
    await this.run(writeCurrentScript(this.paths, email));
  }

  async acquireLock(): Promise<void> {
    await this.run(acquireLockScript(this.paths), 40_000);
  }

  async releaseLock(): Promise<void> {
    await this.run(releaseLockScript(this.paths));
  }
}

/** which backend serves the live files: the local dir when this api
 *  runs on the laptop itself, otherwise ssh to the device that holds
 *  them (MINIMAX_DEVICE_ID, default laptop-main). an explicit device
 *  id always means ssh -- the caller named a machine. */
export async function liveFilesFor(deps: MinimaxLiveDeps = {}): Promise<LiveFiles> {
  if (deps.liveFiles) return deps.liveFiles;
  const deviceId = deps.deviceId ?? process.env['MINIMAX_DEVICE_ID'] ?? 'laptop-main';
  if (!deps.deviceId && existsSync(defaultLiveDir())) {
    return new LocalLiveFiles(defaultLiveDir(), defaultPoolDir());
  }
  const device = await getDevice(deviceId);
  if (!device) {
    throw new MinimaxError(
      `no device '${deviceId}' on the tailnet right now -- the live files have nowhere to live`,
      'join the device to the tailnet first (or set MINIMAX_DEVICE_ID to the id of a device that is on it).',
    );
  }
  if (!device.tailscaleIp || !device.sshUser) {
    throw new MinimaxError(
      `device '${deviceId}' is on the tailnet but has no tailnet ip yet`,
      'wait for it to finish joining; the devices section shows the join steps.',
    );
  }
  return new SshLiveFiles(
    { host: device.tailscaleIp, username: device.sshUser },
    minimaxLivePathsForUser(device.sshUser),
  );
}

// ---- the switch mutex ------------------------------------------------------

let switchInFlight: Promise<void> | null = null;

export async function waitForSwitch(): Promise<void> {
  if (switchInFlight) await switchInFlight;
}

async function runSwitchExclusive<T>(fn: () => Promise<T>): Promise<T> {
  const prev = switchInFlight;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  switchInFlight = prev ? prev.then(() => gate) : gate;
  if (prev) await prev;
  try {
    return await fn();
  } finally {
    release();
    if (switchInFlight === gate) switchInFlight = null;
  }
}

// ---- the bank step ---------------------------------------------------------

interface BankResult {
  email: string;
  banked: boolean;
  generation: number | null;
  detail: string;
}

/**
 * capture the laptop's live head into the db. the laptop head wins
 * only when it is NEWER than the stored one (higher generation, same
 * loginEpoch); a stored head that is newer means the cloud rotated
 * after the laptop was last read, so the stored one is kept. a
 * loginEpoch mismatch is a different chain entirely -- the bank
 * refuses rather than overwriting one chain with another's head.
 * no db row at all means the live sign-in was never banked: the
 * switch refuses, exactly like the helper's Invoke-Use does.
 */
async function bankLiveHead(
  files: LiveFiles,
  snap: LiveSnapshot,
  deps: MinimaxLiveDeps,
): Promise<BankResult> {
  const live = snap.credential;
  if (!live) {
    throw new MinimaxError(
      'the laptop has no live MiniMax sign-in to bank -- the live files are empty or torn',
      'sign in inside MiniMax Code on the laptop first, then switch.',
    );
  }
  const email = snap.currentProfile;
  if (!email) {
    throw new MinimaxError(
      'the laptop live sign-in has no profile in current.json, so the cloud cannot tell which account it belongs to',
      'the laptop monitor writes current.json on every switch -- switch once from the laptop, then use the cloud.',
    );
  }
  const row = await getCloudAccount(email, deps);
  if (!row) {
    throw new MinimaxError(
      `${email} is live on the laptop but has no row in minimax_accounts -- the switch refuses rather than losing a chain that was never banked`,
      'bank it from the laptop monitor first (harvest), then switch from the cloud.',
    );
  }
  if (row.loginEpoch && row.loginEpoch !== live.loginEpoch) {
    throw new MinimaxError(
      `${email} on the laptop belongs to a different sign-in chain (loginEpoch) than the stored row -- the bank refuses rather than overwriting one chain with another's head`,
      'the laptop was signed in again outside the monitor; harvest the live sign-in from the laptop first.',
    );
  }
  if (row.generation !== null && row.generation > live.generation && (row.expiresAtMs ?? 0) >= live.expiresAtMs) {
    return {
      email,
      banked: false,
      generation: row.generation,
      detail: `the stored head for ${email} (generation ${row.generation}) is newer than the laptop's (generation ${live.generation}) -- the stored one is kept.`,
    };
  }
  await updateCloudCredential(email, live, deps);
  return {
    email,
    banked: true,
    generation: live.generation,
    detail: `banked the live head for ${email} (generation ${live.generation}) into the db.`,
  };
}

// ---- the switch ------------------------------------------------------------

export interface SwitchLiveResult {
  ok: boolean;
  action: 'minimax-switched-live';
  profile: string;
  previousProfile: string;
  generation: number;
  message: string;
  bankDetail: string;
}

export async function switchLiveAccount(
  targetEmail: string | undefined,
  deps: MinimaxLiveDeps = {},
): Promise<SwitchLiveResult> {
  if (!targetEmail || !targetEmail.trim()) {
    throw new MinimaxError('switching the live MiniMax account needs an account email', 'profiles are keyed by account email only.');
  }
  const target = targetEmail.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(target)) {
    throw new MinimaxError(`"${targetEmail}" is not an account email`, 'profiles are keyed by account email only.');
  }
  const targetRow = await getCloudAccount(target, deps);
  if (!targetRow) {
    throw new MinimaxError(`${target} is not a cloud account -- it has no row in minimax_accounts`, 'import the profile first, or switch it from the laptop monitor.');
  }
  if (targetRow.owner === 'laptop') {
    throw new MinimaxError(
      `${target} is still a laptop-only row -- it has no stored credential to install`,
      'sync the live head into the db once (POST /api/minimax/live-sync), then switch.',
    );
  }
  if (targetRow.grantDead) {
    throw new MinimaxError(
      `${target} needs a fresh sign-in: ${targetRow.grantDeadReason ?? 'MiniMax refused the stored chain.'}`,
      'sign in again from the laptop monitor, then re-import the profile.',
    );
  }
  const liveRow = await getLiveAccount(deps);
  const previousEmail = liveRow?.email ?? null;
  if (previousEmail === target) {
    throw new MinimaxError(`${target} is already the live account`, 'pick a different account to switch to.');
  }
  // wait for claims on both accounts before taking the switch lock --
  // a claim mid-rotation would write a head the switch then installs
  // over. each side waits for the other kind first, never after, so
  // a claim and a switch cannot deadlock.
  await waitForClaim(target);
  if (previousEmail) await waitForClaim(previousEmail);
  return runSwitchExclusive(async () => {
    const files = await liveFilesFor(deps);
    const snap = await files.readLive();
    if (snap.torn) {
      throw new MinimaxError(
        'the laptop live files are torn (the state generation matches no credential record) -- the switch refuses rather than installing over a half-written sign-in',
        'sign in again inside MiniMax Code on the laptop, then retry the switch.',
      );
    }
    if (previousEmail && snap.currentProfile && snap.currentProfile !== previousEmail) {
      throw new MinimaxError(
        `the laptop says the live account is ${snap.currentProfile}, but the db says ${previousEmail} -- the two disagree, so the switch refuses rather than banking the wrong chain`,
        'sync the live head into the db once (POST /api/minimax/live-sync), then retry the switch.',
      );
    }
    const bank = await bankLiveHead(files, snap, deps);
    const renewed = await renewCloudCredential(target, deps);
    void renewed;
    // flip FIRST: it blocks on any renewal still holding the row
    // lock, and after it the read path never renews the live row
    // again -- so the head installed below is the head that stays.
    await setLiveAccount(target, deps);
    const freshRow = await getCloudAccount(target, deps);
    if (!freshRow) throw new MinimaxError(`the ${target} row vanished mid-switch`, 're-read the panel; nothing was installed.');
    const head = credentialFromRow(freshRow);
    const liveGen = snap.generation ?? head.generation;
    const generation = Math.max(liveGen, head.generation) + 1;
    await files.acquireLock();
    try {
      // the app may have rotated the outgoing head since the bank --
      // re-read under the lock and re-bank if it moved.
      const underLock = await files.readLive();
      if (underLock.credential && underLock.currentProfile === bank.email) {
        if (underLock.credential.loginEpoch !== snap.credential?.loginEpoch || underLock.credential.generation !== snap.credential?.generation) {
          await bankLiveHead(files, underLock, deps);
        }
      }
      const installed = await files.installLive(head, generation);
      if (!installed.signedIn) {
        throw new MinimaxError(
          `the install wrote ${target} into the laptop live files but the app does not see it as signed in (generation ${installed.generation}, loginEpoch ${installed.loginEpoch ?? 'none'})`,
          'the live files hold the new account but the app disagrees -- check MiniMax Code on the laptop before switching again.',
        );
      }
      if (installed.appRewrote) {
        throw new MinimaxError(
          `MiniMax Code rewrote the live files while the switch was installing ${target} (generation moved to ${installed.generation}) -- the install is refused rather than trusted`,
          'the app was mid-renewal; wait a minute and retry the switch.',
        );
      }
      await files.writeCurrent(target);
    } finally {
      await files.releaseLock().catch(() => {
        // a stale lock clears itself after 30s; the switch already
        // installed, so a failed release must not report the switch
        // as failed.
      });
    }
    return {
      ok: true,
      action: 'minimax-switched-live',
      profile: target,
      previousProfile: bank.email,
      generation,
      message: `switched the live MiniMax account from ${bank.email} to ${target} (generation ${generation}).`,
      bankDetail: bank.detail,
    };
  });
}

// ---- the live claim ----------------------------------------------------------

export async function claimLiveAccount(
  email: string | undefined,
  deps: MinimaxLiveDeps = {},
): Promise<MinimaxSigninClaimResult> {
  if (!email || !email.trim()) {
    throw new MinimaxError('claiming the live MiniMax check-in needs an account email', 'profiles are keyed by account email only.');
  }
  const profile = email.trim().toLowerCase();
  const row = await getCloudAccount(profile, deps);
  if (!row) {
    throw new MinimaxError(`${profile} is not a cloud account -- it has no row in minimax_accounts`, 'claim it from the laptop monitor, or import the profile first.');
  }
  if (!row.isLive) {
    throw new MinimaxError(
      `${profile} is not the live account -- a plain cloud claim covers it, and the live claim is only for the account MiniMax Code is holding`,
      'use the plain claim (POST /api/minimax/signin-claim) for dormant accounts.',
    );
  }
  // a switch in flight would install a different account under us --
  // wait for it before syncing the head.
  await waitForSwitch();
  const files = await liveFilesFor(deps);
  const snap = await files.readLive();
  if (snap.torn) {
    throw new MinimaxError(
      'the laptop live files are torn -- the live claim refuses rather than syncing a half-written sign-in',
      'sign in again inside MiniMax Code on the laptop, then retry the claim.',
    );
  }
  // sync the head first: the app rotates hourly, so the db head may
  // be older than the laptop's. a claim that rotates the db head
  // without this step would strand the laptop on the old one.
  await bankLiveHead(files, snap, deps);
  const result = await claimMinimaxSigninCloud(profile, { ...deps, allowLive: true });
  // write the new head back: the claim rotated the chain, so the
  // laptop files hold a spent token until this lands.
  const freshRow = await getCloudAccount(profile, deps);
  if (!freshRow) throw new MinimaxError(`the ${profile} row vanished after the claim`, 'the claim landed; re-read the panel.');
  const head = credentialFromRow(freshRow);
  const liveGen = (await files.readLive()).generation ?? head.generation;
  const generation = Math.max(liveGen, head.generation) + 1;
  await files.acquireLock();
  try {
    const installed = await files.installLive(head, generation);
    if (!installed.signedIn) {
      throw new MinimaxError(
        `claimed ${profile} (+${result.points} points) but the write-back did not take: the laptop live files do not show the new head as signed in`,
        'the claim landed in the db -- retry the claim (MiniMax answers AlreadyClaimed) to re-run the write-back.',
      );
    }
    if (installed.appRewrote) {
      throw new MinimaxError(
        `claimed ${profile} (+${result.points} points) but MiniMax Code rewrote the live files during the write-back (generation moved to ${installed.generation})`,
        'the claim landed in the db -- retry the claim (MiniMax answers AlreadyClaimed) to re-run the write-back.',
      );
    }
  } finally {
    await files.releaseLock().catch(() => undefined);
  }
  return result;
}

/**
 * renew one live account's lapsed credential safely: sync the laptop head into
 * the db, refresh the grant, and write the new head back into the laptop files.
 */
export async function renewLiveAccount(
  email: string | undefined,
  deps: MinimaxLiveDeps = {},
): Promise<{ ok: true; action: 'refreshed'; profile: string; generation: number; message: string }> {
  if (!email || !email.trim()) {
    throw new MinimaxError('renewing the live MiniMax token needs an account email', 'profiles are keyed by account email only.');
  }
  const profile = email.trim().toLowerCase();
  const row = await getCloudAccount(profile, deps);
  if (!row) {
    throw new MinimaxError(`${profile} is not a cloud account -- it has no row in minimax_accounts`, 'import the profile first.');
  }
  if (!row.isLive) {
    throw new MinimaxError(
      `${profile} is not the live account`,
      'use renewCloudCredential for dormant accounts.',
    );
  }
  await waitForSwitch();
  const files = await liveFilesFor(deps);
  const snap = await files.readLive();
  if (snap.torn) {
    throw new MinimaxError(
      'the laptop live files are torn -- renew refuses rather than syncing a half-written sign-in',
      'sign in again inside MiniMax Code on the laptop, then retry.',
    );
  }
  await bankLiveHead(files, snap, deps);
  const renewed = await renewCloudCredential(profile, deps);
  const liveGen = (await files.readLive()).generation ?? renewed.generation;
  const generation = Math.max(liveGen, renewed.generation) + 1;
  await files.acquireLock();
  try {
    const installed = await files.installLive(renewed, generation);
    if (!installed.signedIn) {
      throw new MinimaxError(
        `renewed ${profile} in the db, but the write-back to laptop live files did not take`,
        'retry renew to re-run the write-back.',
      );
    }
  } finally {
    await files.releaseLock().catch(() => undefined);
  }
  return {
    ok: true,
    action: 'refreshed',
    profile,
    generation,
    message: `renewed ${profile} (generation ${generation}) and synced back to laptop.`,
  };
}

// ---- the one-time live-head sync ----------------------------------------------

/** capture the laptop's live head into the db (owner='cloud',
 *  is_live=true) -- the step that moves the live account from v1's
 *  laptop-only row to v2's cloud-owned live row. the store's guard
 *  refuses when the db head is newer or belongs to another chain.
 *  no rotation happens here: the head is copied as-is. */
export async function syncLiveHeadToDb(
  deps: MinimaxLiveDeps = {},
): Promise<{ email: string; generation: number; loginEpoch: string }> {
  const files = await liveFilesFor(deps);
  const snap = await files.readLive();
  if (!snap.credential) {
    throw new MinimaxError(
      'the laptop has no live MiniMax sign-in to sync -- the live files are empty or torn',
      'sign in inside MiniMax Code on the laptop first, then sync.',
    );
  }
  const email = snap.currentProfile;
  if (!email) {
    throw new MinimaxError(
      'the laptop live sign-in has no profile in current.json, so the cloud cannot tell which account it belongs to',
      'the laptop monitor writes current.json on every switch -- switch once from the laptop, then sync.',
    );
  }
  const applied = await syncLiveHead(email, snap.credential, deps);
  if (!applied) {
    const row = await getCloudAccount(email, deps);
    throw new MinimaxError(
      `the live-head sync for ${email} was refused: the stored head is newer (generation ${row?.generation ?? '?'}) or belongs to another chain (loginEpoch)`,
      'the db already holds a newer head -- nothing was overwritten. if the laptop really is newer, harvest it from the laptop monitor first.',
    );
  }
  return { email, generation: snap.credential.generation, loginEpoch: snap.credential.loginEpoch };
}
