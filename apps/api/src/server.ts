import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import {
  ROOT_SECTIONS,
  SECTIONS,
  childrenOf,
  sectionById,
  type SectionDef,
  type SectionDescriptor,
  type SectionHealth,
} from '@monitor/contracts';
import { ConfigError, baseEnvName, loadConfig, logEnvName, procEnvName, type MonitorConfig } from './config.js';
import { LogError, parseTailParams, readLogTail } from './logs.js';
import { ProcError, readProcStatus, type ProcStatus } from './proc.js';
import { probeSection } from './probe.js';
import { ProxyError, errorPage, proxy, readBody, requestHeaders, send } from './proxy.js';
import { probeStatus, AUDIO_ROOT_ENV, PROTON_LOGS_ENV, hasStatusCollector } from './status.js';
import { AudioHistoryError, readAudioHistory } from './audio.js';
import { ProtonError, readProtonHistory } from './proton.js';
import { readVault, requestUnlock, syncVault, VaultError } from './vault.js';
import {
  MinimaxError,
  cancelLogin,
  claimMinimaxSignin,
  harvestAccount,
  loginInProgress,
  minimaxHelperConfigured,
  readMinimax,
  readMinimaxSignin,
  refreshAccount,
  startLogin,
  switchAccount,
} from './minimax.js';
import {
  cancelCloudLogin,
  claimMinimaxSigninCloud,
  cloudLoginInProgress,
  findCloudAccountOwner,
  getCloudAccount,
  getLiveAccount,
  readMinimaxCloud,
  readMinimaxSigninCloud,
  renewCloudCredential,
  startCloudLogin,
} from './minimax-cloud.js';
import { claimLiveAccount, liveFilesFor, renewLiveAccount, switchLiveAccount, syncLiveHeadToDb, waitForSwitch } from './minimax-live.js';
import { getDevice, listDevices } from './devices.js';
import { createDeviceFetch, readRemoteSectionBase, readRemoteSectionLog, runPowerShell, SshError } from './device-ssh.js';
import { DATABASE_URL_FIX, DbUnavailableError } from './db.js';
import {
  AdcodeError,
  harvestAccount as harvestAdcode,
  openApp as openAdcode,
  readAdcode,
  readAdcodeUsage,
  refreshAccount as refreshAdcode,
  switchAccount as switchAdcode,
} from './adcode.js';
import {
  TraeError,
  harvestAccount as harvestTrae,
  openApp as openTrae,
  readTrae,
  refreshAccount as refreshTrae,
  switchAccount as switchTrae,
} from './trae.js';
import {
  AntigravityError,
  harvestAccount as harvestAntigravity,
  openApp as openAntigravity,
  readAntigravity,
  readAntigravityUsage,
  refreshAccount as refreshAntigravity,
  startAntigravityQuotaKeeper,
  switchAccount as switchAntigravity,
} from './antigravity.js';
import {
  FreebuffError,
  harvestAccount as harvestFreebuff,
  openApp as openFreebuff,
  readFreebuff,
  readFreebuffUsage,
  refreshAccount as refreshFreebuff,
  switchAccount as switchFreebuff,
} from './freebuff.js';
import {
  ChatgptError,
  forgetAccount as forgetChatgpt,
  harvestAccount as harvestChatgpt,
  readChatgpt,
  refreshAccount as refreshChatgpt,
  switchAccount as switchChatgpt,
} from './chatgpt.js';
import {
  captureAccount as captureMuse,
  closeTab as closeMuseTab,
  forgetAccount as forgetMuse,
  MuseError,
  openBlankLogin as openMuseBlank,
  openTab as openMuseTab,
  readMuse,
  relabelAccount as relabelMuse,
  switchAccount as switchMuse,
} from './muse.js';
import {
  captureAccount as captureFacebook,
  closeTab as closeFacebookTab,
  closeWindow as closeFacebookWindow,
  FacebookError,
  forgetAccount as forgetFacebook,
  openBlankLogin as openFacebookBlank,
  openTab as openFacebookTab,
  openWindow as openFacebookWindow,
  readFacebook,
  relabelAccount as relabelFacebook,
  switchAccount as switchFacebook,
} from './facebook.js';
import {
  claimQoderCheckin,
  harvestAccount as harvestQoder,
  openApp as openQoder,
  QoderError,
  readQoder,
  readQoderCheckin,
  readQoderUsage,
  refreshAccount as refreshQoder,
  switchAccount as switchQoder,
} from './qoder.js';
import {
  harvestAccount as harvestWorkBuddy,
  openApp as openWorkBuddy,
  readWorkBuddy,
  readWorkBuddyUsage,
  refreshAccount as refreshWorkBuddy,
  switchAccount as switchWorkBuddy,
  WorkBuddyError,
} from './workbuddy.js';
import { StaticSite } from './static.js';
// phase 2 (hosted monitor): auth gate + ported Wopr tabs. each mount returns
// false fast for non-matching paths; the integrator wires them here, after
// the gate, before the generic /api/ 404.
import { authenticate, mountAuthRoutes, requireAuth } from './auth.js';
import { handleLiveEvents, publishLiveEvent } from './live-events.js';
import { mountEnginePassthroughRoutes } from './engine-passthrough.js';
import { mountMailRoutes } from './mail.js';
import { mountEnrollRoutes } from './enroll.js';
import { mountPulseRoutes } from './pulse.js';
import { mountApikeysRoutes } from './apikeys.js';
import { mountSheetsRoutes } from './sheets.js';
import { mountChecklistsRoutes } from './checklists.js';
import { mountMnemoraRoutes } from './mnemora.js';
import { mountOutlookRoutes } from './outlook.js';
import { mountDevicesRoutes } from './devices.js';
import { mountPrefsRoutes } from './prefs.js';
import { mountVaultApprovalRoutes } from './vault-approvals.js';
import { PatchError, readPatches } from './patches.js';
import { readSessions, deleteSession, resumeSession, startSession, SessionsError } from './sessions.js';
import { AgentsSyncError, loadAgentsSyncConfig, readAgentsSync, runAgentsSync } from './agents-sync.js';
import {
  installRemoteSkillFromSource,
  listOnlineWorkstations,
  readRemoteAgentsMdContent,
  readRemoteAgentsSync,
  readRemoteSkillContent,
  readRemoteSkillsOverview,
  runRemoteAgentsSync,
  writeAndSyncRemoteAgentsMd,
  writeAndSyncRemoteSkill,
} from './agents-sync-remote.js';
import { loadGithubProjectConfig, readGithubProject } from './github.js';
import { DatabasesError, readNeon, readSupabase } from './databases.js';
import { DeploymentsError, readRender, readVercel, startDeploymentsKeeper } from './deployments.js';

process.on('unhandledRejection', (reason) => {
  console.error('[server] unhandled rejection caught:', reason);
});

/** health answers are reused briefly so auto-refresh does not hammer backends
 *  that spawn processes (youtube runs a process list on every probe). an
 *  explicit refresh bypasses the cache with ?fresh=1. */
// 60s: a sections fetch re-probes every status collector behind
// this cache (account-pool helpers ssh to the laptop), so the ttl
// is the floor on that egress while a tab is open. down sections
// re-probe at 30s -- faster than up, without the old 5s hammering
// of collectors that are down because the laptop is off.
const HEALTH_TTL_MS = 60_000;
const EMBED_TIMEOUT_MS = 120_000; // mail deletes can legitimately take ~90s
const STATE_COMPAT_TIMEOUT_MS = 30_000;

const ESC = '\u001b';
const C = {
  dim: `${ESC}[2m`,
  red: `${ESC}[31m`,
  green: `${ESC}[32m`,
  yellow: `${ESC}[33m`,
  cyan: `${ESC}[36m`,
  bold: `${ESC}[1m`,
  reset: `${ESC}[0m`,
};

let config: MonitorConfig;
try {
  config = loadConfig();
} catch (err) {
  const message = err instanceof ConfigError ? err.message : String((err as Error).message ?? err);
  process.stderr.write(`${C.red}${C.bold}FATAL: monitor api cannot start${C.reset}\n  ${message}\n`);
  process.exit(1);
}

const site = new StaticSite();
const healthCache = new Map<string, Awaited<ReturnType<typeof probeSection>>>();
const startedAt = new Date().toISOString();

/** How one section's health is produced, by kind:
 *  - a composite (has children) never probes itself: it IS its children.
 *  - a status section has no address, so it is read from its state files.
 *  - everything else is one http probe of SECTION_<ID>_BASE + healthPath. */
const inFlightProbes = new Map<string, Promise<SectionHealth>>();

async function probeAndCache(def: SectionDef): Promise<SectionHealth> {
  let inFlight = inFlightProbes.get(def.id);
  if (!inFlight) {
    // a section with a collector in status.ts is read from its own state
    // (files, engine, db) whatever its manifest kind -- a native section
    // has no SECTION_*_BASE to probe, and probing it anyway reports a
    // working tab down. anything without a collector gets the url probe.
    inFlight = (def.kind === 'status' || hasStatusCollector(def.id)
      ? probeStatus(def)
      : probeSection(def, config.bases.get(def.id) ?? null))
      .then((res) => {
        healthCache.set(def.id, res);
        return res;
      })
      .catch((err) => {
        const fallback: SectionHealth = {
          id: def.id,
          up: false,
          checkedAt: new Date().toISOString(),
          detail: `${def.id}: probe error -- ${err instanceof Error ? err.message : String(err)}`,
        };
        healthCache.set(def.id, fallback);
        return fallback;
      })
      .finally(() => {
        inFlightProbes.delete(def.id);
      });
    inFlightProbes.set(def.id, inFlight);
  }
  return inFlight;
}

async function healthFor(id: string, fresh: boolean): Promise<SectionHealth | null> {
  const def = sectionById(id);
  if (!def) return null;

  const kids = childrenOf(id);
  if (kids.length > 0) return compositeHealth(def, kids, fresh);

  const cached = healthCache.get(id);
  if (cached) {
    const age = Date.now() - Date.parse(cached.checkedAt);
    const ttl = cached.up ? HEALTH_TTL_MS : 30_000;
    if (!fresh && age < ttl) return cached;
    if (!fresh && cached.up) {
      void probeAndCache(def);
      return cached;
    }
  }

  return probeAndCache(def);
}

/** A composite is up when every REQUIRED child is, and its detail names
 *  whichever are not -- so one glance at the tab answers "which workflow
 *  broke". A DEFERRED child (manifest `deferred: true`) never drags the
 *  parent down: the operator chose to leave that workflow unset up, so
 *  its own chip stays honestly red while the parent reports up, with the
 *  deferred one named in the detail so the state is never hidden. The
 *  children keep their own cached results, so aggregating costs nothing. */
async function compositeHealth(
  def: SectionDef,
  kids: readonly SectionDef[],
  fresh: boolean,
): Promise<SectionHealth> {
  const checkedAt = new Date().toISOString();
  const reports = (await Promise.all(kids.map((k) => healthFor(k.id, fresh)))).filter(
    (h): h is SectionHealth => h !== null,
  );
  const byId = new Map(reports.map((h) => [h.id, h]));
  const required = kids.filter((k) => k.deferred !== true);
  const deferred = kids.filter((k) => k.deferred === true);
  const downRequired = required
    .map((k) => byId.get(k.id))
    .filter((h): h is SectionHealth => h !== undefined && !h.up);
  const downDeferred = deferred
    .map((k) => byId.get(k.id))
    .filter((h): h is SectionHealth => h !== undefined && !h.up);

  if (downRequired.length === 0) {
    return {
      id: def.id,
      up: true,
      checkedAt,
      detail:
        `${def.id}: all ${required.length} workflows up (${required.map((k) => k.label).join(', ')})` +
        (downDeferred.length > 0
          ? ` -- ${downDeferred.length} deferred: ${downDeferred.map((h) => h.detail).join('; ')}`
          : ''),
    };
  }

  return {
    id: def.id,
    up: false,
    checkedAt,
    detail: `${def.id}: ${downRequired.length} of ${required.length} workflows down --\n${downRequired
      .map((h) => `  ${h.detail}`)
      .join('\n')}`,
  };
}

async function describe(def: SectionDef, fresh: boolean): Promise<SectionDescriptor> {
  const health = await healthFor(def.id, fresh);
  const kids = childrenOf(def.id);
  return {
    id: def.id,
    label: def.label,
    short: def.short,
    kind: def.kind,
    // a direct section is framed at its own base url, not through the
    // proxy -- the web needs the address, so the api hands it over as
    // embedPath. a missing base answers null here and the health probe
    // names the missing var loudly; no silent empty frame.
    embedPath:
      def.direct === true
        ? (config.bases.get(def.id) ?? null)
        : def.kind === 'embed'
          ? `/embed/${def.id}/`
          : null,
    // intent only: whether the shell draws a log panel. the file itself is
    // config (SECTION_<ID>_LOG), resolved at request time by the logs route
    // so a missing var surfaces there, as an error, instead of hiding here.
    logs: def.logs === true,
    // a section with no health result cannot happen (healthFor only returns
    // null for an unknown id), but a silently missing health would render as
    // an unexplained blank, so say so instead.
    health: health ?? { id: def.id, up: false, detail: `${def.id}: no health could be produced`, checkedAt: new Date().toISOString() },
    // children were already probed by compositeHealth above, so pass false
    // to reuse the fresh results rather than hammering backends a second time.
    children: await Promise.all(kids.map((k) => describe(k, false))),
  };
}

/** The tree the shell renders: only tab-owning sections at the top level. */
async function descriptors(fresh: boolean): Promise<SectionDescriptor[]> {
  return Promise.all(ROOT_SECTIONS.map((def) => describe(def, fresh)));
}

/** CORS is an allowlist on purpose: a wildcard here would let any page the
 *  user visits read their mail through this api. */
function handlePreflight(req: IncomingMessage, res: ServerResponse): boolean {
  if (req.method !== 'OPTIONS') return false;
  const origin = req.headers.origin;
  if (origin && config.allowedOrigins.includes(origin)) {
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('vary', 'Origin');
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
    res.setHeader('access-control-allow-headers', 'content-type');
    res.setHeader('access-control-max-age', '600');
  }
  res.writeHead(204).end();
  return true;
}

function applyCors(req: IncomingMessage, res: ServerResponse): void {
  const origin = req.headers.origin;
  if (origin && config.allowedOrigins.includes(origin)) {
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('vary', 'Origin');
  }
}

function json(res: ServerResponse, status: number, payload: unknown): void {
  send(res, status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, JSON.stringify(payload));
}

function html(res: ServerResponse, status: number, body: string): void {
  send(res, status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }, body);
}

async function passthrough(
  req: IncomingMessage,
  res: ServerResponse,
  target: string,
  timeoutMs: number,
  onFailTitle: string,
  embedPrefix?: string,
  fetchImpl?: typeof fetch,
): Promise<void> {
  try {
    const result = await proxy({
      target,
      method: req.method ?? 'GET',
      headers: requestHeaders(req),
      body: await readBody(req),
      timeoutMs,
      embedPrefix,
      fetchImpl,
    });
    send(res, result.status, result.headers, result.body);
  } catch (err) {
    if (!(err instanceof ProxyError)) throw err;
    html(res, err.status, errorPage(onFailTitle, `${err.message}\n\n${err.hint}`, err.status));
  }
}

