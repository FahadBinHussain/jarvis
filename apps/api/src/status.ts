import { open, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { SectionDef, SectionHealth } from '@monitor/contracts';
import { ProtonError, readProtonHistory } from './proton.js';
import { readVault, VaultError } from './vault.js';
import { minimaxDetail, minimaxHelperConfigured, readMinimax, MinimaxError } from './minimax.js';
import { readMinimaxCloud } from './minimax-cloud.js';
import { DbUnavailableError } from './db.js';
import { adcodeDetail, readAdcode, AdcodeError } from './adcode.js';
import { traeDetail, readTrae, TraeError } from './trae.js';
import { antigravityDetail, readAntigravity, AntigravityError } from './antigravity.js';
import { freebuffDetail, readFreebuff, FreebuffError } from './freebuff.js';
import { chatgptDetail, readChatgpt, ChatgptError } from './chatgpt.js';
import { museDetail, readMuse, MuseError } from './muse.js';
import { facebookDetail, readFacebook, FacebookError } from './facebook.js';
import { qoderDetail, readQoder, QoderError } from './qoder.js';
import { readWorkBuddy, workbuddyDetail, WorkBuddyError } from './workbuddy.js';
import { patchesDetail, readPatches, PatchError } from './patches.js';
import { readSessions, SessionsError } from './sessions.js';
import { readMnemoraStatus } from './mnemora.js';
import { probeSheetsHealth } from './sheets.js';
import { probeChecklistsHealth } from './checklists.js';
import { probeDevicesHealth } from './devices.js';
import { engineFetch } from './engine.js';
import { getAnnouncementsPayload, listChatRooms } from './agent-comms.js';
import { AgentsSyncError, loadAgentsSyncConfig, readAgentsSync } from './agents-sync.js';
import { listOnlineWorkstations, readRemoteAgentsSync } from './agents-sync-remote.js';
import { githubProjectDetail, loadGithubProjectConfig, readGithubProject } from './github.js';
import {
  DatabasesError,
  neonDetail,
  readNeon,
  readSupabase,
  supabaseDetail,
} from './databases.js';
import {
  DeploymentsError,
  readRender,
  readVercel,
  renderDetail,
  vercelDetail,
} from './deployments.js';

/**
 * `kind: 'status'` sections have no address to probe. two families live here:
 *
 *  - the image batch is a producer, not a gate: it runs headless through
 *    browser-use, writes its queue/results beside its source and its log +
 *    quota flags under the scratch dir, and its output is reviewed inside the
 *    date quiz. There is no port to poll, so liveness is read from the files
 *    it actually writes.
 *  - the three youtube api workflows (rename, playlist, description) also run
 *    as scripts with no web ui of their own. their queues are already computed
 *    by the python dashboard (SECTION_YOUTUBE_BASE), so the api reads that
 *    /api/state instead of re-deriving it -- ONE shared fetch feeds all three,
 *    because the dashboard's /api/state spawns a process list and three
 *    collectors must never mean three reads.
 *
 * Two rules this file obeys:
 *  - a missing env var is reported, never guessed around. the detail names the
 *    exact var to set, the same way a missing SECTION_*_BASE does.
 *  - a file that exists but cannot be read or parsed is a FAILURE, not an
 *    absent condition. only "the file is not there" means "not blocked".
 */

export interface StatusReport {
  readonly up: boolean;
  readonly detail: string;
  readonly pending?: number;
}

type Collector = () => Promise<StatusReport>;

const COLLECTORS: Readonly<Record<string, Collector>> = Object.freeze({
  'birds-eye': readBirdsEyeStatus,
  'aistudio-image': readImageBatch,
  'aistudio-audio': readAudioBatch,
  proton: readProton,
  vault: readVaultStatus,
  'minimax-code': readMinimaxStatus,
  adcode: readAdcodeStatus,
  trae: readTraeStatus,
  antigravity: readAntigravityStatus,
  freebuff: readFreebuffStatus,
  chatgpt: readChatgptStatus,
  muse: readMuseStatus,
  facebook: readFacebookStatus,
  qoder: readQoderStatus,
  workbuddy: readWorkBuddyStatus,
  patches: readPatchesStatus,
  sessions: readSessionsStatus,
  mnemora: readMnemoraStatus,
  sheets: probeSheetsHealth,
  checklists: probeChecklistsHealth,
  devices: probeDevicesHealth,
  // the mails children are native (rendered from api data, no base url), so
  // their health is the engine answering, not a section probe. pulse is
  // the same except its only dependency is the embed url being set.
  'mails-inbox': readMailsStatus,
  'mails-overview': readMailsStatus,
  'mails-apikeys': readMailsStatus,
  'mails-pulse': readPulseStatus,
  'agents-md': readAgentsSyncStatus,
  announcements: readAnnouncementsStatus,
  'agent-chat': readAgentChatStatus,
  'databases-supabase': readSupabaseStatus,
  'databases-neon': readNeonStatus,
  'deployments-vercel': readVercelStatus,
  'deployments-render': readRenderStatus,
  'youtube-rename': () => readYoutubeQueue('youtube-rename'),
  'youtube-playlist': () => readYoutubeQueue('youtube-playlist'),
  'youtube-description': () => readYoutubeQueue('youtube-description'),
});

/** does this section id have a collector in the map above (regardless of
 *  its manifest kind)? server.ts routes collector-backed ids through
 *  probeStatus instead of the url probe -- that is what keeps native
 *  sections (mails children, sheets, checklists) from reporting down for
 *  want of a SECTION_*_BASE that was never meant to exist. */
export function hasStatusCollector(id: string): boolean {
  return Object.hasOwn(COLLECTORS, id);
}

/** the mails children read the engine, so their health is the engine
 *  answering /health. a missing ENGINE_* var or a dead engine is down
 *  with the reason named, never a silent green. */
async function readMailsStatus(): Promise<StatusReport> {
  try {
    await engineFetch<{ ok?: boolean }>('/health');
    return { up: true, detail: 'mails: engine answers /health' };
  } catch (e) {
    return { up: false, detail: `mails: ${e instanceof Error ? e.message : String(e)}` };
  }
}

async function readAnnouncementsStatus(): Promise<StatusReport> {
  try {
    const p = await getAnnouncementsPayload(false);
    return { up: true, detail: `announcements: ${p.announcements.length} active` };
  } catch (e) {
    return { up: false, detail: `announcements: ${e instanceof Error ? e.message : String(e)}` };
  }
}

async function readAgentChatStatus(): Promise<StatusReport> {
  try {
    const rooms = await listChatRooms();
    return { up: true, detail: `agent chat: ${rooms.length} room(s) ready` };
  } catch (e) {
    return { up: false, detail: `agent chat: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** pulse has no engine dependency: its only input is the grafana embed
 *  url. unset means the tab renders the loud "not configured" panel, so
 *  that is down with the fix named. */
async function readPulseStatus(): Promise<StatusReport> {
  const url = process.env['GRAFANA_EMBED_URL']?.trim();
  if (!url) {
    return {
      up: false,
      detail: 'pulse: GRAFANA_EMBED_URL is not set in the shell env, so the dashboard has nothing to frame -- set it to the Grafana Cloud embed url, then restart the api',
    };
  }
  return { up: true, detail: 'pulse: grafana embed url configured' };
}

export async function probeStatus(def: SectionDef): Promise<SectionHealth> {
  const checkedAt = new Date().toISOString();
  const collect = COLLECTORS[def.id];

  if (!collect) {
    // a github project child is generic on purpose: the section id carries the
    // project, so the next one is a manifest entry plus its own env vars and
    // NOT another collector in this map.
    if (def.id.startsWith('github-')) {
      return probeGithubProject(def.id, def.label, checkedAt);
    }
    return {
      id: def.id,
      up: false,
      checkedAt,
      detail:
        `${def.id}: declared kind:status but apps/api/src/status.ts has no collector for it. ` +
        `register one for "${def.id}", or change its kind in packages/contracts/src/manifest.ts`,
    };
  }

  try {
    return { id: def.id, checkedAt, ...(await collect()) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      id: def.id,
      up: false,
      checkedAt,
      detail: `${def.id}: reading its state failed -- ${message}`,
    };
  }
}

/**
 * one github project: the live probe of its own health endpoint plus its
 * watchdog's report. the chip in the parent tab shows the count of failing
 * checks, so "2" means two things are wrong, not two jobs are waiting.
 */
async function probeGithubProject(id: string, label: string, checkedAt: string): Promise<SectionHealth> {
  try {
    const payload = await readGithubProject(loadGithubProjectConfig(id, label));
    const failing = payload.checks.filter((c) => !c.ok).length;
    return {
      id,
      checkedAt,
      up: payload.up,
      detail: githubProjectDetail(payload),
      ...(failing > 0 ? { pending: failing } : {}),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { id, up: false, checkedAt, detail: `${id}: reading its state failed -- ${message}` };
  }
}

// ---- dashboard -------------------------------------------------------------

async function readBirdsEyeStatus(): Promise<StatusReport> {
  return {
    up: true,
    detail: 'dashboard: unified command center ready',
  };
}

// ---- ai studio image batch -------------------------------------------------

/** scratch dir: batch log + the shared AI Studio quota flags. */
const IMAGE_STATE_ENV = 'SECTION_AISTUDIO_IMAGE_STATE';
/** source dir: image-queue.json + image-results.json. */
const IMAGE_ROOT_ENV = 'SECTION_AISTUDIO_IMAGE_ROOT';

interface QuotaBlock {
  readonly since?: string;
  readonly reason?: string;
  readonly retryAt?: string;
}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await open(path, 'r').then(async (h) => {
    try {
      return await h.readFile('utf8');
    } finally {
      await h.close();
    }
  }));
}

/** true when the file is genuinely absent. a file that exists but cannot be
 *  read throws instead, because that is a real fault, not "not blocked". */
async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

/** last few kb of a possibly large log, plus its mtime. */
async function readLogTail(path: string, maxBytes = 4096): Promise<{ line: string; ageMs: number } | null> {
  if (!(await exists(path))) return null;
  const info = await stat(path);
  const handle = await open(path, 'r');
  try {
    const start = Math.max(0, info.size - maxBytes);
    const buffer = Buffer.alloc(Math.min(maxBytes, info.size));
    await handle.read(buffer, 0, buffer.length, start);
    const lines = buffer.toString('utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    return { line: lines.at(-1) ?? '(log is empty)', ageMs: Date.now() - info.mtimeMs };
  } finally {
    await handle.close();
  }
}

function ago(ms: number): string {
  const min = Math.round(ms / 60_000);
  if (min < 2) return 'just now';
  if (min < 60) return `${min}m ago`;
  const hours = Math.round(min / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

async function readImageBatch(): Promise<StatusReport> {
  const stateDir = process.env[IMAGE_STATE_ENV]?.trim() || null;
  const rootDir = process.env[IMAGE_ROOT_ENV]?.trim() || null;

  if (!stateDir && !rootDir) {
    return {
      up: false,
      detail:
        `aistudio-image: neither ${IMAGE_STATE_ENV} nor ${IMAGE_ROOT_ENV} is set in apps/api/.env, ` +
        `so this workflow has no state to report from. set ${IMAGE_STATE_ENV} to the batch scratch dir ` +
        `(holds image-batch.log + the ai studio quota flags) and ${IMAGE_ROOT_ENV} to ` +
        `youtube.com/aistudio-title-batch (holds image-queue.json + image-results.json).`,
    };
  }

  // ---- shared quota state (stalls every ai studio workflow, not just image)
  const blockPath = stateDir ? join(stateDir, 'aistudio-quota-blocked.json') : null;
  const block = blockPath && (await exists(blockPath))
    ? ((await readJson(blockPath)) as QuotaBlock)
    : null;

  const exhaustedPath = stateDir ? join(stateDir, 'aistudio-accounts-exhausted.json') : null;
  const exhausted = exhaustedPath && (await exists(exhaustedPath))
    ? Object.keys((await readJson(exhaustedPath)) as object).length
    : 0;

  if (block) {
    const parts = [
      `ai studio is quota-blocked since ${block.since ?? '(unknown time)'}`,
      block.reason ? `reason: ${block.reason}` : null,
      `automatic retry at ${block.retryAt ?? '(no retryAt in the block file)'}`,
    ].filter(Boolean);
    return {
      up: false,
      detail:
        `aistudio-image: ${parts.join('; ')}. ` +
        `every ai studio workflow is stalled while this file exists, not just image -- ` +
        `remove it only if you mean to force an immediate retry.`,
    };
  }

  // ---- this workflow's own state
  const parts: string[] = [];
  let pending: number | undefined;

  const queuePath = rootDir ? join(rootDir, 'image-queue.json') : null;
  if (queuePath && (await exists(queuePath))) {
    const queue = (await readJson(queuePath)) as { jobs?: unknown[] };
    pending = Array.isArray(queue.jobs) ? queue.jobs.length : undefined;
    parts.push(`${pending ?? '?'} queued`);
  } else if (!rootDir) {
    parts.push(`queue unknown (${IMAGE_ROOT_ENV} not set)`);
  } else {
    parts.push('no image-queue.json yet');
  }

  const resultsPath = rootDir ? join(rootDir, 'image-results.json') : null;
  if (resultsPath && (await exists(resultsPath))) {
    const results = (await readJson(resultsPath)) as { rows?: unknown[] };
    parts.push(`${Array.isArray(results.rows) ? results.rows.length : '?'} done`);
  }

  const log = stateDir ? await readLogTail(join(stateDir, 'image-batch.log')) : null;
  if (!stateDir) {
    parts.push(`last run unknown (${IMAGE_STATE_ENV} not set)`);
  } else if (log) {
    parts.push(`last log ${ago(log.ageMs)}: ${log.line}`);
  } else {
    parts.push('never ran (no image-batch.log)');
  }

  if (exhausted > 0) parts.push(`${exhausted} account(s) marked quota-exhausted`);

  return {
    up: true,
    detail:
      `aistudio-image: ${parts.join(', ')}. ` +
      `this workflow is a producer with no review UI of its own: run it with ` +
      `run-image-batch.ps1 in youtube.com/aistudio-title-batch, and confirm its ` +
      `output through the date workflow, which reviews the rows it writes.`,
    ...(pending === undefined ? {} : { pending }),
  };
}

// ---- ai studio audio batch -------------------------------------------------

/** scratch dir: batch log + the shared AI Studio quota flags. */
const AUDIO_STATE_ENV = 'SECTION_AISTUDIO_AUDIO_STATE';
/** source dir: audio-queue.json + audio-results.json. exported because
 *  /api/audio/transcripts reads the same folder for the transcripts
 *  themselves -- one var, one meaning, no second config knob. */
export const AUDIO_ROOT_ENV = 'SECTION_AISTUDIO_AUDIO_ROOT';

async function readAudioBatch(): Promise<StatusReport> {
  const stateDir = process.env[AUDIO_STATE_ENV]?.trim() || null;
  const rootDir = process.env[AUDIO_ROOT_ENV]?.trim() || null;

  if (!stateDir && !rootDir) {
    return {
      up: false,
      detail:
        `aistudio-audio: neither ${AUDIO_STATE_ENV} nor ${AUDIO_ROOT_ENV} is set in apps/api/.env, ` +
        `so this workflow has no state to report from. set ${AUDIO_STATE_ENV} to the batch scratch dir ` +
        `(holds audio-batch.log + the ai studio quota flags) and ${AUDIO_ROOT_ENV} to ` +
        `youtube.com/aistudio-title-batch (holds audio-queue.json + audio-results.json).`,
    };
  }

  // ---- shared quota state (stalls every ai studio workflow, not just audio)
  const blockPath = stateDir ? join(stateDir, 'aistudio-quota-blocked.json') : null;
  const block = blockPath && (await exists(blockPath))
    ? ((await readJson(blockPath)) as QuotaBlock)
    : null;

  const exhaustedPath = stateDir ? join(stateDir, 'aistudio-accounts-exhausted.json') : null;
  const exhausted = exhaustedPath && (await exists(exhaustedPath))
    ? Object.keys((await readJson(exhaustedPath)) as object).length
    : 0;

  if (block) {
    const parts = [
      `ai studio is quota-blocked since ${block.since ?? '(unknown time)'}`,
      block.reason ? `reason: ${block.reason}` : null,
      `automatic retry at ${block.retryAt ?? '(no retryAt in the block file)'}`,
    ].filter(Boolean);
    return {
      up: false,
      detail:
        `aistudio-audio: ${parts.join('; ')}. ` +
        `every ai studio workflow is stalled while this file exists, not just audio -- ` +
        `remove it only if you mean to force an immediate retry.`,
    };
  }

  // ---- this workflow's own state
  const parts: string[] = [];
  let pending: number | undefined;

  const queuePath = rootDir ? join(rootDir, 'audio-queue.json') : null;
  if (queuePath && (await exists(queuePath))) {
    const queue = (await readJson(queuePath)) as { jobs?: unknown[] };
    pending = Array.isArray(queue.jobs) ? queue.jobs.length : undefined;
    parts.push(`${pending ?? '?'} queued`);
  } else if (!rootDir) {
    parts.push(`queue unknown (${AUDIO_ROOT_ENV} not set)`);
  } else {
    parts.push('no audio-queue.json yet');
  }

  const resultsPath = rootDir ? join(rootDir, 'audio-results.json') : null;
  if (resultsPath && (await exists(resultsPath))) {
    const results = (await readJson(resultsPath)) as { rows?: unknown[] };
    parts.push(`${Array.isArray(results.rows) ? results.rows.length : '?'} done`);
  }

  const log = stateDir ? await readLogTail(join(stateDir, 'audio-batch.log')) : null;
  if (!stateDir) {
    parts.push(`last run unknown (${AUDIO_STATE_ENV} not set)`);
  } else if (log) {
    parts.push(`last log ${ago(log.ageMs)}: ${log.line}`);
  } else {
    parts.push('never ran (no audio-batch.log)');
  }

  if (exhausted > 0) parts.push(`${exhausted} account(s) marked quota-exhausted`);

  return {
    up: true,
    detail:
      `aistudio-audio: ${parts.join(', ')}. ` +
      `run it with run-audio-batch.ps1 in youtube.com/aistudio-title-batch.`,
    ...(pending === undefined ? {} : { pending }),
  };
}

// ---- youtube api workflows -------------------------------------------------
// rename / playlist / description are write jobs launched by
// youtube.com\youtube.com-queue-scanner.mjs when their queue is non-empty. the
// python dashboard already answers all three queues from its own /api/state,
// so the api reads THAT rather than re-deriving the queue logic -- and does so
// with ONE shared read: the dashboard's handler spawns a process list, so three
// collectors must never turn into three dashboard reads.

const YOUTUBE_BASE_ENV = 'SECTION_YOUTUBE_BASE';
const YOUTUBE_DASHBOARD_TTL_MS = 5_000;

interface YoutubeDashboardState {
  readonly titleRenameQueue?: unknown;
  readonly titleOverlimit?: unknown;
  readonly playlistQueue?: unknown;
  readonly descriptionQueue?: unknown;
}

let dashboardCache: { at: number; state: YoutubeDashboardState } | null = null;
let dashboardInflight: Promise<YoutubeDashboardState> | null = null;

async function fetchYoutubeDashboard(base: string): Promise<YoutubeDashboardState> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  let res: Response;
  try {
    res = await fetch(`${base}/api/state`, { signal: controller.signal });
  } catch (err) {
    const error = err as Error;
    const reason =
      error.name === 'AbortError'
        ? 'no answer within 10s'
        : ((error.cause as Error | undefined)?.message ?? error.message);
    throw new Error(
      `the dashboard at ${base} did not answer /api/state -- ${reason}. is it running? keep-youtube-automation-alive.ps1 owns it`,
    );
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    throw new Error(`the dashboard at ${base} answered /api/state with HTTP ${res.status} -- the backend is up but unhealthy`);
  }
  try {
    return (await res.json()) as YoutubeDashboardState;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`the dashboard at ${base} answered /api/state with unparseable json -- ${reason}`);
  }
}

/** the three queue collectors share ONE refresh: whoever asks first pays for
 *  it, the others await the same promise, and a 5s TTL covers a probe burst
 *  that spans the cache window. a failure is never cached: the next poll
 *  retries the dashboard and says so again if it is still down. */
async function youtubeDashboardState(): Promise<YoutubeDashboardState> {
  const base = process.env[YOUTUBE_BASE_ENV]?.trim().replace(/\/+$/, '') || null;
  if (!base) {
    throw new Error(
      `${YOUTUBE_BASE_ENV} is not set in apps/api/.env, so the dashboard queues cannot be read. ` +
        `set it to the python dashboard's address (http://127.0.0.1:8129 locally)`,
    );
  }
  if (dashboardCache && Date.now() - dashboardCache.at < YOUTUBE_DASHBOARD_TTL_MS) {
    return dashboardCache.state;
  }
  let inflight = dashboardInflight;
  if (!inflight) {
    inflight = fetchYoutubeDashboard(base)
      .then((state) => {
        dashboardCache = { at: Date.now(), state };
        return state;
      })
      .finally(() => {
        dashboardInflight = null;
      });
    dashboardInflight = inflight;
  }
  return inflight;
}

/** the queue the dashboard computed, or a loud failure: a missing key means
 *  the payload shape drifted, and the section must say exactly that instead
 *  of quietly reading 0. */
function queueOf(state: YoutubeDashboardState, key: keyof YoutubeDashboardState): unknown[] {
  const value = state[key];
  if (!Array.isArray(value)) {
    throw new Error(
      `the dashboard's /api/state carries no ${key} array -- its payload shape drifted from ` +
        `youtube.com\\youtube-log-dashboard.py, which owns these keys`,
    );
  }
  return value;
}

async function readYoutubeQueue(id: string): Promise<StatusReport> {
  const state = await youtubeDashboardState();

  switch (id) {
    case 'youtube-rename': {
      const pending = queueOf(state, 'titleRenameQueue').length;
      const over = queueOf(state, 'titleOverlimit').length;
      return {
        up: true,
        detail:
          `youtube-rename: ${pending} picked title(s) waiting for the rename worker, ` +
          `${over} parked over the 100-unit limit. youtube.com-apply-title-renames.mjs applies ` +
          `the queue once youtube.com-queue-scanner.mjs finds it non-empty; parked rows stay put ` +
          `until the title quiz shortens them under the limit.`,
        pending,
      };
    }
    case 'youtube-playlist': {
      const pending = queueOf(state, 'playlistQueue').length;
      return {
        up: true,
        detail:
          `youtube-playlist: ${pending} confirmed pick(s) waiting for the playlist watcher. ` +
          `youtube.com-watch-game-playlists-api.mjs applies each row about 10s after it is ` +
          `confirmed in the game quiz; 0 is the healthy idle state, not a fault.`,
        pending,
      };
    }
    case 'youtube-description': {
      const pending = queueOf(state, 'descriptionQueue').length;
      return {
        up: true,
        detail:
          `youtube-description: ${pending} row(s) queued for description cleanup. ` +
          `run-description-cleanup.ps1 drives youtube.com-remove-restream-description-api.mjs, ` +
          `which strips the restream boilerplate; the queue scanner launches it when rows appear.`,
        pending,
      };
    }
    default:
      return {
        up: false,
        detail:
          `${id}: declared kind:status but apps/api/src/status.ts has no youtube queue mapped for it. ` +
          `map it to a dashboard queue key, or change its kind in packages/contracts/src/manifest.ts`,
      };
  }
}

// ---- proton vpn switching history ------------------------------------------

/** folder holding the desktop client's client-logs*.txt. */
export const PROTON_LOGS_ENV = 'SECTION_PROTON_LOGS';

async function readProton(): Promise<StatusReport> {
  const dir = process.env[PROTON_LOGS_ENV]?.trim() || null;
  if (!dir) {
    return {
      up: false,
      detail: `proton: ${PROTON_LOGS_ENV} is not set. set it to the Proton VPN client log folder (%LOCALAPPDATA%\\Proton\\Proton VPN\\Logs) in apps/api/.env, then restart the api`,
    };
  }
  try {
    const history = await readProtonHistory(dir);
    const last = history.sessions[0];
    const newest = history.newest ? ago(Date.now() - Date.parse(history.newest)) : 'unknown';
    return {
      up: true,
      detail: last
        ? `proton: ${history.sessions.length} sessions since ${history.oldest}; last ${last.server} at ${last.connectedAt}${last.endedAt ? '' : ' (no disconnect logged)'}; log written ${newest}`
        : `proton: logs readable but record no connected session since ${history.oldest}`,
    };
  } catch (err) {
    if (!(err instanceof ProtonError)) throw err;
    return { up: false, detail: `proton: ${err.message} -- ${err.hint}` };
  }
}

// ---- bitwarden vault -------------------------------------------------------
// "locked" is a normal state, not a fault: the section stays up (the cli
// answered) and the panel carries the verdict. only a cli that cannot answer
// at all -- missing binary, hung process, unreadable session key -- is down.

async function readVaultStatus(): Promise<StatusReport> {
  try {
    const report = await readVault();
    return { up: true, detail: report.detail };
  } catch (err) {
    if (!(err instanceof VaultError)) throw err;
    try {
      const relay = await engineFetch<{ ok?: boolean; pendingCount?: number }>('/api/vault/status');
      if (relay && typeof relay === 'object') {
        const pending = typeof relay.pendingCount === 'number' ? relay.pendingCount : 0;
        return {
          up: true,
          detail: `vault: approval relay ready · ${pending} pending`,
        };
      }
    } catch {
      // fall through to local VaultError
    }
    return { up: false, detail: `vault: ${err.message} -- ${err.hint}` };
  }
}

// ---- minimax code accounts -------------------------------------------------
// "nobody is signed in" and "this profile's token is expired" are both normal
// states: the helper answered, so the section stays up and the panel carries the
// verdict. only a helper that cannot run at all -- missing var, missing file, no
// pwsh, an answer that is not json -- is down.

async function readMinimaxStatus(): Promise<StatusReport> {
  try {
    const report = minimaxHelperConfigured()
      ? await readMinimax()
      : await readMinimaxCloud();
    return { up: true, detail: minimaxDetail(report) };
  } catch (err) {
    if (err instanceof DbUnavailableError) {
      return { up: false, detail: `minimax-code: ${err.message} -- check DATABASE_URL` };
    }
    if (!(err instanceof MinimaxError)) throw err;
    return { up: false, detail: `minimax-code: ${err.message} -- ${err.hint}` };
  }
}

// ---- adcode accounts -------------------------------------------------------
// same rule as minimax: "nobody signed in" and "the live sign-in is anonymous"
// are normal states the helper reports, so the section stays up; only a helper
// that cannot run is down.

async function readAdcodeStatus(): Promise<StatusReport> {
  try {
    const report = await readAdcode();
    return { up: true, detail: adcodeDetail(report) };
  } catch (err) {
    if (!(err instanceof AdcodeError)) throw err;
    return { up: false, detail: `adcode: ${err.message} -- ${err.hint}` };
  }
}

// ---- trae accounts ---------------------------------------------------------
// same rule as minimax and adcode: "no token on this machine" and "the live
// sign-in has no address the auth service will give" are normal states the
// helper reports, so the section stays up; only a helper that cannot run is
// down. a dead token is reported as a count in the detail, not as a fault --
// the pool as a whole still works, only that one row needs a fresh sign-in.

async function readTraeStatus(): Promise<StatusReport> {
  try {
    const report = await readTrae();
    return { up: true, detail: traeDetail(report) };
  } catch (err) {
    if (!(err instanceof TraeError)) throw err;
    return { up: false, detail: `trae: ${err.message} -- ${err.hint}` };
  }
}

// ---- antigravity accounts --------------------------------------------------
// same rule as minimax, adcode and trae: "no credential on this machine" and
// "the live sign-in names no account" are normal states the helper reports, so
// the section stays up; only a helper that cannot run is down. a spent access
// token is reported as a count in the detail, not as a fault -- the refresh
// token behind it is still good, so that profile comes back on the next
// switch.

async function readAntigravityStatus(): Promise<StatusReport> {
  try {
    const report = await readAntigravity();
    return { up: true, detail: antigravityDetail(report) };
  } catch (err) {
    if (!(err instanceof AntigravityError)) throw err;
    return { up: false, detail: `antigravity: ${err.message} -- ${err.hint}` };
  }
}

// ---- freebuff accounts ------------------------------------------------------
// same rule as minimax, adcode, trae and antigravity: "no sign-in on this
// machine" is a normal state the helper reports, so the section stays up; only
// a helper that cannot run is down. an account whose allowance was never read
// is not a fault either -- its token travels with it, so the panel can read it
// later with the app closed.

async function readFreebuffStatus(): Promise<StatusReport> {
  try {
    const report = await readFreebuff();
    return { up: true, detail: freebuffDetail(report) };
  } catch (err) {
    if (!(err instanceof FreebuffError)) throw err;
    return { up: false, detail: `freebuff: ${err.message} -- ${err.hint}` };
  }
}

// ---- chatgpt accounts -------------------------------------------------------
// same rule as minimax, adcode, trae, antigravity and freebuff: "no sign-in on
// this machine" is a normal state the helper reports, so the section stays up;
// only a helper that cannot run is down. an account whose allowance was never
// read is not a fault either -- its token travels with it, so the panel can
// read it later with the app closed.

async function readChatgptStatus(): Promise<StatusReport> {
  try {
    const report = await readChatgpt();
    return { up: true, detail: chatgptDetail(report) };
  } catch (err) {
    if (!(err instanceof ChatgptError)) throw err;
    return { up: false, detail: `chatgpt: ${err.message} -- ${err.hint}` };
  }
}

// ---- muse accounts ---------------------------------------------------------
// same rule as minimax, adcode, trae, antigravity, freebuff and chatgpt: "no
// account captured on this machine" is a normal state the helper reports, so the
// section stays up; only a helper that cannot run is down. the pool is empty
// until an account is captured, and that is not a fault.

async function readMuseStatus(): Promise<StatusReport> {
  try {
    const report = await readMuse();
    return { up: true, detail: museDetail(report) };
  } catch (err) {
    if (!(err instanceof MuseError)) throw err;
    return { up: false, detail: `muse: ${err.message} -- ${err.hint}` };
  }
}

// ---- facebook accounts ------------------------------------------------------
// same rule as muse and the rest: "no account captured on this machine" is a
// normal state the helper reports, so the section stays up; only a helper that
// cannot run is down. the pool is empty until an account is captured, and that
// is not a fault.

async function readFacebookStatus(): Promise<StatusReport> {
  try {
    const report = await readFacebook();
    return { up: true, detail: facebookDetail(report) };
  } catch (err) {
    if (!(err instanceof FacebookError)) throw err;
    return { up: false, detail: `facebook: ${err.message} -- ${err.hint}` };
  }
}

// ---- qoder accounts ---------------------------------------------------------
// same rule as minimax, adcode, trae, antigravity and freebuff: "no sign-in on
// this machine" is a normal state the helper reports, so the section stays up;
// only a helper that cannot run is down. an account whose credits were never
// read is not a fault either -- the numbers are the ones the ide itself wrote.

async function readQoderStatus(): Promise<StatusReport> {
  try {
    const report = await readQoder();
    return { up: true, detail: qoderDetail(report) };
  } catch (err) {
    if (!(err instanceof QoderError)) throw err;
    return { up: false, detail: `qoder: ${err.message} -- ${err.hint}` };
  }
}

// ---- workbuddy accounts -----------------------------------------------------
// same rule as minimax, adcode, trae, antigravity, freebuff and qoder: "no
// signed-in account on this machine" is a normal state the helper reports, so
// the section stays up; only a helper that cannot run is down. the live
// allowance needs the running app (the session token only exists there), and
// that is a button, not a fault.

async function readWorkBuddyStatus(): Promise<StatusReport> {
  try {
    const report = await readWorkBuddy();
    return { up: true, detail: workbuddyDetail(report) };
  } catch (err) {
    if (!(err instanceof WorkBuddyError)) throw err;
    return { up: false, detail: `workbuddy: ${err.message} -- ${err.hint}` };
  }
}

// ---- patched vendor binaries ------------------------------------------------
// unlike vault/minimax/adcode, a verdict of "reverted" IS a fault here: the
// whole point is that a vendor update overwrote a patch, so the tab goes red and
// the detail names the app, the sentinel that disappeared and the command that
// puts it back. a row is only ever green when bytes in the live file prove the
// patch, so red never means "we could not look" -- it means the patch moved.

async function readPatchesStatus(): Promise<StatusReport> {
  try {
    const report = await readPatches();
    return {
      up: report.summary.attention === 0,
      detail: patchesDetail(report),
      pending: report.summary.attention,
    };
  } catch (err) {
    if (!(err instanceof PatchError)) throw err;
    return { up: false, detail: `patches: ${err.message} -- ${err.hint}` };
  }
}

// ---- free-pi sessions ------------------------------------------------------
// the section is up when the scan itself worked, NOT when every log is clean:
// an old session with a torn last line is a fact about that session, not a
// broken tab. so the dot goes red only when the folder could not be read at
// all, which is the case where the list on screen is not the truth.

async function readSessionsStatus(): Promise<StatusReport> {
  try {
    const report = await readSessions();
    const broken = report.sessions.filter((s) => s.error).length;
    const named = report.sessions.filter((s) => s.name).length;
    return {
      up: true,
      detail:
        `${report.total} session(s) under ${report.scanRoot} (${named} named)` +
        (broken > 0 ? `, ${broken} with an unreadable log` : ''),
    };
  } catch (err) {
    if (!(err instanceof SessionsError)) throw err;
    return { up: false, detail: `sessions: ${err.message} -- ${err.hint}` };
  }
}

// ---- the agents.md sync ----------------------------------------------------
// the section is up when every copy that CAN be checked matches the source. a
// harness that is not installed is not a fault and never turns the dot red;
// a copy that is stale is a fault, because that harness is running old rules.

async function readAgentsSyncStatus(): Promise<StatusReport> {
  let report: Awaited<ReturnType<typeof readAgentsSync>>;
  let deviceNote = '';
  try {
    const cfg = loadAgentsSyncConfig();
    report = await readAgentsSync(cfg);
  } catch (err) {
    if (!(err instanceof AgentsSyncError)) throw err;
    try {
      const devs = await listOnlineWorkstations();
      const dev = devs[0];
      if (!dev) {
        return { up: false, detail: `agents-md: ${err.message} -- ${err.hint} (no online Tailnet workstation found)` };
      }
      const remote = await readRemoteAgentsSync(dev);
      report = remote;
      deviceNote = ` via ${remote.device}`;
    } catch (remoteErr) {
      if (remoteErr instanceof AgentsSyncError) {
        return { up: false, detail: `agents-md: ${remoteErr.message} -- ${remoteErr.hint}` };
      }
      const msg = remoteErr instanceof Error ? remoteErr.message : String(remoteErr);
      return { up: false, detail: `agents-md: ${msg}` };
    }
  }

  try {
    const { summary, source, watcher } = report;

    if ('error' in source) {
      return {
        up: false,
        detail: `agents-md${deviceNote}: ${source.error}. nothing can be compared until the source is back`,
      };
    }

    const parts = [
      `${summary.ok}/${summary.total} copies match the source (${source.bytes} bytes, ${source.lines} lines)`,
      summary.notInstalled > 0 ? `${summary.notInstalled} harness(es) not installed` : null,
      summary.pending > 0 ? `${summary.pending} waiting for the app to write its own file` : null,
      summary.unverified > 0 ? `${summary.unverified} unverified` : null,
      watcher.running ? `watcher running (pid ${watcher.pid})` : 'watcher NOT running',
      watcher.lastRunAt ? `last sync ${watcher.lastRunAt}` : 'no sync recorded',
    ].filter(Boolean);

    // a broken copy is a finding, so the banner has to name it: a count alone
    // would make the tab look identical to a probe that failed to answer.
    const broken = report.targets.filter((t) =>
      ['stale', 'oversize', 'missing', 'link-broken', 'reported-failed'].includes(t.verdict),
    );

    return {
      up: summary.attention === 0,
      detail:
        `agents-md${deviceNote}: ${parts.join(', ')}` +
        (broken.length ? `. NEEDS ATTENTION: ${broken.map((t) => `${t.label} (${t.verdict})`).join(', ')}` : ''),
      pending: summary.attention,
    };
  } catch (err) {
    if (!(err instanceof AgentsSyncError)) throw err;
    return { up: false, detail: `agents-md: ${err.message} -- ${err.hint}` };
  }
}

// ---- databases: supabase & neon --------------------------------------------

async function readSupabaseStatus(): Promise<StatusReport> {
  try {
    const report = await readSupabase();
    return {
      up: true,
      detail: supabaseDetail(report),
    };
  } catch (err) {
    if (err instanceof DatabasesError) {
      return { up: false, detail: `supabase: ${err.message}` };
    }
    return { up: false, detail: `supabase: ${(err as Error).message}` };
  }
}

async function readNeonStatus(): Promise<StatusReport> {
  try {
    const report = await readNeon();
    return {
      up: true,
      detail: neonDetail(report),
    };
  } catch (err) {
    if (err instanceof DatabasesError) {
      return { up: false, detail: `neon: ${err.message}` };
    }
    return { up: false, detail: `neon: ${(err as Error).message}` };
  }
}

// ---- deployments: vercel & render ----------------------------------------

async function readVercelStatus(): Promise<StatusReport> {
  try {
    const report = await readVercel();
    return {
      up: true,
      detail: vercelDetail(report),
    };
  } catch (err) {
    if (err instanceof DeploymentsError) {
      return { up: false, detail: `vercel: ${err.message}` };
    }
    return { up: false, detail: `vercel: ${(err as Error).message}` };
  }
}

async function readRenderStatus(): Promise<StatusReport> {
  try {
    const report = await readRender();
    return {
      up: true,
      detail: renderDetail(report),
    };
  } catch (err) {
    if (err instanceof DeploymentsError) {
      return { up: false, detail: `render: ${err.message}` };
    }
    return { up: false, detail: `render: ${(err as Error).message}` };
  }
}