const NON_WORKSTATION_RE = /^(wopr|lumen-|cue-|muse|xiaomi|android|pixel|samsung)/i;

/** Pick the requested Tailnet device (?device=<id>) or the first online
 *  workstation with SSH configured. Zero hardcoded tab IDs or device names. */
async function pickOnlineWorkstation(requestedId?: string) {
  if (requestedId && requestedId.trim()) {
    const dev = await getDevice(requestedId.trim());
    if (!dev) {
      throw new SshError(`device '${requestedId.trim()}' not found on the tailnet`);
    }
    if (dev.online === false) {
      throw new SshError(`device '${dev.name}' is offline`);
    }
    if (!dev.tailscaleIp || !dev.sshUser) {
      throw new SshError(`device '${dev.name}' has no tailnet ip or ssh user configured`);
    }
    return dev;
  }
  const { devices } = await listDevices();
  const candidates = devices.filter(
    (d) => d.online === true && Boolean(d.tailscaleIp) && Boolean(d.sshUser) && !NON_WORKSTATION_RE.test(d.name),
  );
  if (candidates.length === 0) {
    throw new SshError('no online tailnet workstation with ssh available');
  }
  return candidates[0]!;
}

// ---- the two gates every state-changing route shares -----------------------
// these routes act on THIS machine (they run a helper, pop a window, swap an
// account), so they are POST-only and same-origin unless ALLOWED_ORIGINS says
// otherwise. both return true when they answered, so the caller just `return`s.

/** true when the caller must stop: a non-POST request has been answered.
 *  exported for the vault-approval mount, which shares this gate instead of
 *  duplicating it. */
export function requirePost(req: IncomingMessage, res: ServerResponse, route: string, what: string): boolean {
  if ((req.method ?? 'GET') === 'POST') return false;
  json(res, 405, {
    ok: false,
    error: `${what} is POST only`,
    fix: `send POST ${route} (the panel button does this)`,
  });
  return true;
}

/** true when the caller must stop: a page from another origin has been refused.
 *  no origin header at all (a curl, a same-origin fetch) is not a foreign page.
 *  exported for the vault-approval mount, which shares this gate. */
export function rejectForeignOrigin(req: IncomingMessage, res: ServerResponse, verb: string): boolean {
  const origin = req.headers.origin;
  const sameHost = origin ? new URL(origin).host === (req.headers.host ?? '') : true;
  if (origin && !sameHost && !config.allowedOrigins.includes(origin)) {
    json(res, 403, {
      ok: false,
      error: `origin ${origin} may not ${verb} on this machine`,
      fix: 'add it to ALLOWED_ORIGINS in apps/api/.env only if this shell is legitimately hosted elsewhere',
    });
    return true;
  }
  return false;
}

/** the per-account panel actions post { email }. an absent or unparseable body
 *  is a loud failure -- the helper's own email check then rejects an empty one
 *  with the reason, instead of acting on a guessed account. */
async function readEmail(req: IncomingMessage): Promise<string | undefined> {
  const raw = await readBody(req);
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8')) as unknown;
  } catch (err) {
    throw new MinimaxError(
      `the account action sent a body that is not json -- ${(err as Error).message}`,
      'the panel posts {"email":"<account email>"}',
    );
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new MinimaxError(
      `the account action sent ${JSON.stringify(parsed)} instead of an object`,
      'the panel posts {"email":"<account email>"}',
    );
  }
  const email = (parsed as { email?: unknown }).email;
  if (email !== undefined && typeof email !== 'string') {
    throw new MinimaxError(
      `the account action sent email as ${JSON.stringify(email)}`,
      'email must be a plain string -- profiles are keyed by account email',
    );
  }
  return email;
}

/** the Muse panel posts { email } too, but its own error class: a Muse profile
 * is keyed by the name it was captured under, which is an account address in
 * practice -- the same shape, its own message. */
async function readMuseProfile(req: IncomingMessage): Promise<string | undefined> {
  const raw = await readBody(req);
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8')) as unknown;
  } catch (err) {
    throw new MuseError(
      `the Muse action sent a body that is not json -- ${(err as Error).message}`,
      'the panel posts {"email":"<account email>"}',
    );
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new MuseError(
      `the Muse action sent ${JSON.stringify(parsed)} instead of an object`,
      'the panel posts {"email":"<account email>"}',
    );
  }
  const email = (parsed as { email?: unknown }).email;
  if (email !== undefined && typeof email !== 'string') {
    throw new MuseError(
      `the Muse action sent email as ${JSON.stringify(email)}`,
      'email must be a plain string -- profiles are keyed by the name they were captured under',
    );
  }
  return email;
}

/** the facebook panel posts { email } too, but its own error class: a facebook
 * profile is keyed by the display name it was captured under -- the same
 * shape, its own message. */
async function readFacebookProfile(req: IncomingMessage): Promise<string | undefined> {
  const raw = await readBody(req);
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8')) as unknown;
  } catch (err) {
    throw new FacebookError(
      `the facebook action sent a body that is not json -- ${(err as Error).message}`,
      'the panel posts {"email":"<account name>"}',
    );
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new FacebookError(
      `the facebook action sent ${JSON.stringify(parsed)} instead of an object`,
      'the panel posts {"email":"<account name>"}',
    );
  }
  const email = (parsed as { email?: unknown }).email;
  if (email !== undefined && typeof email !== 'string') {
    throw new FacebookError(
      `the facebook action sent email as ${JSON.stringify(email)}`,
      'email must be a plain string -- profiles are keyed by the name they were captured under',
    );
  }
  return email;
}

/**
 * The relabel route posts { email, newName }: the account to rename and the new
 * label. BOTH are required -- a rename with no new label is not a rename, and
 * guessing one would silently overwrite a name the operator never chose.
 */
async function readMuseRename(req: IncomingMessage): Promise<{ email: string; newName: string }> {
  const raw = await readBody(req);
  if (!raw) {
    throw new MuseError(
      'renaming a Muse account sent no body',
      'the panel posts {"email":"<current label>","newName":"<new label>"}',
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8')) as unknown;
  } catch (err) {
    throw new MuseError(
      `the Muse relabel sent a body that is not json -- ${(err as Error).message}`,
      'the panel posts {"email":"<current label>","newName":"<new label>"}',
    );
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new MuseError(
      `the Muse relabel sent ${JSON.stringify(parsed)} instead of an object`,
      'the panel posts {"email":"<current label>","newName":"<new label>"}',
    );
  }
  const row = parsed as { email?: unknown; newName?: unknown };
  if (typeof row.email !== 'string' || !row.email.trim()) {
    throw new MuseError(
      `the Muse relabel sent email as ${JSON.stringify(row.email)}`,
      'email is the CURRENT label of the account to rename',
    );
  }
  if (typeof row.newName !== 'string' || !row.newName.trim()) {
    throw new MuseError(
      `the Muse relabel sent newName as ${JSON.stringify(row.newName)}`,
      'newName is the label the account should carry from now on',
    );
  }
  return { email: row.email.trim(), newName: row.newName.trim() };
}

/**
 * The facebook relabel route posts the same { email, newName } shape, with its
 * own error class: a facebook profile is keyed by the display name it was
 * captured under.
 */
async function readFacebookRename(req: IncomingMessage): Promise<{ email: string; newName: string }> {
  const raw = await readBody(req);
  if (!raw) {
    throw new FacebookError(
      'renaming a facebook account sent no body',
      'the panel posts {"email":"<current label>","newName":"<new label>"}',
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8')) as unknown;
  } catch (err) {
    throw new FacebookError(
      `the facebook relabel sent a body that is not json -- ${(err as Error).message}`,
      'the panel posts {"email":"<current label>","newName":"<new label>"}',
    );
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new FacebookError(
      `the facebook relabel sent ${JSON.stringify(parsed)} instead of an object`,
      'the panel posts {"email":"<current label>","newName":"<new label>"}',
    );
  }
  const row = parsed as { email?: unknown; newName?: unknown };
  if (typeof row.email !== 'string' || !row.email.trim()) {
    throw new FacebookError(
      `the facebook relabel sent email as ${JSON.stringify(row.email)}`,
      'email is the CURRENT label of the account to rename',
    );
  }
  if (typeof row.newName !== 'string' || !row.newName.trim()) {
    throw new FacebookError(
      `the facebook relabel sent newName as ${JSON.stringify(row.newName)}`,
      'newName is the label the account should carry from now on',
    );
  }
  return { email: row.email.trim(), newName: row.newName.trim() };
}

/**
 * The agents.md run route takes an optional body: {"includeMuse":true} asks
 * for the one target that is written through a real browser tab. an absent
 * body means "no browser" -- the safe default, because a panel must never
 * open a window on the user's desktop without them saying yes.
 */
async function readIncludeMuse(req: IncomingMessage): Promise<boolean> {
  const raw = await readBody(req);
  if (!raw || raw.length === 0) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8')) as unknown;
  } catch (err) {
    throw new AgentsSyncError(
      `the sync run sent a body that is not json -- ${(err as Error).message}`,
      'the panel posts {"includeMuse":true} or nothing at all',
    );
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AgentsSyncError(
      `the sync run sent ${JSON.stringify(parsed)} instead of an object`,
      'the panel posts {"includeMuse":true} or nothing at all',
    );
  }
  const value = (parsed as { includeMuse?: unknown }).includeMuse;
  if (value === undefined) return false;
  if (typeof value !== 'boolean') {
    throw new AgentsSyncError(
      `the sync run sent includeMuse as ${JSON.stringify(value)}`,
      'includeMuse is a boolean -- true asks for the browser pass, false leaves it out',
    );
  }
  return value;
}

/** the account label for the pools whose key is the account address -- or the
 *  uid, when the account carries no address (workbuddy). the body field is
 *  `account`; a body that still says `email` is read too, so an older panel
 *  keeps working. */
async function readAccountLabel(req: IncomingMessage): Promise<string | undefined> {
  const raw = await readBody(req);
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8')) as unknown;
  } catch (err) {
    throw new MinimaxError(
      `the account action sent a body that is not json -- ${(err as Error).message}`,
      'the panel posts {"account":"<account label>"}',
    );
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new MinimaxError(
      `the account action sent ${JSON.stringify(parsed)} instead of an object`,
      'the panel posts {"account":"<account label>"}',
    );
  }
  const body = parsed as { account?: unknown; email?: unknown };
  const label = body.account !== undefined ? body.account : body.email;
  if (label !== undefined && typeof label !== 'string') {
    throw new MinimaxError(
      `the account action sent the account label as ${JSON.stringify(label)}`,
      'the account label must be a plain string -- profiles are keyed by the account address',
    );
  }
  return label as string | undefined;
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (handlePreflight(req, res)) return;
  applyCors(req, res);

  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
  const path = url.pathname;
  const method = req.method ?? 'GET';

  // ---- phase 2: auth gate + ported mounts --------------------------------
  // auth routes first (login/callback/logout/session are public), then the
  // gate: everything else -- all routes incl. GETs and /embed/* -- needs a
  // session or the machine bearer. preflight already returned above, so an
  // OPTIONS probe never 401s.
  if (await mountAuthRoutes(req, res)) return;
  if (!(await requireAuth(req, res))) return;

  if (path === '/api/events' && method === 'GET') {
    handleLiveEvents(req, res);
    return;
  }

  if (method === 'POST' && path.startsWith('/api/')) {
    res.on('finish', () => {
      if (res.statusCode < 400) {
        const topic = path.split('/')[2] || 'health';
        publishLiveEvent(topic);
        if (topic !== 'health') publishLiveEvent('health');
      }
    });
  }

  // engine passthrough first: /health + /pubsub are public (isPublicPath)
  // and proxied to the engine running beside the api in the same
  // deployment -- Render's health check + Google's Pub/Sub push land here.
  if (await mountEnginePassthroughRoutes(req, res)) return;
  // ported Wopr tabs (each mount returns false fast for non-matching paths).
  // createdBy is the session email for the api-key audit label; the machine
  // bearer has no email, so it falls back to the truthful 'shell'.
  if (await mountMailRoutes(req, res)) return;
  if (await mountEnrollRoutes(req, res)) return;
  if (await mountPulseRoutes(req, res)) return;
  const sessionAuth = await authenticate(req);
  const sessionEmail = sessionAuth.kind === 'session' ? sessionAuth.session.email : undefined;
  if (await mountApikeysRoutes(req, res, { createdBy: sessionEmail })) return;
  if (await mountSheetsRoutes(req, res, path)) return;
  if (await mountChecklistsRoutes(req, res, path)) return;
  if (await mountMnemoraRoutes(req, res, path)) return;
  if (await mountOutlookRoutes(req, res, path)) return;
  if (await mountDevicesRoutes(req, res, path)) return;
  if (await mountPrefsRoutes(req, res, path)) return;
  // vault unlock approvals (relay model): the queue the engine owns, proxied
  // for the shell. the mount is origin-gated + POST-only on its approval
  // routes; the session email rides along as approvedBy.
  if (await mountVaultApprovalRoutes(req, res, { sessionEmail, requirePost, rejectForeignOrigin })) return;

  // ---- api ---------------------------------------------------------------
  if (path === '/api/health') {
    json(res, 200, { ok: true, service: 'monitor-api', startedAt, sections: SECTIONS.length, envFile: config.envFile });
    return;
  }

  if (path === '/api/sections' && method === 'GET') {
    json(res, 200, { ok: true, sections: await descriptors(url.searchParams.has('fresh')) });
    return;
  }

  const single = path.match(/^\/api\/sections\/([^/]+)\/health$/);
  if (single && method === 'GET') {
    const id = single[1] as string;
    if (!sectionById(id)) {
      json(res, 404, { ok: false, error: `unknown section "${id}"`, known: SECTIONS.map((s) => s.id) });
      return;
    }
    const health = await healthFor(id, url.searchParams.has('fresh'));
    json(res, health?.up ? 200 : 503, { ok: Boolean(health?.up), health });
    return;
  }

  // log tail: the file behind a `logs: true` section, read by seeking. a
  // missing var or file answers with { error, fix } -- never an empty 200,
  // because a blank panel is exactly the silence this shell forbids.
  const logsRoute = path.match(/^\/api\/sections\/([^/]+)\/logs$/);
  if (logsRoute && method === 'GET') {
    const id = logsRoute[1] as string;
    const def = sectionById(id);
    if (!def) {
      json(res, 404, { ok: false, error: `unknown section "${id}"`, known: SECTIONS.map((s) => s.id) });
      return;
    }
    if (!def.logs) {
      json(res, 404, {
        ok: false,
        error: `${id} does not declare a log: its manifest entry has no logs: true`,
        fix: `add logs: true to "${id}" in packages/contracts/src/manifest.ts and set ${logEnvName(id)} in ${config.envFile}`,
      });
      return;
    }
    const file = config.logs.get(id) ?? null;
    if (!file) {
      try {
        const dev = await pickOnlineWorkstation(url.searchParams.get('device') ?? undefined);
        const options = parseTailParams(url.searchParams);
        const remote = await readRemoteSectionLog(dev, logEnvName(id), procEnvName(id), options.since);
        json(res, 200, { ok: true, id, device: dev.name, ...remote });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        json(res, 502, {
          ok: false,
          error: `${logEnvName(id)} is not set locally in ${config.envFile}, and remote workstation lookup failed: ${msg}`,
          fix: `ensure an online tailnet workstation has ${logEnvName(id)} set in its monitor/apps/api/.env, or pass ?device=<name>`,
        });
      }
      return;
    }
    try {
      const options = parseTailParams(url.searchParams);
      const tail = await readLogTail(file, options);
      // the RUNNING/STOPPED chip rides along with the tail: a missing needle
      // or a failed scan is reported INSIDE this 200 (proc.error/fix) so the
      // log itself keeps streaming while the header states the exact fix.
      const needle = config.procs.get(id) ?? null;
      let proc: ProcStatus | { error: string; fix: string };
      if (!needle) {
        proc = {
          error: `${procEnvName(id)} is not set in ${config.envFile}, so ${id}'s RUNNING/STOPPED chip has no needle to scan for`,
          fix: `set ${procEnvName(id)} to the workflow's script name (e.g. run-title-batch.ps1), then restart the api`,
        };
      } else {
        try {
          proc = await readProcStatus(needle);
        } catch (err) {
          if (!(err instanceof ProcError)) throw err;
          proc = { error: err.message, fix: err.hint };
        }
      }
      json(res, 200, { ok: true, id, ...tail, proc });
    } catch (err) {
      if (!(err instanceof LogError)) throw err;
      json(res, err.status, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // proton switching history: parsed from the desktop client's own logs. a
  // missing var or unreadable folder is { error, fix }, never an empty list.
  if (path === '/api/proton/history' && method === 'GET') {
    const dir = process.env[PROTON_LOGS_ENV]?.trim();
    if (!dir) {
      json(res, 501, {
        ok: false,
        error: `${PROTON_LOGS_ENV} is not set in ${config.envFile}, so there is no Proton VPN log folder to read`,
        fix: `set ${PROTON_LOGS_ENV} to %LOCALAPPDATA%\\Proton\\Proton VPN\\Logs (expanded), then restart the api`,
      });
      return;
    }
    try {
      json(res, 200, { ok: true, ...(await readProtonHistory(dir)) });
    } catch (err) {
      if (!(err instanceof ProtonError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // vault: the bitwarden cli's own answer, plus the transition log the cli
  // does not keep. "locked" is a normal state and still answers 200 -- the
  // panel renders it. only a cli that cannot answer is { error, fix }.
  if (path === '/api/vault/status' && method === 'GET') {
    try {
      json(res, 200, { ok: true, ...(await readVault(url.searchParams.get('fresh') === '1')) });
    } catch (err) {
      if (!(err instanceof VaultError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // unlock request: opens the helper's console window on this machine. a
  // REQUEST, never an unlock -- the master password is typed into that window
  // and the helper writes the session key. origin-gated, because a random page
  // POSTing here would pop a password prompt on the user's desktop.
  if (path === '/api/vault/unlock') {
    if (requirePost(req, res, '/api/vault/unlock', 'vault unlock')) return;
    if (rejectForeignOrigin(req, res, 'trigger an unlock')) return;
    try {
      const raw = await readBody(req);
      let identity: { agent?: string; model?: string; context?: string } | undefined;
      if (raw) {
        try {
          const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
          if (parsed && typeof parsed === 'object') {
            identity = {
              agent: typeof parsed.agent === 'string' ? parsed.agent : undefined,
              model: typeof parsed.model === 'string' ? parsed.model : undefined,
              context: typeof parsed.context === 'string' ? parsed.context : undefined,
            };
          }
        } catch {}
      }
      json(res, 202, { ok: true, ...(await requestUnlock(identity)) });
    } catch (err) {
      if (!(err instanceof VaultError)) throw err;
      json(res, 501, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // sync now: refreshes the cli's local cache using the shared guard ladder
  // (bitwarden.com\sync-if-stale.ps1). state-changing like unlock, so it is
  // POST-only and origin-gated. a locked vault, a failed sync or a stale-token
  // sign-out all come back as 200 with the helper's own message -- the panel
  // prints it verbatim, and "nothing to do" must not look like a transport error.
  if (path === '/api/vault/sync') {
    if (requirePost(req, res, '/api/vault/sync', 'vault sync')) return;
    if (rejectForeignOrigin(req, res, 'sync the vault')) return;
    try {
      json(res, 200, await syncVault());
    } catch (err) {
      if (!(err instanceof VaultError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // minimax: the whole account system is the MiniMax helper's answer -- the
  // live sign-in, every stored profile, whether the desktop app is running.
  // "nobody signed in" and "this token expired" are NORMAL states and still
  // answer 200 with the verdict in the payload; only a helper that cannot run
  // (missing SECTION_MINIMAX_HELPER, no pwsh, unparseable json) is { error, fix }.
  // patched vendor binaries: every app we byte-patched on this machine and the
  // sentinels that prove the patch is still in the live file. `reverted` is a
  // real fault, so the payload stays 200 and the panel goes red on purpose --
  // the route answers whether or not the patch survived. ?fresh=1 forces a full
  // byte re-scan; the 20s health poll never does, it replays the persisted
  // fingerprints, so the tab costs a handful of stat() calls per refresh.
  if (path === '/api/patches' && method === 'GET') {
    try {
      json(res, 200, { ok: true, ...(await readPatches(url.searchParams.get('fresh') === '1')) });
    } catch (err) {
      if (!(err instanceof PatchError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // free-pi's session logs. GET lists what is on disk right now; the POST is the
  // resume button, which spawns a terminal here, so it is POST-only AND
  // same-origin like the other routes that touch this machine. the route can
  // only launch an id that readSessions() just found, so it is not a runner.
  if (path === '/api/sessions' && method === 'GET') {
    try {
      json(res, 200, { ok: true, ...(await readSessions()) });
    } catch (err) {
      if (!(err instanceof SessionsError)) throw err;
      json(res, err.status, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  if (path === '/api/sessions/resume') {
    if (requirePost(req, res, '/api/sessions/resume', 'resuming a free-pi session')) return;
    if (rejectForeignOrigin(req, res, 'resume a free-pi session')) return;
    try {
      const rawBody = await readBody(req);
      const body = rawBody && rawBody.length > 0 ? (JSON.parse(rawBody.toString('utf8')) as { id?: unknown }) : null;
      const id = typeof body?.id === 'string' ? body.id.trim() : '';
      if (!id) {
        json(res, 400, {
          ok: false,
          error: 'no session id in the request body',
          fix: 'send {"id":"<session id>"} -- the tab sends the id from the row it lists',
        });
        return;
      }
      json(res, 200, { ok: true, ...(await resumeSession(id)) });
    } catch (err) {
      if (!(err instanceof SessionsError)) throw err;
      json(res, err.status, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // start a brand-new session in a folder you pick, or in your home folder.
  // same POST-only + same-origin gate as resume: it spawns a terminal process.
  if (path === '/api/sessions/start') {
    if (requirePost(req, res, '/api/sessions/start', 'starting a new free-pi session')) return;
    if (rejectForeignOrigin(req, res, 'start a free-pi session')) return;
    try {
      const rawBody = await readBody(req);
      const body = rawBody && rawBody.length > 0 ? (JSON.parse(rawBody.toString('utf8')) as { cwd?: unknown }) : null;
      json(res, 200, { ok: true, ...(await startSession(body?.cwd)) });
    } catch (err) {
      if (!(err instanceof SessionsError)) throw err;
      json(res, err.status, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // deleting a session moves its jsonl to the recycle bin. same POST-only +
  // same-origin gate as resume, because it destroys a file on this machine.
  if (path === '/api/sessions/delete') {
    if (requirePost(req, res, '/api/sessions/delete', 'deleting a free-pi session')) return;
    if (rejectForeignOrigin(req, res, 'delete a free-pi session')) return;
    try {
      const rawBody = await readBody(req);
      const body = rawBody && rawBody.length > 0 ? (JSON.parse(rawBody.toString('utf8')) as { id?: unknown }) : null;
      const id = typeof body?.id === 'string' ? body.id.trim() : '';
      if (!id) {
        json(res, 400, {
          ok: false,
          error: 'no session id in the request body',
          fix: 'send {"id":"<session id>"} -- the tab sends the id from the row it lists',
        });
        return;
      }
      json(res, 200, { ok: true, ...(await deleteSession(id)) });
    } catch (err) {
      if (!(err instanceof SessionsError)) throw err;
      json(res, err.status, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // the agents.md sync: one source file copied into every harness that reads
  // rules, plus ~/.agents/skills synced across tools and online workstations.
  // when SECTION_AGENTS_MD_SOURCE is not set locally (e.g. Render), routes
  // operate directly on online Tailnet workstations via SSH.
  if (path === '/api/agents-sync') {
    if (method === 'GET') {
      const requestedDevice = url.searchParams.get('device')?.trim() || '';
      try {
        if (!requestedDevice) {
          try {
            const report = await readAgentsSync(loadAgentsSyncConfig());
            json(res, 200, report);
            return;
          } catch (localErr) {
            if (!(localErr instanceof AgentsSyncError)) throw localErr;
          }
        }
        const devs = await listOnlineWorkstations();
        const target = requestedDevice
          ? devs.find((d) => d.id === requestedDevice || d.name.toLowerCase() === requestedDevice.toLowerCase())
          : devs[0];
        if (!target) {
          json(res, 502, {
            ok: false,
            error: requestedDevice
              ? `workstation '${requestedDevice}' is offline or not found`
              : 'no online Tailnet workstation found for agents-sync',
            fix: 'turn on a Tailnet workstation with SSH running (or set SECTION_AGENTS_MD_SOURCE locally)',
          });
          return;
        }
        const remote = await readRemoteAgentsSync(target);
        json(res, 200, { ...remote, workstations: devs.map((d) => d.name) });
      } catch (err) {
        if (err instanceof AgentsSyncError) {
          json(res, 502, { ok: false, error: err.message, fix: err.hint });
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        json(res, 502, { ok: false, error: msg, fix: 'check Tailnet SSH connectivity to an online workstation' });
      }
      return;
    }
    json(res, 405, { ok: false, error: 'the sync state is GET only', fix: `send GET ${path}` });
    return;
  }

  if (path === '/api/agents-sync/content') {
    if (method === 'GET') {
      const requestedDevice = url.searchParams.get('device')?.trim() || '';
      try {
        const devs = await listOnlineWorkstations();
        const target = requestedDevice
          ? devs.find((d) => d.id === requestedDevice || d.name.toLowerCase() === requestedDevice.toLowerCase())
          : devs[0];
        if (!target) {
          json(res, 502, {
            ok: false,
            error: requestedDevice
              ? `workstation '${requestedDevice}' is offline or not found`
              : 'no online Tailnet workstation found',
            fix: 'turn on a Tailnet workstation with SSH running',
          });
          return;
        }
        const payload = await readRemoteAgentsMdContent(target);
        json(res, 200, payload);
      } catch (err) {
        if (err instanceof AgentsSyncError) {
          json(res, 502, { ok: false, error: err.message, fix: err.hint });
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        json(res, 502, { ok: false, error: msg, fix: 'check Tailnet SSH connectivity to an online workstation' });
      }
      return;
    }
    json(res, 405, { ok: false, error: 'reading AGENTS.md content is GET only', fix: `send GET ${path}` });
    return;
  }

  if (path === '/api/agents-sync/save') {
    if (requirePost(req, res, '/api/agents-sync/save', 'saving and syncing AGENTS.md')) return;
    if (rejectForeignOrigin(req, res, 'save and sync AGENTS.md')) return;
    try {
      const buf = await readBody(req);
      const raw = (buf ? buf.toString('utf8') : '').trim();
      const parsed = (raw ? JSON.parse(raw) : {}) as { content?: unknown; includeMuse?: unknown };
      if (typeof parsed.content !== 'string') {
        json(res, 400, { ok: false, error: 'missing string field "content"', fix: 'send JSON { content, includeMuse? }' });
        return;
      }
      const devs = await listOnlineWorkstations();
      if (devs.length === 0) {
        json(res, 502, {
          ok: false,
          error: 'no online Tailnet workstation found to save AGENTS.md',
          fix: 'turn on at least one Tailnet workstation with SSH running',
        });
        return;
      }
      const result = await writeAndSyncRemoteAgentsMd(devs, parsed.content, Boolean(parsed.includeMuse));
      json(res, result.ok ? 200 : 502, result);
    } catch (err) {
      if (err instanceof AgentsSyncError) {
        json(res, 502, { ok: false, error: err.message, fix: err.hint });
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      json(res, 502, { ok: false, error: msg, fix: 'check Tailnet SSH connectivity and disk permissions' });
    }
    return;
  }

  if (path === '/api/agents-sync/skills') {
    if (method === 'GET') {
      const requestedDevice = url.searchParams.get('device')?.trim() || '';
      try {
        const devs = await listOnlineWorkstations();
        const target = requestedDevice
          ? devs.find((d) => d.id === requestedDevice || d.name.toLowerCase() === requestedDevice.toLowerCase())
          : devs[0];
        if (!target) {
          json(res, 502, {
            ok: false,
            error: requestedDevice
              ? `workstation '${requestedDevice}' is offline or not found`
              : 'no online Tailnet workstation found',
            fix: 'turn on a Tailnet workstation with SSH running',
          });
          return;
        }
        const overview = await readRemoteSkillsOverview(target, devs.map((d) => d.name));
        json(res, 200, overview);
      } catch (err) {
        if (err instanceof AgentsSyncError) {
          json(res, 502, { ok: false, error: err.message, fix: err.hint });
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        json(res, 502, { ok: false, error: msg, fix: 'check Tailnet SSH connectivity to an online workstation' });
      }
      return;
    }
    json(res, 405, { ok: false, error: 'reading skills overview is GET only', fix: `send GET ${path}` });
    return;
  }

  if (path === '/api/agents-sync/skills/save') {
    if (requirePost(req, res, '/api/agents-sync/skills/save', 'saving and syncing a skill')) return;
    if (rejectForeignOrigin(req, res, 'save and sync a skill')) return;
    try {
      const buf = await readBody(req);
      const raw = (buf ? buf.toString('utf8') : '').trim();
      const parsed = (raw ? JSON.parse(raw) : {}) as { name?: unknown; content?: unknown };
      if (typeof parsed.name !== 'string' || typeof parsed.content !== 'string') {
        json(res, 400, { ok: false, error: 'missing "name" or "content" string', fix: 'send JSON { name, content }' });
        return;
      }
      const devs = await listOnlineWorkstations();
      if (devs.length === 0) {
        json(res, 502, {
          ok: false,
          error: 'no online Tailnet workstation found to save skill',
          fix: 'turn on at least one Tailnet workstation with SSH running',
        });
        return;
      }
      const result = await writeAndSyncRemoteSkill(devs, parsed.name, parsed.content);
      json(res, result.ok ? 200 : 502, result);
    } catch (err) {
      if (err instanceof AgentsSyncError) {
        json(res, 502, { ok: false, error: err.message, fix: err.hint });
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      json(res, 502, { ok: false, error: msg, fix: 'check skill name and Tailnet SSH connectivity' });
    }
    return;
  }

  if (path === '/api/agents-sync/skills/install') {
    if (requirePost(req, res, '/api/agents-sync/skills/install', 'installing a skill')) return;
    if (rejectForeignOrigin(req, res, 'install a skill')) return;
    try {
      const buf = await readBody(req);
      const raw = (buf ? buf.toString('utf8') : '').trim();
      const parsed = (raw ? JSON.parse(raw) : {}) as { source?: unknown };
      if (typeof parsed.source !== 'string' || !parsed.source.trim()) {
        json(res, 400, { ok: false, error: 'missing "source" string', fix: 'send JSON { source }' });
        return;
      }
      const devs = await listOnlineWorkstations();
      if (devs.length === 0) {
        json(res, 502, {
          ok: false,
          error: 'no online Tailnet workstation found to install skill',
          fix: 'turn on at least one Tailnet workstation with SSH running',
        });
        return;
      }
      const result = await installRemoteSkillFromSource(devs, parsed.source);
      json(res, result.ok ? 200 : 502, result);
    } catch (err) {
      if (err instanceof AgentsSyncError) {
        json(res, 502, { ok: false, error: err.message, fix: err.hint });
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      json(res, 502, { ok: false, error: msg, fix: 'check skill source URL/repo and Tailnet SSH connectivity' });
    }
    return;
  }

  if (path.startsWith('/api/agents-sync/skills/')) {
    if (method === 'GET') {
      const skillName = decodeURIComponent(path.slice('/api/agents-sync/skills/'.length));
      const requestedDevice = url.searchParams.get('device')?.trim() || '';
      try {
        const devs = await listOnlineWorkstations();
        const target = requestedDevice
          ? devs.find((d) => d.id === requestedDevice || d.name.toLowerCase() === requestedDevice.toLowerCase())
          : devs[0];
        if (!target) {
          json(res, 502, {
            ok: false,
            error: requestedDevice
              ? `workstation '${requestedDevice}' is offline or not found`
              : 'no online Tailnet workstation found',
            fix: 'turn on a Tailnet workstation with SSH running',
          });
          return;
        }
        const payload = await readRemoteSkillContent(target, skillName);
        json(res, 200, payload);
      } catch (err) {
        if (err instanceof AgentsSyncError) {
          json(res, 502, { ok: false, error: err.message, fix: err.hint });
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        json(res, 502, { ok: false, error: msg, fix: 'check skill name and Tailnet SSH connectivity' });
      }
      return;
    }
    json(res, 405, { ok: false, error: 'reading a skill is GET only', fix: `send GET ${path}` });
    return;
  }

  if (path === '/api/agents-sync/run') {
    if (requirePost(req, res, '/api/agents-sync/run', 'running the agents.md sync')) return;
    if (rejectForeignOrigin(req, res, 'run the agents.md sync')) return;
    try {
      // the body is optional. it asks for the one target that drives a real
      // browser tab, and the panel only sends it after the user said yes.
      const includeMuse = await readIncludeMuse(req);
      try {
        const run = await runAgentsSync(loadAgentsSyncConfig(), { includeMuse });
        json(res, run.ok ? 200 : 502, run);
        return;
      } catch (localErr) {
        if (!(localErr instanceof AgentsSyncError)) throw localErr;
      }
      const devs = await listOnlineWorkstations();
      if (devs.length === 0) {
        json(res, 502, {
          ok: false,
          error: 'no online Tailnet workstation found to run agents-sync',
          fix: 'turn on at least one Tailnet workstation with SSH running',
        });
        return;
      }
      const run = await runRemoteAgentsSync(devs, includeMuse);
      json(res, run.ok ? 200 : 502, run);
    } catch (err) {
      if (err instanceof AgentsSyncError) {
        json(res, 502, { ok: false, error: err.message, fix: err.hint });
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      json(res, 502, { ok: false, error: msg, fix: 'check Tailnet SSH connectivity to an online workstation' });
    }
    return;
  }

  // one github project's status: the live probe of its own health endpoint
  // plus its watchdog's report. the project is named by the section id, so
  // the next project joins as a manifest entry and its own env vars.
  if (path.startsWith('/api/github/') && method === 'GET') {
    const wanted = decodeURIComponent(path.slice('/api/github/'.length)).replace(/\/+$/, '');
    const id = wanted.startsWith('github-') ? wanted : `github-${wanted}`;
    const def = sectionById(id);
    if (!def) {
      json(res, 404, {
        ok: false,
        error: `no github project called "${wanted}"`,
        fix: `add it to packages/contracts/src/manifest.ts as a child of the github tab (id "${id}")`,
      });
      return;
    }
    try {
      json(res, 200, { ok: true, ...(await readGithubProject(loadGithubProjectConfig(id, def.label))) });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      json(res, 502, { ok: false, error: message, fix: `check ${id}'s SECTION_* vars in apps/api/.env` });
    }
    return;
  }

  if (path === '/api/minimax/devices' && method === 'GET') {
    try {
      const payload = await listDevices();
      const nonWorkstation = /^(wopr|lumen-|cue-|muse|xiaomi|android|pixel|samsung)/i;
      const targets = payload.devices.filter((d) => Boolean(d.sshUser) && !nonWorkstation.test(d.name));
      const ps = [
        `$ErrorActionPreference = 'Stop'`,
        `$ProgressPreference = 'SilentlyContinue'`,
        `$exe1 = Join-Path $env:LOCALAPPDATA 'Programs\\MiniMax Code\\MiniMax Code.exe'`,
        `$exe2 = Join-Path $env:LOCALAPPDATA 'minimax-code\\MiniMax Code.exe'`,
        `$mmDir = Join-Path $env:USERPROFILE '.minimax'`,
        `$installed = (Test-Path -LiteralPath $exe1) -or (Test-Path -LiteralPath $exe2) -or (Test-Path -LiteralPath $mmDir)`,
        `$running = [bool](Get-Process -Name '*MiniMax*' -ErrorAction SilentlyContinue)`,
        `$email = ''`,
        `$gen = ''`,
        `$authRoot = Join-Path $mmDir 'auth'`,
        `if (Test-Path -LiteralPath $authRoot) {`,
        `  $sf = Get-ChildItem -LiteralPath $authRoot -Filter 'auth-state.json' -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1`,
        `  if ($sf) {`,
        `    try {`,
        `      $sj = Get-Content -Raw $sf.FullName | ConvertFrom-Json`,
        `      if ($null -ne $sj.generation) { $gen = [string]$sj.generation }`,
        `    } catch {}`,
        `  }`,
        `}`,
        `Write-Output ("MM|" + [int]$installed + "|" + [int]$running + "|" + $email + "|" + $gen)`,
      ].join('\n');

      const cloudReport = minimaxHelperConfigured() ? null : await readMinimaxCloud(false).catch(() => null);
      const devices = await Promise.all(
        targets.map(async (d) => {
          if (!d.tailscaleIp || !d.sshUser || d.online !== true) {
            return {
              id: d.id,
              name: d.name,
              ip: d.tailscaleIp,
              online: false,
              installed: null as boolean | null,
              appRunning: false,
              liveEmail: null as string | null,
              detail: 'offline on tailnet',
            };
          }
          try {
            const out = await runPowerShell({ host: d.tailscaleIp, username: d.sshUser }, ps, 12_000);
            const line = out.stdout
              .split(/\r?\n/)
              .map((l) => l.trim())
              .find((l) => l.startsWith('MM|'));
            if (!line) {
              return {
                id: d.id,
                name: d.name,
                ip: d.tailscaleIp,
                online: true,
                installed: null as boolean | null,
                appRunning: false,
                liveEmail: null as string | null,
                detail: (out.stderr || out.stdout || `exit ${out.code}`).trim().slice(0, 120),
              };
            }
            const [, instStr, runStr, emailStr, genStr] = line.split('|');
            const installed = instStr === '1';
            const appRunning = runStr === '1';
            const genNum = genStr && /^\d+$/.test(genStr.trim()) ? Number(genStr.trim()) : null;
            let liveEmail = emailStr?.trim() || null;
            if (!liveEmail && installed && cloudReport) {
              const matchedByGen = genNum !== null
                ? cloudReport.profiles.find((p) => p.generation === genNum)
                : null;
              liveEmail = matchedByGen?.email ?? (d.name === 'laptop-main' ? cloudReport.live.email : null);
            }
            return {
              id: d.id,
              name: d.name,
              ip: d.tailscaleIp,
              online: true,
              installed,
              appRunning,
              liveEmail,
              detail: installed
                ? `${appRunning ? 'app running' : 'app stopped'}${liveEmail ? ` · ${liveEmail}` : ''}`
                : 'not installed',
            };
          } catch (err) {
            return {
              id: d.id,
              name: d.name,
              ip: d.tailscaleIp,
              online: true,
              installed: null as boolean | null,
              appRunning: false,
              liveEmail: null as string | null,
              detail: err instanceof Error ? err.message.slice(0, 120) : String(err),
            };
          }
        }),
      );
      json(res, 200, { ok: true, devices, checkedAt: new Date().toISOString() });
    } catch (err) {
      json(res, 502, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        fix: 'check tailnet status on the devices tab',
      });
    }
    return;
  }

  if (path === '/api/minimax/status' && method === 'GET') {
    try {
      const fresh = url.searchParams.has('fresh');
      const report = minimaxHelperConfigured()
        ? await readMinimax(fresh)
        : await readMinimaxCloud(fresh);
      json(res, 200, {
        ok: true,
        ...report,
        loginHelperRunning: minimaxHelperConfigured() ? loginInProgress() : cloudLoginInProgress(),
      });
    } catch (err) {
      if (err instanceof DbUnavailableError) {
        json(res, 503, { ok: false, error: err.message, fix: DATABASE_URL_FIX });
        return;
      }
      if (!(err instanceof MinimaxError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // daily check-in: reads every profile's sign-in panel. Not a cheap GET -- a
  // lapsed profile's token is rotated to read it -- so both readers
  // single-flight it with the actions and cache it for minutes;
  // ?fresh=1 forces a re-read. Two readers, one route: the laptop runs
  // the helper (minimax.ts), the cloud runs the DB runner
  // (minimax-cloud.ts) -- the helper env var is the switch, and the
  // laptop path never touches a cloud-owned chain.
  if (path === '/api/minimax/signin' && method === 'GET') {
    try {
      const fresh = url.searchParams.has('fresh');
      const report = minimaxHelperConfigured()
        ? await readMinimaxSignin(fresh)
        : await readMinimaxSigninCloud(fresh, {
            onLiveLapsed: async (email) => {
              await renewLiveAccount(email);
            },
          });
      json(res, 200, { ok: true, ...report });
    } catch (err) {
      if (err instanceof DbUnavailableError) {
        json(res, 503, { ok: false, error: err.message, fix: DATABASE_URL_FIX });
        return;
      }
      if (!(err instanceof MinimaxError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // claim today's check-in reward for one account. A repeat claim is a safe
  // no-op: MiniMax answers claim_result 2 and the helper reports alreadyClaimed.
  // The router asks the DB who owns this chain first: a cloud row claims
  // through the Linux runner, a laptop-only row is refused loudly (the
  // cloud stores no token for the live account), and no row at all falls
  // through to the helper path -- which is how the laptop still claims
  // accounts that were never imported. A dead database must not break
  // the laptop path, so when the helper IS configured a DB failure also
  // falls through; on the cloud (no helper) it answers the 503 directly.
  // A LIVE row claims through the live claim (minimax-live.ts): it syncs
  // the head from the laptop first, claims, then writes the new head
  // back into the laptop files -- a plain claim would rotate the db
  // head and leave the running app on a spent token.
  if (path === '/api/minimax/signin-claim') {
    if (requirePost(req, res, '/api/minimax/signin-claim', 'claiming a MiniMax daily check-in')) return;
    if (rejectForeignOrigin(req, res, 'claim a MiniMax daily check-in')) return;
    try {
      const rawBody = await readBody(req);
      let email: string | undefined;
      let deviceId: string | undefined;
      if (rawBody) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawBody.toString('utf8')) as unknown;
        } catch (err) {
          throw new MinimaxError(
            `the account action sent a body that is not json -- ${(err as Error).message}`,
            'the panel posts {"email":"<account email>","deviceId":"<tailnet device id>"}',
          );
        }
        if (parsed && typeof parsed === 'object') {
          const obj = parsed as Record<string, unknown>;
          if (typeof obj['email'] === 'string') email = obj['email'];
          if (typeof obj['deviceId'] === 'string') deviceId = obj['deviceId'].trim();
        }
      }

      if (deviceId === 'cloud') {
        json(res, 400, {
          ok: false,
          error: 'claiming from the cloud server is disabled to avoid shared datacenter IP correlation',
          fix: 'select an online Tailnet device (e.g. laptop-main) from the device dropdown.',
        });
        return;
      }

      let deviceFetch: typeof fetch | undefined;
      if (deviceId) {
        const dev = await getDevice(deviceId);
        if (!dev) {
          json(res, 400, {
            ok: false,
            error: `device "${deviceId}" is not on the tailnet`,
            fix: 'select an online Tailnet device from the dropdown.',
          });
          return;
        }
        if (dev.online === false) {
          json(res, 502, {
            ok: false,
            error: `${dev.name} is offline on the tailnet`,
            fix: 'turn on the device (with Tailscale + SSH running) or pick another online device.',
          });
          return;
        }
        deviceFetch = createDeviceFetch(dev);
      }

      let owner: 'cloud' | 'laptop' | null = null;
      let isLive = false;
      try {
        owner = email ? await findCloudAccountOwner(email) : null;
        if (owner === 'cloud' && email) {
          const row = await getCloudAccount(email);
          isLive = row?.isLive === true;
        }
      } catch (err) {
        if (!(err instanceof DbUnavailableError)) throw err;
        if (!minimaxHelperConfigured()) {
          json(res, 503, { ok: false, error: err.message, fix: DATABASE_URL_FIX });
          return;
        }
        // laptop: the database is down, but the helper path below still works.
      }
      if (owner === 'laptop') {
        json(res, 502, {
          ok: false,
          error: `${email} is the sign-in MiniMax Code is holding on the laptop -- the cloud stores no token for it`,
          fix: 'sync the live head into the db once (POST /api/minimax/live-sync), then claim it from the cloud.',
        });
        return;
      }
      if (isLive) {
        await waitForSwitch();
        json(res, 200, await claimLiveAccount(email, deviceFetch ? { fetchFn: deviceFetch } : {}));
        return;
      }
      json(
        res,
        200,
        owner === 'cloud'
          ? await claimMinimaxSigninCloud(email, deviceFetch ? { fetchFn: deviceFetch } : {})
          : await claimMinimaxSignin(email),
      );
    } catch (err) {
      if (err instanceof DbUnavailableError) {
        json(res, 503, { ok: false, error: err.message, fix: DATABASE_URL_FIX });
        return;
      }
      if (err instanceof SshError) {
        json(res, 502, { ok: false, error: err.message, fix: 'check Tailscale + OpenSSH on the selected device' });
        return;
      }
      if (!(err instanceof MinimaxError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // batch daily check-in for agents/cron: claims all non-claimed accounts in one request.
  if (path === '/api/minimax/signin-claim-all') {
    if (requirePost(req, res, '/api/minimax/signin-claim-all', 'claiming all MiniMax daily check-ins')) return;
    if (rejectForeignOrigin(req, res, 'claim all MiniMax daily check-ins')) return;
    try {
      const rawBody = await readBody(req);
      let deviceId: string | undefined;
      let fresh = true;
      if (rawBody) {
        const parsed = JSON.parse(rawBody.toString('utf8')) as unknown;
        if (parsed && typeof parsed === 'object') {
          const obj = parsed as Record<string, unknown>;
          if (typeof obj['deviceId'] === 'string') deviceId = obj['deviceId'].trim();
          if (typeof obj['fresh'] === 'boolean') fresh = obj['fresh'];
        }
      }

      if (deviceId === 'cloud') {
        json(res, 400, {
          ok: false,
          error: 'claiming from the cloud server is disabled to avoid shared datacenter IP correlation',
          fix: 'omit deviceId to auto-select an online Tailnet workstation, or pass e.g. "laptop-main".',
        });
        return;
      }

      const helperMode = minimaxHelperConfigured();
      let resolvedDeviceId = deviceId || null;
      let deviceFetch: typeof fetch | undefined;
      if (!helperMode) {
        const allDevices = await listDevices();
        const nonWorkstation = /^(wopr|lumen-|cue-|muse|xiaomi|android|pixel|samsung)/i;
        const dev = deviceId
          ? allDevices.devices.find((d) => d.id === deviceId || d.name === deviceId)
          : allDevices.devices.find((d) => Boolean(d.sshUser) && d.online === true && !nonWorkstation.test(d.name));
        if (!dev) {
          json(res, deviceId ? 400 : 502, {
            ok: false,
            error: deviceId ? `device "${deviceId}" is not on the tailnet` : 'no online Tailnet workstation found',
            fix: 'turn on a Tailnet workstation (with Tailscale + SSH running) and retry.',
          });
          return;
        }
        if (dev.online === false) {
          json(res, 502, {
            ok: false,
            error: `${dev.name} is offline on the tailnet`,
            fix: 'turn on the device (with Tailscale + SSH running) or pick another online device.',
          });
          return;
        }
        resolvedDeviceId = dev.id;
        deviceFetch = createDeviceFetch(dev);
      }

      const report = helperMode
        ? await readMinimaxSignin(fresh)
        : await readMinimaxSigninCloud(fresh);
      const targets = report.rows.filter((r) => r.status !== 'claimed');

      let claimedCount = 0;
      let alreadyCount = 0;
      let failedCount = 0;
      let pointsAdded = 0;
      const results: Array<{
        email: string;
        status: 'claimed' | 'already-claimed' | 'failed';
        points?: number | null;
        dayNo?: number | null;
        message?: string;
        error?: string;
      }> = [];

      for (const row of targets) {
        try {
          let outcome: Awaited<ReturnType<typeof claimMinimaxSigninCloud>>;
          if (helperMode) {
            outcome = await claimMinimaxSignin(row.email);
          } else {
            const acc = await getCloudAccount(row.email);
            if (acc?.owner === 'laptop') {
              throw new MinimaxError(
                `${row.email} is laptop-owned -- sync live head first`,
                'run POST /api/minimax/live-sync first',
              );
            }
            if (acc?.isLive) {
              await waitForSwitch();
              outcome = await claimLiveAccount(row.email, deviceFetch ? { fetchFn: deviceFetch } : {});
            } else {
              outcome = await claimMinimaxSigninCloud(row.email, deviceFetch ? { fetchFn: deviceFetch } : {});
            }
          }
          if (outcome.alreadyClaimed) {
            alreadyCount += 1;
            results.push({
              email: row.email,
              status: 'already-claimed',
              points: outcome.points ?? null,
              dayNo: outcome.dayNo ?? null,
              message: outcome.message,
            });
          } else {
            claimedCount += 1;
            pointsAdded += outcome.points ?? 0;
            results.push({
              email: row.email,
              status: 'claimed',
              points: outcome.points ?? null,
              dayNo: outcome.dayNo ?? null,
              message: outcome.message,
            });
          }
        } catch (err) {
          failedCount += 1;
          results.push({
            email: row.email,
            status: 'failed',
            error: err instanceof Error ? err.message : String(err),
          });
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }

      if (claimedCount > 0) {
        if (helperMode) {
          await readMinimaxSignin(true).catch(() => null);
        } else {
          await readMinimaxSigninCloud(true).catch(() => null);
        }
      }

      json(res, 200, {
        ok: true,
        deviceId: resolvedDeviceId,
        total: report.rows.length,
        attempted: targets.length,
        claimedCount,
        alreadyCount,
        failedCount,
        pointsAdded,
        results,
      });
    } catch (err) {
      if (err instanceof DbUnavailableError) {
        json(res, 503, { ok: false, error: err.message, fix: DATABASE_URL_FIX });
        return;
      }
      if (err instanceof SshError) {
        json(res, 502, { ok: false, error: err.message, fix: 'check Tailscale + OpenSSH on the selected device' });
        return;
      }
      if (!(err instanceof MinimaxError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // switch the LIVE account from the cloud: banks the outgoing head
  // into the db first, renews the target when lapsed, flips is_live,
  // then installs the target chain into the laptop's live files over
  // ssh and verifies the app picks it up (minimax-live.ts). the old
  // /api/minimax/use route below is the laptop helper's switch, for
  // accounts that were never imported.
  if (path === '/api/minimax/switch-live') {
    if (requirePost(req, res, '/api/minimax/switch-live', 'switching the live MiniMax account from the cloud')) return;
    if (rejectForeignOrigin(req, res, 'switch the live MiniMax account')) return;
    try {
      json(res, 200, await switchLiveAccount(await readEmail(req)));
    } catch (err) {
      if (err instanceof DbUnavailableError) {
        json(res, 503, { ok: false, error: err.message, fix: DATABASE_URL_FIX });
        return;
      }
      if (!(err instanceof MinimaxError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // one-time live-head sync: capture the laptop's live chain into the
  // db (owner='cloud', is_live=true). no rotation happens -- the head
  // is copied as-is. the store's guard refuses when the db head is
  // newer or belongs to another chain, and then nothing is overwritten.
  if (path === '/api/minimax/live-sync') {
    if (requirePost(req, res, '/api/minimax/live-sync', 'syncing the live MiniMax head into the db')) return;
    if (rejectForeignOrigin(req, res, 'sync the live MiniMax head')) return;
    try {
      const synced = await syncLiveHeadToDb();
      json(res, 200, { ok: true, ...synced, message: `synced the live head for ${synced.email} (generation ${synced.generation}) into the db -- the live account is cloud-owned now.` });
    } catch (err) {
      if (err instanceof DbUnavailableError) {
        json(res, 503, { ok: false, error: err.message, fix: DATABASE_URL_FIX });
        return;
      }
      if (!(err instanceof MinimaxError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // which account is live right now, from the db (is_live) and the
  // laptop's own current.json -- the two must agree, and when they do
  // not the detail says so instead of picking one.
  if (path === '/api/minimax/live' && method === 'GET') {
    try {
      const row = await getLiveAccount();
      const files = await liveFilesFor();
      const snap = await files.readLive();
      const agree = row?.email === snap.currentProfile;
      json(res, 200, {
        ok: true,
        liveEmail: row?.email ?? null,
        laptopProfile: snap.currentProfile,
        agree,
        signedIn: snap.signedIn,
        torn: snap.torn,
        generation: snap.generation,
        detail: !row
          ? 'no live row in the db yet -- sync the live head once (POST /api/minimax/live-sync).'
          : !agree
            ? `the db says the live account is ${row.email}, but the laptop says ${snap.currentProfile ?? 'none'} -- sync the live head once (POST /api/minimax/live-sync) before switching.`
            : `${row.email} is live on the laptop and in the db.`,
      });
    } catch (err) {
      if (err instanceof DbUnavailableError) {
        json(res, 503, { ok: false, error: err.message, fix: DATABASE_URL_FIX });
        return;
      }
      if (!(err instanceof MinimaxError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // switch: swaps the live auth files to a stored profile. the helper banks the
  // outgoing account first, so this loses nothing -- but it rotates a token, so
  // minimax.ts runs one action at a time and a second press gets a clear "still
  // running" instead of queueing a burn.
  if (path === '/api/minimax/use') {
    if (requirePost(req, res, '/api/minimax/use', 'switching MiniMax accounts')) return;
    if (rejectForeignOrigin(req, res, 'switch MiniMax accounts')) return;
    try {
      json(res, 200, await switchAccount(await readEmail(req)));
    } catch (err) {
      if (!(err instanceof MinimaxError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // refresh: renew one profile's access token through the device endpoint,
  // without touching which account is live. same single-flight rule as use.
  if (path === '/api/minimax/refresh') {
    if (requirePost(req, res, '/api/minimax/refresh', 'renewing a MiniMax token')) return;
    if (rejectForeignOrigin(req, res, 'renew a MiniMax token')) return;
    try {
      const email = await readEmail(req);
      if (minimaxHelperConfigured()) {
        json(res, 200, await refreshAccount(email));
        return;
      }
      if (!email || !email.trim()) {
        throw new MinimaxError('renewing a MiniMax token needs an account email', 'pass {"email":"<account email>"}');
      }
      const acc = await getCloudAccount(email);
      if (!acc) {
        throw new MinimaxError(`${email} is not in minimax_accounts`, 'import the profile first.');
      }
      if (acc.owner === 'laptop') {
        throw new MinimaxError(
          `${email} is laptop-owned -- sync live head first`,
          'run POST /api/minimax/live-sync first',
        );
      }
      if (acc.isLive) {
        json(res, 200, await renewLiveAccount(email));
      } else {
        const renewed = await renewCloudCredential(email);
        json(res, 200, {
          ok: true,
          action: 'refreshed',
          profile: email,
          generation: renewed.generation,
          message: `renewed ${email} (generation ${renewed.generation}).`,
        });
      }
    } catch (err) {
      if (err instanceof DbUnavailableError) {
        json(res, 503, { ok: false, error: err.message, fix: DATABASE_URL_FIX });
        return;
      }
      if (err instanceof SshError) {
        json(res, 502, { ok: false, error: err.message, fix: 'check Tailscale + OpenSSH on laptop-main' });
        return;
      }
      if (!(err instanceof MinimaxError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // adopt the sign-in the app is holding right now: for "I signed in inside
  // MiniMax Code by hand and this account is not a profile yet". the helper
  // matches the live credential to a profile it already knows; when nothing
  // matches, MiniMax itself has no email to offer for a google-bound account, so
  // the panel sends the address and the helper keys the profile by it.
  if (path === '/api/minimax/harvest') {
    if (requirePost(req, res, '/api/minimax/harvest', 'banking the live MiniMax sign-in')) return;
    if (rejectForeignOrigin(req, res, 'bank a MiniMax account')) return;
    try {
      json(res, 200, await harvestAccount(await readEmail(req)));
    } catch (err) {
      if (!(err instanceof MinimaxError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // add account: launches the helper's device-code sign-in and returns 202
  // immediately -- the approval happens in the browser, on the user's account,
  // and the panel reads the phase file (login in the status payload) on its
  // next poll. the api never waits, and never sees a credential.
  if (path === '/api/minimax/login') {
    if (requirePost(req, res, '/api/minimax/login', 'adding a MiniMax account')) return;
    if (rejectForeignOrigin(req, res, 'start a MiniMax sign-in')) return;
    try {
      const email = await readEmail(req);
      if (minimaxHelperConfigured()) {
        json(res, 202, { ok: true, ...(await startLogin(email)) });
      } else {
        const result = await startCloudLogin(email, async (_em, cred, gen) => {
          const files = await liveFilesFor();
          await files.acquireLock();
          try {
            await files.installLive(cred, gen);
          } finally {
            await files.releaseLock().catch(() => undefined);
          }
        });
        json(res, 202, { ok: true, ...result });
      }
    } catch (err) {
      if (!(err instanceof MinimaxError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // cancel: abort a waiting add-account request. the api owns the helper child
  // process login spawned, so it kills it directly and drops the phase file --
  // no helper verb, one place to fix. refuses when the sign-in already landed
  // (authorized / needs-name): that is a live credential, not a pending request.
  if (path === '/api/minimax/cancel-login') {
    if (requirePost(req, res, '/api/minimax/cancel-login', 'cancelling a MiniMax sign-in request')) return;
    if (rejectForeignOrigin(req, res, 'cancel a MiniMax sign-in request')) return;
    try {
      json(res, 200, minimaxHelperConfigured() ? await cancelLogin() : await cancelCloudLogin());
    } catch (err) {
      if (!(err instanceof MinimaxError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // adcode: same shape as minimax, different app. ADCode keeps one Firebase
  // identity per data dir and reads it once per launch, so `use` closes the
  // IDE, swaps the account files and reopens it. every rule about which files
  // travel with an account lives in adcode.bluethenics.com\adcode-account.ps1
  // (the private repo).
  // "nobody signed in" and "the live sign-in is anonymous" are NORMAL states
  // and still answer 200; only a helper that cannot run is { error, fix }.
  if (path === '/api/adcode/status' && method === 'GET') {
    try {
      json(res, 200, { ok: true, ...(await readAdcode(url.searchParams.has('fresh'))) });
    } catch (err) {
      if (!(err instanceof AdcodeError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // ai usage: the allowance ADCode's own usage dialog shows -- a rolling
  // session window (credits.plan.sessionHours) and a weekly one. reading it
  // mints an id token from the profile's refresh chain, which does not rotate
  // in this project, so it writes nothing; adcode.ts still single-flights it
  // and caches a minute per profile instead of riding the 10s poll.
  // ?profile=<email> picks one (default: the active profile), ?fresh=1 re-reads.
  if (path === '/api/adcode/usage' && method === 'GET') {
    try {
      const profile = url.searchParams.get('profile') ?? undefined;
      json(res, 200, { ok: true, ...(await readAdcodeUsage(profile, url.searchParams.has('fresh'))) });
    } catch (err) {
      if (!(err instanceof AdcodeError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // switch: closes ADCode, banks the outgoing account, installs the target and
  // reopens the app. one action at a time -- two switches on one data dir is
  // how a refresh chain is burned.
  if (path === '/api/adcode/use') {
    if (requirePost(req, res, '/api/adcode/use', 'switching ADCode accounts')) return;
    if (rejectForeignOrigin(req, res, 'switch ADCode accounts')) return;
    try {
      json(res, 200, await switchAdcode(await readEmail(req)));
    } catch (err) {
      if (!(err instanceof AdcodeError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // refresh: renew one stored profile's chain through Firebase without
  // switching. refused while that profile is live AND the app is running -- the
  // app owns the chain then.
  if (path === '/api/adcode/refresh') {
    if (requirePost(req, res, '/api/adcode/refresh', 'renewing an ADCode token')) return;
    if (rejectForeignOrigin(req, res, 'renew an ADCode token')) return;
    try {
      json(res, 200, await refreshAdcode(await readEmail(req)));
    } catch (err) {
      if (!(err instanceof AdcodeError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // bank the sign-in ADCode is holding: for "I just signed in inside ADCode by
  // hand". the email comes from Firebase's lookup, and an anonymous account has
  // none -- the helper refuses it and names the link-first fix.
  if (path === '/api/adcode/harvest') {
    if (requirePost(req, res, '/api/adcode/harvest', 'banking the live ADCode sign-in')) return;
    if (rejectForeignOrigin(req, res, 'bank an ADCode account')) return;
    try {
      json(res, 200, await harvestAdcode(await readEmail(req)));
    } catch (err) {
      if (!(err instanceof AdcodeError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // open: starts ADCode so the human can sign in inside it. no device-code flow
  // exists in ADCode's bundle, so this plus `harvest` is the "add account" path.
  if (path === '/api/adcode/open') {
    if (requirePost(req, res, '/api/adcode/open', 'opening ADCode')) return;
    if (rejectForeignOrigin(req, res, 'open ADCode')) return;
    try {
      json(res, 200, await openAdcode());
    } catch (err) {
      if (!(err instanceof AdcodeError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // trae: same shape as minimax and adcode, different app. Trae is a VS Code
  // fork whose entire session is ONE token file that the app itself rewrites,
  // and it is read once per launch -- so `use` closes the IDE, installs the
  // profile's token and reopens it. every rule about which files travel with
  // an account, and why a sign-in the auth service cannot name is refused,
  // lives in the trae helper (SECTION_TRAE_HELPER -> trae.ai\trae-account.ps1,
  // the private repo, beside the Trae notes -- not a mainframe helper).
  // "no token on this machine" and "the live sign-in has no address on it" are
  // NORMAL states and still answer 200; only a helper that cannot run is
  // { error, fix }.
  if (path === '/api/trae/status' && method === 'GET') {
    try {
      json(res, 200, { ok: true, ...(await readTrae(url.searchParams.has('fresh'))) });
    } catch (err) {
      if (!(err instanceof TraeError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // switch: closes Trae, banks the outgoing account, renews the target token,
  // installs it and reopens the app. one action at a time -- two switches on
  // one token file is how the outgoing account's newest token gets lost.
  if (path === '/api/trae/use') {
    if (requirePost(req, res, '/api/trae/use', 'switching Trae accounts')) return;
    if (rejectForeignOrigin(req, res, 'switch Trae accounts')) return;
    try {
      json(res, 200, await switchTrae(await readEmail(req)));
    } catch (err) {
      if (!(err instanceof TraeError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // refresh: mint a fresh token for one stored profile without switching.
  // refused while that profile is live AND Trae is running -- the app owns the
  // live file then and rewrites it on its own schedule.
  if (path === '/api/trae/refresh') {
    if (requirePost(req, res, '/api/trae/refresh', 'renewing a Trae token')) return;
    if (rejectForeignOrigin(req, res, 'renew a Trae token')) return;
    try {
      json(res, 200, await refreshTrae(await readEmail(req)));
    } catch (err) {
      if (!(err instanceof TraeError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // bank the sign-in Trae is holding: for "I just signed in inside Trae by
  // hand". the email comes from the auth service's own lookup, and a sign-in
  // it cannot name has none -- the helper refuses it and names the fix.
  if (path === '/api/trae/harvest') {
    if (requirePost(req, res, '/api/trae/harvest', 'banking the live Trae sign-in')) return;
    if (rejectForeignOrigin(req, res, 'bank a Trae account')) return;
    try {
      json(res, 200, await harvestTrae(await readEmail(req)));
    } catch (err) {
      if (!(err instanceof TraeError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // open: starts Trae so the human can sign in inside it. no device-code flow
  // exists in Trae's bundle, so this plus `harvest` is the "add account" path.
  if (path === '/api/trae/open') {
    if (requirePost(req, res, '/api/trae/open', 'opening Trae')) return;
    if (rejectForeignOrigin(req, res, 'open Trae')) return;
    try {
      json(res, 200, await openTrae());
    } catch (err) {
      if (!(err instanceof TraeError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // antigravity: same shape as minimax, adcode and trae, different app.
  // Antigravity keeps ONE google credential in the windows credential manager
  // (target `gemini:antigravity`), the language server reads it once per
  // launch and rewrites it whenever it refreshes -- so `use` closes the IDE,
  // installs the profile's credential and reopens it. every rule about which
  // files travel with an account, and why a sign-in that names no account is
  // refused, lives in the antigravity helper (SECTION_ANTIGRAVITY_HELPER ->
  // antigravity.google\antigravity-account.ps1, the private repo, beside the
  // Antigravity notes -- not a mainframe helper). "no credential on this
  // machine" and "the live sign-in names no account" are NORMAL states and
  // still answer 200; only a helper that cannot run is { error, fix }.
  if (path === '/api/antigravity/status' && method === 'GET') {
    try {
      json(res, 200, { ok: true, ...(await readAntigravity(url.searchParams.has('fresh'))) });
    } catch (err) {
      if (!(err instanceof AntigravityError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // switch: closes Antigravity, renews the target token, installs it in the
  // credential manager and reopens the app. one action at a time -- two
  // switches on one credential is how the outgoing account's newest token
  // gets lost.
  if (path === '/api/antigravity/use') {
    if (requirePost(req, res, '/api/antigravity/use', 'switching Antigravity accounts')) return;
    if (rejectForeignOrigin(req, res, 'switch Antigravity accounts')) return;
    try {
      json(res, 200, await switchAntigravity(await readEmail(req)));
    } catch (err) {
      if (!(err instanceof AntigravityError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // refresh: mint a fresh access token for one stored profile without
  // switching. refused while that profile is live AND Antigravity is running
  // -- the app owns the credential then and rewrites it on its own schedule.
  if (path === '/api/antigravity/refresh') {
    if (requirePost(req, res, '/api/antigravity/refresh', 'renewing an Antigravity token')) return;
    if (rejectForeignOrigin(req, res, 'renew an Antigravity token')) return;
    try {
      json(res, 200, await refreshAntigravity(await readEmail(req)));
    } catch (err) {
      if (!(err instanceof AntigravityError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // bank the sign-in Antigravity is holding: for "I just signed in inside
  // Antigravity by hand". the credential carries its own account address, and
  // a sign-in that names no account has none -- the helper refuses it and
  // names the fix.
  if (path === '/api/antigravity/harvest') {
    if (requirePost(req, res, '/api/antigravity/harvest', 'banking the live Antigravity sign-in')) return;
    if (rejectForeignOrigin(req, res, 'bank an Antigravity account')) return;
    try {
      json(res, 200, await harvestAntigravity(await readEmail(req)));
    } catch (err) {
      if (!(err instanceof AntigravityError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // open: starts Antigravity so the human can sign in inside it. no device-code
  // flow exists in Antigravity's bundle, so this plus `harvest` is the "add
  // account" path.
  if (path === '/api/antigravity/open') {
    if (requirePost(req, res, '/api/antigravity/open', 'opening Antigravity')) return;
    if (rejectForeignOrigin(req, res, 'open Antigravity')) return;
    try {
      json(res, 200, await openAntigravity());
    } catch (err) {
      if (!(err instanceof AntigravityError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // usage: the quota card Antigravity draws for itself -- the shared weekly
  // limits and, per model, what is left of them and when they refill. it is
  // read out of the RUNNING ide's language server, so with Antigravity closed
  // the helper refuses and the answer is { error, fix } -- never a made-up
  // number. ?fresh=1 re-reads instead of taking the short cache.
  if (path === '/api/antigravity/usage' && method === 'GET') {
    try {
      json(res, 200, { ok: true, ...(await readAntigravityUsage(url.searchParams.has('fresh'))) });
    } catch (err) {
      if (!(err instanceof AntigravityError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // Qoder keeps ONE sign-in in the vs code secret store
  // (%APPDATA%\Qoder\User\globalStorage\state.vscdb -- the chromium os_crypt
  // blob under secret://aicoding.auth.userInfo), and the ide holds that
  // database open while it runs -- so `use` closes the ide, writes the target's
  // three rows and reopens it. the ide reads its secrets at start-up, so it
  // comes up as the other account. every rule about that lives in the qoder
  // helper (SECTION_QODER_HELPER -> qoder.com\qoder-account.ps1, the private
  // repo, beside the Qoder notes -- not a mainframe helper).
  // "no sign-in on this machine" is a NORMAL state and still answers 200;
  // only a helper that cannot run is { error, fix }.
  if (path === '/api/qoder/status' && method === 'GET') {
    try {
      json(res, 200, { ok: true, ...(await readQoder(url.searchParams.has('fresh'))) });
    } catch (err) {
      if (!(err instanceof QoderError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // switch: closes Qoder, writes the target's three secret rows into the state
  // database and reopens the ide. one action at a time -- two switches on one
  // sign-in is how the wrong account ends up installed.
  if (path === '/api/qoder/use') {
    if (requirePost(req, res, '/api/qoder/use', 'switching Qoder accounts')) return;
    if (rejectForeignOrigin(req, res, 'switch Qoder accounts')) return;
    try {
      json(res, 200, await switchQoder(await readEmail(req)));
    } catch (err) {
      if (!(err instanceof QoderError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // refresh: re-read the live account out of the secure store. a banked
  // account that is not the live one cannot be read -- qoder's account api
  // refuses the stored device token -- and the helper says so out loud.
  if (path === '/api/qoder/refresh') {
    if (requirePost(req, res, '/api/qoder/refresh', 're-reading a Qoder account')) return;
    if (rejectForeignOrigin(req, res, 're-read a Qoder account')) return;
    try {
      json(res, 200, await refreshQoder(await readEmail(req)));
    } catch (err) {
      if (!(err instanceof QoderError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // bank the sign-in Qoder is holding: for "I just signed in inside Qoder by
  // hand". the sign-in carries its own account address, and a sign-in that
  // names no account has none -- the helper refuses it and names the fix.
  if (path === '/api/qoder/harvest') {
    if (requirePost(req, res, '/api/qoder/harvest', 'banking the live Qoder sign-in')) return;
    if (rejectForeignOrigin(req, res, 'bank a Qoder account')) return;
    try {
      json(res, 200, await harvestQoder(await readEmail(req)));
    } catch (err) {
      if (!(err instanceof QoderError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // open: starts Qoder so the human can sign in inside it.
  if (path === '/api/qoder/open') {
    if (requirePost(req, res, '/api/qoder/open', 'opening Qoder')) return;
    if (rejectForeignOrigin(req, res, 'open Qoder')) return;
    try {
      json(res, 200, await openQoder());
    } catch (err) {
      if (!(err instanceof QoderError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // usage: the live account's credits -- what the ide itself wrote into its
  // own store. ?fresh=1 re-reads instead of taking the short cache.
  if (path === '/api/qoder/usage' && method === 'GET') {
    try {
      json(res, 200, { ok: true, ...(await readQoderUsage(url.searchParams.has('fresh'))) });
    } catch (err) {
      if (!(err instanceof QoderError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // the daily credit: qoder grants credits a day and the account claims them
  // against the campaigns api -- a host that answers the DEVICE token the pool
  // banks, unlike the account api (which answers 401 for it). so a banked
  // account's daily credit CAN be read and claimed, even though its credit
  // quota cannot. ?fresh=1 re-reads instead of taking the minute-long cache.
  if (path === '/api/qoder/checkin' && method === 'GET') {
    try {
      json(res, 200, { ok: true, ...(await readQoderCheckin(url.searchParams.has('fresh'))) });
    } catch (err) {
      if (!(err instanceof QoderError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // claim: one account's daily credits. POST only, same-origin, one at a time.
  if (path === '/api/qoder/claim') {
    if (requirePost(req, res, '/api/qoder/claim', 'claiming a Qoder daily credit')) return;
    if (rejectForeignOrigin(req, res, 'claim a Qoder daily credit')) return;
    try {
      json(res, 200, await claimQoderCheckin(await readEmail(req)));
    } catch (err) {
      if (!(err instanceof QoderError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // WorkBuddy keeps ONE signed-in account in ONE file
  // (%LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth\workbuddy-desktop-ai.info
  // -- the sealed session, whose tokens are an aes-256-gcm envelope keyed by a
  // secret only the app's own electron build can produce). the pool never
  // decrypts a token: it banks the sealed file verbatim and puts it back when
  // that account is wanted again. workbuddy watches that folder and reconciles
  // itself when the file changes, so the switch needs no restart. every rule
  // about that lives in the workbuddy helper (SECTION_WORKBUDDY_HELPER ->
  // workbuddy.ai\workbuddy-account.ps1, the private repo, beside the
  // WorkBuddy notes -- not a mainframe helper).
  // "no signed-in account on this machine" is a NORMAL state and still answers
  // 200; only a helper that cannot run is { error, fix }.
  if (path === '/api/workbuddy/status' && method === 'GET') {
    try {
      json(res, 200, { ok: true, ...(await readWorkBuddy(url.searchParams.has('fresh'))) });
    } catch (err) {
      if (!(err instanceof WorkBuddyError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // switch: writes the target's sealed session back into place and the running
  // app reconciles itself into that account. one action at a time -- two
  // switches on one sign-in is how the wrong account ends up installed.
  if (path === '/api/workbuddy/use') {
    if (requirePost(req, res, '/api/workbuddy/use', 'switching WorkBuddy accounts')) return;
    if (rejectForeignOrigin(req, res, 'switch WorkBuddy accounts')) return;
    try {
      json(res, 200, await switchWorkBuddy(await readAccountLabel(req)));
    } catch (err) {
      if (!(err instanceof WorkBuddyError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // refresh: re-read the live account out of the session file. a banked
  // account that is not the live one cannot be read -- the allowance is read
  // with the running app's own session -- and the helper says so out loud.
  if (path === '/api/workbuddy/refresh') {
    if (requirePost(req, res, '/api/workbuddy/refresh', 're-reading a WorkBuddy account')) return;
    if (rejectForeignOrigin(req, res, 're-read a WorkBuddy account')) return;
    try {
      json(res, 200, await refreshWorkBuddy(await readAccountLabel(req)));
    } catch (err) {
      if (!(err instanceof WorkBuddyError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // bank the account WorkBuddy is signed in as: for "I just signed in inside
  // WorkBuddy by hand". the session names its own account, and a session that
  // names none has none -- the helper refuses it and names the fix.
  if (path === '/api/workbuddy/harvest') {
    if (requirePost(req, res, '/api/workbuddy/harvest', 'banking the live WorkBuddy account')) return;
    if (rejectForeignOrigin(req, res, 'bank a WorkBuddy account')) return;
    try {
      json(res, 200, await harvestWorkBuddy(await readAccountLabel(req)));
    } catch (err) {
      if (!(err instanceof WorkBuddyError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // open: starts WorkBuddy so the human can sign in inside it.
  if (path === '/api/workbuddy/open') {
    if (requirePost(req, res, '/api/workbuddy/open', 'opening WorkBuddy')) return;
    if (rejectForeignOrigin(req, res, 'open WorkBuddy')) return;
    try {
      json(res, 200, await openWorkBuddy());
    } catch (err) {
      if (!(err instanceof WorkBuddyError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // usage: the live account's allowance, read through the running app's own
  // request pipe -- the session token only exists inside the app.
  // ?fresh=1 re-reads instead of taking the short cache.
  if (path === '/api/workbuddy/usage' && method === 'GET') {
    try {
      json(res, 200, { ok: true, ...(await readWorkBuddyUsage(url.searchParams.has('fresh'))) });
    } catch (err) {
      if (!(err instanceof WorkBuddyError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // Freebuff keeps ONE sign-in in its own secure store
  // (~/.config\freebuff-desktop\state.json.auth-secrets.json -- the chromium
  // os_crypt blob under auth/sha256("https://www.codebuff.com")), and the app
  // caches it and rewrites it whenever it refreshes -- so `use` closes the
  // app, installs the target's sign-in (the secure store AND the cli's
  // credentials) and reopens it. the hosted workspace takes its web session
  // from the sign-in that is installed, so the whole desktop becomes the
  // other account. every rule about that lives in the freebuff helper
  // (SECTION_FREEBUFF_HELPER -> freebuff.com\freebuff-account.ps1, the
  // private repo, beside the Freebuff notes -- not a mainframe helper).
  // "no sign-in on this machine" is a NORMAL state and still answers 200;
  // only a helper that cannot run is { error, fix }.
  if (path === '/api/freebuff/status' && method === 'GET') {
    try {
      json(res, 200, { ok: true, ...(await readFreebuff(url.searchParams.has('fresh'))) });
    } catch (err) {
      if (!(err instanceof FreebuffError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // switch: closes Freebuff, installs the target's sign-in in the secure
  // store and in the cli's credentials, and reopens the app. one action at a
  // time -- two switches on one sign-in is how the wrong account ends up
  // installed.
  if (path === '/api/freebuff/use') {
    if (requirePost(req, res, '/api/freebuff/use', 'switching Freebuff accounts')) return;
    if (rejectForeignOrigin(req, res, 'switch Freebuff accounts')) return;
    try {
      json(res, 200, await switchFreebuff(await readEmail(req)));
    } catch (err) {
      if (!(err instanceof FreebuffError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // refresh: re-read one stored account's own allowance. the token travels
  // with the account, so this works with the app closed.
  if (path === '/api/freebuff/refresh') {
    if (requirePost(req, res, '/api/freebuff/refresh', 're-reading a Freebuff allowance')) return;
    if (rejectForeignOrigin(req, res, 're-read a Freebuff allowance')) return;
    try {
      json(res, 200, await refreshFreebuff(await readEmail(req)));
    } catch (err) {
      if (!(err instanceof FreebuffError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // bank the sign-in Freebuff is holding: for "I just signed in inside
  // Freebuff by hand". the sign-in carries its own account address, and a
  // sign-in that names no account has none -- the helper refuses it and
  // names the fix.
  if (path === '/api/freebuff/harvest') {
    if (requirePost(req, res, '/api/freebuff/harvest', 'banking the live Freebuff sign-in')) return;
    if (rejectForeignOrigin(req, res, 'bank a Freebuff account')) return;
    try {
      json(res, 200, await harvestFreebuff(await readEmail(req)));
    } catch (err) {
      if (!(err instanceof FreebuffError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // open: starts Freebuff so the human can sign in inside it.
  if (path === '/api/freebuff/open') {
    if (requirePost(req, res, '/api/freebuff/open', 'opening Freebuff')) return;
    if (rejectForeignOrigin(req, res, 'open Freebuff')) return;
    try {
      json(res, 200, await openFreebuff());
    } catch (err) {
      if (!(err instanceof FreebuffError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // usage: the allowance of the live account -- the day's pool in hours, the
  // wallet, the tier. it is read with that account's own token, so it works
  // with the app closed. ?fresh=1 re-reads instead of taking the short cache.
  if (path === '/api/freebuff/usage' && method === 'GET') {
    try {
      json(res, 200, { ok: true, ...(await readFreebuffUsage(url.searchParams.has('fresh'))) });
    } catch (err) {
      if (!(err instanceof FreebuffError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // ChatGPT (the windows desktop app, MSIX package OpenAI.Codex, executable
  // app/ChatGPT.exe) keeps ONE sign-in, in plaintext, at ~/.codex/auth.json --
  // tokens.{id_token,access_token,refresh_token,account_id} -- and the app
  // reads that file at launch, rewriting it whenever it rotates the refresh
  // token. so `use` closes the app, installs the target's credential and
  // reopens it; signing out in the UI is never done, because signing out
  // destroys the token that would have been banked. the account's identity is
  // a claim inside the id_token, never the user-typed `name` claim. every rule
  // about that lives in the chatgpt helper (SECTION_CHATGPT_HELPER ->
  // openai.com\chatgpt-account.ps1, the private repo, beside the OpenAI notes
  // -- not a mainframe helper). "no sign-in on this machine" is a NORMAL state
  // and still answers 200; only a helper that cannot run is { error, fix }.
  if (path === '/api/chatgpt/status' && method === 'GET') {
    try {
      json(res, 200, { ok: true, ...(await readChatgpt(url.searchParams.has('fresh'))) });
    } catch (err) {
      if (!(err instanceof ChatgptError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // switch: closes the ChatGPT app, installs the target's auth.json and
  // reopens it. one action at a time -- two switches on one auth.json is how
  // the wrong account ends up installed.
  if (path === '/api/chatgpt/use') {
    if (requirePost(req, res, '/api/chatgpt/use', 'switching ChatGPT accounts')) return;
    if (rejectForeignOrigin(req, res, 'switch ChatGPT accounts')) return;
    try {
      json(res, 200, await switchChatgpt(await readEmail(req)));
    } catch (err) {
      if (!(err instanceof ChatgptError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // refresh: re-read one stored account's own allowance. the token travels
  // with the account, so this works with the app closed.
  if (path === '/api/chatgpt/refresh') {
    if (requirePost(req, res, '/api/chatgpt/refresh', 're-reading a ChatGPT allowance')) return;
    if (rejectForeignOrigin(req, res, 're-read a ChatGPT allowance')) return;
    try {
      json(res, 200, await refreshChatgpt(await readEmail(req)));
    } catch (err) {
      if (!(err instanceof ChatgptError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // bank the sign-in the app is holding: for "I just signed in inside ChatGPT
  // by hand". the id_token carries its own account address, and a credential
  // that names no account has none -- the helper refuses it and names the fix.
  if (path === '/api/chatgpt/harvest') {
    if (requirePost(req, res, '/api/chatgpt/harvest', 'banking the live ChatGPT sign-in')) return;
    if (rejectForeignOrigin(req, res, 'bank a ChatGPT account')) return;
    try {
      json(res, 200, await harvestChatgpt(await readEmail(req)));
    } catch (err) {
      if (!(err instanceof ChatgptError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // forget: move a stored account aside. the helper keeps it under
  // `forgotten\`, so nothing is destroyed -- a wrong press is recoverable.
  if (path === '/api/chatgpt/forget') {
    if (requirePost(req, res, '/api/chatgpt/forget', 'forgetting a ChatGPT account')) return;
    if (rejectForeignOrigin(req, res, 'forget a ChatGPT account')) return;
    try {
      json(res, 200, await forgetChatgpt(await readEmail(req)));
    } catch (err) {
      if (!(err instanceof ChatgptError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // ---- muse accounts ---------------------------------------------------------
  // A Muse web session IS its cookie set (five httpOnly cookies on .muse.ai),
  // and only /api/logout ends one. so an account is captured once and switched
  // to later by replaying its cookies into the real Edge tab over CDP -- no
  // logout, no password, no email code. every rule about that lives in the
  // muse helper (SECTION_MUSE_HELPER -> muse.ai\muse-account.ps1, the private
  // repo, beside the Muse notes -- not a mainframe helper).
  //
  // "no account captured yet" is a NORMAL state and still answers 200; only a
  // helper that cannot run is { error, fix }.
  if (path === '/api/muse/status' && method === 'GET') {
    try {
      json(res, 200, { ok: true, ...(await readMuse(url.searchParams.has('fresh'))) });
    } catch (err) {
      if (!(err instanceof MuseError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // switch: injects the stored cookies into the browser tab over CDP, reloads
  // and verifies the identity changed. one action at a time -- two switches
  // against one session is how the wrong account ends up installed.
  if (path === '/api/muse/use') {
    if (requirePost(req, res, '/api/muse/use', 'switching Muse accounts')) return;
    if (rejectForeignOrigin(req, res, 'switch Muse accounts')) return;
    try {
      json(res, 200, await switchMuse(await readMuseProfile(req)));
    } catch (err) {
      if (!(err instanceof MuseError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // capture: snapshot the account that is logged in right now, so it can be
  // switched back to later. it needs the real browser -- the cookies come from
  // its jar -- so it is a button, never part of the poll.
  if (path === '/api/muse/capture') {
    if (requirePost(req, res, '/api/muse/capture', 'capturing a Muse account')) return;
    if (rejectForeignOrigin(req, res, 'capture a Muse account')) return;
    try {
      json(res, 200, await captureMuse(await readMuseProfile(req)));
    } catch (err) {
      if (!(err instanceof MuseError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // forget: drop a stored snapshot. THIS ONE DELETES THE FILE -- the panel asks
  // for the name out loud before it sends it, and the pool is re-capturable.
  if (path === '/api/muse/forget') {
    if (requirePost(req, res, '/api/muse/forget', 'forgetting a Muse account')) return;
    if (rejectForeignOrigin(req, res, 'forget a Muse account')) return;
    try {
      json(res, 200, await forgetMuse(await readMuseProfile(req)));
    } catch (err) {
      if (!(err instanceof MuseError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // open-as-tab: that account gets its own TAB in the operator's own window. the
  // tab warden holds a per-tab cookie rewrite for it, so the tab's requests belong
  // to that account while the profile's shared jar stays untouched. one account per
  // tab, many accounts at once, no second window and no second sign-in.
  if (path === '/api/muse/tab') {
    if (requirePost(req, res, '/api/muse/tab', 'opening a Muse account as a tab')) return;
    if (rejectForeignOrigin(req, res, 'open a Muse account tab')) return;
    try {
      json(res, 200, await openMuseTab(await readMuseProfile(req)));
    } catch (err) {
      if (!(err instanceof MuseError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  if (path === '/api/muse/untab') {
    if (requirePost(req, res, '/api/muse/untab', 'closing a Muse account tab')) return;
    if (rejectForeignOrigin(req, res, 'close a Muse account tab')) return;
    try {
      json(res, 200, await closeMuseTab(await readMuseProfile(req)));
    } catch (err) {
      if (!(err instanceof MuseError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // blank: open a BLANK Muse login tab the operator signs an account in by hand.
  // it gets its own browser context, so the login screen always shows - the
  // shared jar may already hold another account. the next capture lifts that
  // session out of that context, so the identity and the cookies match.
  if (path === '/api/muse/blank') {
    if (requirePost(req, res, '/api/muse/blank', 'opening a blank Muse login tab')) return;
    if (rejectForeignOrigin(req, res, 'open a blank Muse login tab')) return;
    try {
      json(res, 200, await openMuseBlank());
    } catch (err) {
      if (!(err instanceof MuseError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // relabel: fix the name of a stored account. a label is operator-chosen and
  // can be wrong (the address the app renders is the truth) - so the pool needs
  // a way to be corrected. the session is untouched: same cookies, same viewer.
  if (path === '/api/muse/relabel') {
    if (requirePost(req, res, '/api/muse/relabel', 'renaming a Muse account')) return;
    if (rejectForeignOrigin(req, res, 'rename a Muse account')) return;
    try {
      const { email, newName } = await readMuseRename(req);
      json(res, 200, await relabelMuse(email, newName));
    } catch (err) {
      if (!(err instanceof MuseError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // ---- facebook accounts -----------------------------------------------------
  // A facebook web session IS its cookie set (c_user / xs / datr plus the rest
  // of the .facebook.com jar), and only a logout ends one. so an account is
  // captured once and switched to later by replaying its cookies into the real
  // Edge tab over CDP -- no logout, no password, no vault round-trip. every
  // rule about that lives in the facebook helper (SECTION_FACEBOOK_HELPER ->
  // facebook.com\facebook-account.ps1, the private repo, beside the facebook
  // notes -- not a mainframe helper). the "See all profiles" panel does not
  // respond to automation at all, which is why the replay exists.
  //
  // "no account captured yet" is a NORMAL state and still answers 200; only a
  // helper that cannot run is { error, fix }.
  if (path === '/api/facebook/status' && method === 'GET') {
    try {
      json(res, 200, { ok: true, ...(await readFacebook(url.searchParams.has('fresh'))) });
    } catch (err) {
      if (!(err instanceof FacebookError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // switch: injects the stored cookies into the browser tab over CDP, reloads
  // and verifies the loaded page proves it is that account. one action at a
  // time -- two switches against one session is how the wrong account ends up
  // installed.
  if (path === '/api/facebook/use') {
    if (requirePost(req, res, '/api/facebook/use', 'switching facebook accounts')) return;
    if (rejectForeignOrigin(req, res, 'switch facebook accounts')) return;
    try {
      json(res, 200, await switchFacebook(await readFacebookProfile(req)));
    } catch (err) {
      if (!(err instanceof FacebookError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // capture: snapshot the account that is logged in right now, so it can be
  // switched back to later. it needs the real browser -- the cookies come from
  // its jar -- so it is a button, never part of the poll.
  if (path === '/api/facebook/capture') {
    if (requirePost(req, res, '/api/facebook/capture', 'capturing a facebook account')) return;
    if (rejectForeignOrigin(req, res, 'capture a facebook account')) return;
    try {
      json(res, 200, await captureFacebook(await readFacebookProfile(req)));
    } catch (err) {
      if (!(err instanceof FacebookError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // forget: drop a stored snapshot. THIS ONE MOVES THE FILE ASIDE -- the panel
  // asks for the name out loud before it sends it, and the pool is
  // re-capturable.
  if (path === '/api/facebook/forget') {
    if (requirePost(req, res, '/api/facebook/forget', 'forgetting a facebook account')) return;
    if (rejectForeignOrigin(req, res, 'forget a facebook account')) return;
    try {
      json(res, 200, await forgetFacebook(await readFacebookProfile(req)));
    } catch (err) {
      if (!(err instanceof FacebookError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // tab: run that account in its OWN TAB in the main window, at the same time
  // as the main one. the tab warden rewrites that tab's cookies per request,
  // so the tab IS that account while the main tab keeps the shared jar. a
  // dead warden is a loud failure -- `tab` never opens a tab without the
  // rewrite.
  if (path === '/api/facebook/tab') {
    if (requirePost(req, res, '/api/facebook/tab', 'opening a facebook account in its own tab')) return;
    if (rejectForeignOrigin(req, res, 'open a facebook account tab')) return;
    try {
      json(res, 200, await openFacebookTab(await readFacebookProfile(req)));
    } catch (err) {
      if (!(err instanceof FacebookError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // untab: close that account's own tab and release its cookie rewrite. the
  // snapshot stays stored, so the account can be opened again with one click.
  if (path === '/api/facebook/untab') {
    if (requirePost(req, res, '/api/facebook/untab', 'closing a facebook account tab')) return;
    if (rejectForeignOrigin(req, res, 'close a facebook account tab')) return;
    try {
      json(res, 200, await closeFacebookTab(await readFacebookProfile(req)));
    } catch (err) {
      if (!(err instanceof FacebookError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // open: run that account in its OWN WINDOW, at the same time as the main
  // one. the window lives in a fresh browser context with its own cookie jar,
  // so the main facebook tab is never touched. a context always gets its own
  // window, which is why this is the window option and /tab is the tab.
  if (path === '/api/facebook/open') {
    if (requirePost(req, res, '/api/facebook/open', 'opening a facebook account in its own window')) return;
    if (rejectForeignOrigin(req, res, 'open a facebook account window')) return;
    try {
      json(res, 200, await openFacebookWindow(await readFacebookProfile(req)));
    } catch (err) {
      if (!(err instanceof FacebookError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // close: close that account's own window and dispose its context. the
  // snapshot stays stored, so the account can be opened again with one click.
  if (path === '/api/facebook/close') {
    if (requirePost(req, res, '/api/facebook/close', 'closing a facebook account window')) return;
    if (rejectForeignOrigin(req, res, 'close a facebook account window')) return;
    try {
      json(res, 200, await closeFacebookWindow(await readFacebookProfile(req)));
    } catch (err) {
      if (!(err instanceof FacebookError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // blank: open a BLANK facebook login tab the operator signs an account in by
  // hand. it gets its own browser context, so the login screen always shows -
  // the shared jar may already hold another account. the next capture lifts
  // that session out of that context, so the identity and the cookies match.
  if (path === '/api/facebook/blank') {
    if (requirePost(req, res, '/api/facebook/blank', 'opening a blank facebook login tab')) return;
    if (rejectForeignOrigin(req, res, 'open a blank facebook login tab')) return;
    try {
      json(res, 200, await openFacebookBlank());
    } catch (err) {
      if (!(err instanceof FacebookError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // relabel: fix the name of a stored account. a label is operator-chosen and
  // can be wrong (the name facebook renders is the truth) - so the pool needs
  // a way to be corrected. the session is untouched: same cookies, same c_user.
  if (path === '/api/facebook/relabel') {
    if (requirePost(req, res, '/api/facebook/relabel', 'renaming a facebook account')) return;
    if (rejectForeignOrigin(req, res, 'rename a facebook account')) return;
    try {
      const { email, newName } = await readFacebookRename(req);
      json(res, 200, await relabelFacebook(email, newName));
    } catch (err) {
      if (!(err instanceof FacebookError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // databases: cloud database fleet quotas and usage
  if (path === '/api/supabase/usage' && method === 'GET') {
    try {
      json(res, 200, { ok: true, ...(await readSupabase(url.searchParams.has('fresh'))) });
    } catch (err) {
      if (!(err instanceof DatabasesError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  if (path === '/api/neon/usage' && method === 'GET') {
    try {
      json(res, 200, { ok: true, ...(await readNeon(url.searchParams.has('fresh'))) });
    } catch (err) {
      if (!(err instanceof DatabasesError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // deployments: vercel & render cloud fleets
  if (path === '/api/vercel/usage' && method === 'GET') {
    try {
      json(res, 200, { ...(await readVercel(url.searchParams.has('fresh'))), ok: true });
    } catch (err) {
      if (!(err instanceof DeploymentsError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  if (path === '/api/render/usage' && method === 'GET') {
    try {
      json(res, 200, { ...(await readRender(url.searchParams.has('fresh'))), ok: true });
    } catch (err) {
      if (!(err instanceof DeploymentsError)) throw err;
      json(res, 502, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // transcription history: every accepted job the audio workflow recorded,
  // read out of its own audio-results.json. the status probe only counts rows,
  // so this is the one place the transcripts themselves are served. a missing
  // var or file is { error, fix }, never an empty list.
  if (path === '/api/audio/transcripts' && method === 'GET') {
    const root = process.env[AUDIO_ROOT_ENV]?.trim();
    if (!root) {
      json(res, 501, {
        ok: false,
        error: `${AUDIO_ROOT_ENV} is not set in ${config.envFile}, so there is no audio-results.json to read transcripts from`,
        fix: `set ${AUDIO_ROOT_ENV} to youtube.com/aistudio-title-batch (the folder holding audio-queue.json + audio-results.json), then restart the api`,
      });
      return;
    }
    try {
      json(res, 200, { ok: true, ...(await readAudioHistory(root)) });
    } catch (err) {
      if (!(err instanceof AudioHistoryError)) throw err;
      json(res, err.status, { ok: false, error: err.message, fix: err.hint });
    }
    return;
  }

  // compat: the keepalive watchdog probes 127.0.0.1:8129/api/state and expects
  // the youtube dashboard's payload. during phase 1 this forwards to the
  // backend on its new port, so that probe never needs editing.
  if (path === '/api/state') {
    const base = config.bases.get('youtube');
    if (!base) {
      json(res, 501, {
        ok: false,
        error: `/api/state: ${baseEnvName('youtube')} is not set, so the youtube dashboard payload cannot be produced`,
        fix: `set ${baseEnvName('youtube')} in apps/api/.env`,
      });
      return;
    }
    await passthrough(req, res, `${base}/api/state`, STATE_COMPAT_TIMEOUT_MS, 'youtube state unavailable');
    return;
  }

  // ---- embed -------------------------------------------------------------
  if (path.startsWith('/embed/')) {
    const match = path.match(/^\/embed\/([^/]+)(\/.*)?$/);
    const id = match?.[1];
    const def = id ? sectionById(id) : undefined;
    if (!match || !def) {
      html(
        res,
        404,
        errorPage('unknown section', `no section "${id ?? ''}" in the manifest. known: ${SECTIONS.map((s) => s.id).join(', ')}`, 404),
      );
      return;
    }
    // the mount must end in "/" or the framed page's own relative references
    // resolve one level too high (/embed/state instead of /embed/<id>/state).
    // redirecting to the canonical form keeps that invariant instead of
    // serving a document that 404s its own assets.
    if (!match[2]) {
      send(res, 307, { location: `${path}/${url.search}` }, '');
      return;
    }
    const rest = match[2];
    const base = config.bases.get(def.id);
    if (!base) {
      try {
        const dev = await pickOnlineWorkstation(url.searchParams.get('device') ?? undefined);
        const remoteBase = await readRemoteSectionBase(dev, baseEnvName(def.id));
        if (!remoteBase) {
          html(
            res,
            502,
            errorPage(
              `${def.id} not configured`,
              `${baseEnvName(def.id)} is not set locally in ${config.envFile} or on ${dev.name}.\n\nset it to the section's base url on ${dev.name}, then reload.`,
              502,
            ),
          );
          return;
        }
        const devFetch = createDeviceFetch(dev);
        await passthrough(
          req,
          res,
          `${remoteBase}${rest}${url.search}`,
          EMBED_TIMEOUT_MS,
          `${def.id} unavailable on ${dev.name}`,
          `/embed/${def.id}`,
          devFetch,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        html(
          res,
          502,
          errorPage(
            `${def.id} remote route failed`,
            `${baseEnvName(def.id)} is not set locally in ${config.envFile}, and routing via tailnet workstation failed:\n${msg}`,
            502,
          ),
        );
      }
      return;
    }
    await passthrough(req, res, `${base}${rest}${url.search}`, EMBED_TIMEOUT_MS, `${def.id} unavailable`, `/embed/${def.id}`);
    return;
  }

  if (path.startsWith('/api/')) {
    json(res, 404, {
      ok: false,
      error: `no such endpoint: ${path}`,
      known: ['/api/health', '/api/sections', '/api/sections/:id/health', '/api/sections/:id/logs', '/api/proton/history', '/api/vault/status', '/api/vault/unlock', '/api/vault/sync', '/api/vault/unlock-requests', '/api/vault/unlock-requests/:sid', '/api/vault/unlock-requests/:sid/ciphertext', '/api/vault/unlock-requests/:sid/deny', '/api/vault/engine-status', '/api/vault/login-requests', '/api/vault/login-requests/:sid', '/api/vault/login-requests/:sid/ciphertext', '/api/vault/login-requests/:sid/deny', '/api/vault/login-engine-status', '/api/patches', '/api/agents-sync', '/api/agents-sync/run', '/api/github/:project', '/api/minimax/status', '/api/minimax/signin', '/api/minimax/signin-claim', '/api/minimax/switch-live', '/api/minimax/live-sync', '/api/minimax/live', '/api/minimax/use', '/api/minimax/refresh', '/api/minimax/harvest', '/api/minimax/login', '/api/minimax/cancel-login', '/api/adcode/status', '/api/adcode/use', '/api/adcode/refresh', '/api/adcode/harvest', '/api/adcode/open', '/api/trae/status', '/api/trae/use', '/api/trae/refresh', '/api/trae/harvest', '/api/trae/open', '/api/antigravity/status', '/api/antigravity/use', '/api/antigravity/refresh', '/api/antigravity/harvest', '/api/antigravity/open', '/api/antigravity/usage', '/api/freebuff/status', '/api/freebuff/use', '/api/freebuff/refresh', '/api/freebuff/harvest', '/api/freebuff/open', '/api/freebuff/usage', '/api/chatgpt/status', '/api/chatgpt/use', '/api/chatgpt/refresh', '/api/chatgpt/harvest', '/api/chatgpt/forget', '/api/muse/status', '/api/muse/use', '/api/muse/capture', '/api/muse/forget', '/api/muse/relabel', '/api/muse/tab', '/api/muse/untab', '/api/muse/blank', '/api/facebook/status', '/api/facebook/use', '/api/facebook/capture', '/api/facebook/forget', '/api/facebook/tab', '/api/facebook/untab', '/api/facebook/open', '/api/facebook/close', '/api/facebook/blank', '/api/facebook/relabel', '/api/qoder/status', '/api/qoder/use', '/api/qoder/refresh', '/api/qoder/harvest', '/api/qoder/open', '/api/qoder/usage', '/api/qoder/checkin', '/api/qoder/claim', '/api/supabase/usage', '/api/neon/usage', '/api/vercel/usage', '/api/render/usage', '/api/audio/transcripts', '/api/state', '/api/login', '/api/login/google', '/api/auth/callback', '/api/logout', '/api/session', '/api/mail', '/api/mail/accounts', '/api/mail/thread', '/api/mail/message', '/api/mail/send', '/api/mail/modify', '/api/mail/trash', '/api/mail/untrash', '/api/mail/unsubscribe', '/api/enroll', '/api/enroll/google', '/api/enroll/microsoft', '/api/pulse/config', '/api/apikeys', '/api/apikeys/:keyId/revoke', '/api/v1/accounts', '/api/v1/mail/search', '/api/v1/mail/[id]', '/api/v1/mail/thread', '/api/v1/mail/send', '/api/v1/mail/modify', '/api/v1/mail/trash', '/api/v1/mail/untrash', '/api/v1/mail/unsubscribe', '/api/sheets', '/api/checklists', '/api/mnemora', '/api/mnemora/image/:series/:file', '/api/outlook/device-start', '/api/outlook/device-status', '/api/devices'],
    });
    return;
  }

  // ---- shell -------------------------------------------------------------
  if (method === 'GET' || method === 'HEAD') {
    if (site.serve(path, res)) return;
    // SPA fallback: a route path (no file extension) is the shell itself --
    // the client router lands it on the right tab (old Wopr URLs /mail,
    // /overview, /pulse, /apikeys; /outlook-import). A missing asset keeps
    // its 404 so a broken chunk fails loud instead of serving html.
    const last = path.slice(path.lastIndexOf('/') + 1);
    if (!last.includes('.') && site.serve('/', res)) return;
    html(res, 404, errorPage('not found', `nothing is served at ${path}`, 404));
    return;
  }

  json(res, 405, { ok: false, error: `${method} is not supported on ${path}` });
}

/** banner address, which differs by kind: a composite owns no url and a
 *  status section owns no port, so printing "MISSING -- set SECTION_..._BASE"
 *  for them would be a false alarm on every boot. */
function addressOf(def: SectionDef): string {
  if (def.kind === 'status') return `${C.dim}state files (no port)${C.reset}`;
  if (childrenOf(def.id).length > 0) return `${C.dim}composite${C.reset}`;
  const base = config.bases.get(def.id);
  return base ? `${C.green}${base}${C.reset}` : `${C.red}MISSING -- set ${baseEnvName(def.id)}${C.reset}`;
}

function banner(): string {
  const lines = [
    `${C.bold}monitor api${C.reset} ${C.cyan}http://${config.host}:${config.port}${C.reset}`,
    `${C.dim}env     ${C.reset}${config.envFile}`,
    `${C.dim}shell   ${C.reset}${site.ready ? site.root : `${C.yellow}not built -- run "pnpm build" inside monitor/${C.reset}`}`,
    `${C.dim}cors    ${C.reset}${config.allowedOrigins.length ? config.allowedOrigins.join(', ') : `${C.yellow}none (same-origin only)${C.reset}`}`,
    `${C.dim}sections${C.reset}`,
  ];
  for (const def of ROOT_SECTIONS) {
    lines.push(`  ${def.id.padEnd(8)} ${addressOf(def)} ${C.dim}-> /embed/${def.id}/${C.reset}`);
    for (const kid of childrenOf(def.id)) {
      lines.push(`    ${kid.id.padEnd(14)} ${addressOf(kid)} ${C.dim}-> /embed/${kid.id}/${C.reset}`);
    }
  }
  return lines.join('\n') + '\n';
}

const server = createServer((req, res) => {
  handle(req, res).catch((err: unknown) => {
    const message = err instanceof Error ? (err.stack ?? err.message) : String(err);
    process.stderr.write(`${C.red}unhandled request error:${C.reset} ${message}\n`);
    if (!res.headersSent) {
      html(res, 500, errorPage('monitor api failed', message, 500));
    } else {
      res.end();
    }
  });
});

// Node's default keep-alive is 5s: a browser keeps a pooled socket this
// process has already FINed, so after ANY restart of this api the open tab
// hangs forever while a fresh client is instant. The inbox hit exactly this.
// Keep these above any client's idle timeout. (see AGENTS.md)
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
server.requestTimeout = 180_000;

server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') {
    process.stderr.write(
      `${C.red}${C.bold}FATAL:${C.reset} port ${config.port} is already in use -- another monitor api (or a different service) owns it. stop it or change MONITOR_PORT in apps/api/.env.\n`,
    );
    process.exit(1);
  }
  process.stderr.write(`${C.red}${C.bold}FATAL:${C.reset} server error: ${err.message}\n`);
  process.exit(1);
});

server.listen(config.port, config.host, () => {
  process.stdout.write(banner());
  // Pre-warm health cache in background so first HTTP request is instant (< 50ms)
  void descriptors(true).catch((err) => {
    console.warn('[warmup] initial health pre-warm error:', err);
  });
  // the quota of the live account is read by itself, so nobody has to press
  // "show usage" for the pool to keep it.
  startAntigravityQuotaKeeper();
  startDeploymentsKeeper();
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  });
}
