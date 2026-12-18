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
import { ConfigError, baseEnvName, loadConfig, type MonitorConfig } from './config.js';
import { probeSection } from './probe.js';
import { ProxyError, errorPage, proxy, readBody, requestHeaders, send } from './proxy.js';
import { probeStatus, hasStatusCollector } from './status.js';
import { getDevice, listDevices } from './devices.js';
import { createDeviceFetch, readRemoteSectionBase, runPowerShell, SshError } from './device-ssh.js';
import { createMinimaxApp } from './minimax-routes.js';
import { startAntigravityQuotaKeeper } from './antigravity.js';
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
import { createAgentsSyncApp } from './agents-sync-routes.js';
import { createCoreApp } from './core-routes.js';
import { createNodeListener } from './hono-bridge.js';
import { createPoolApp } from './pool-routes.js';
import { createVaultLeaseApp } from './vault-lease-routes.js';
import { createAgentCommsApp } from './agent-comms-routes.js';
import { startDeploymentsKeeper } from './deployments.js';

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

const coreListener = createNodeListener(
  createCoreApp({ startedAt, config, descriptors, healthFor, pickOnlineWorkstation }),
);
const agentsSyncListener = createNodeListener(createAgentsSyncApp(config.allowedOrigins));
const poolListener = createNodeListener(createPoolApp(config.allowedOrigins));
const minimaxListener = createNodeListener(createMinimaxApp(config.allowedOrigins));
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

  if (path === '/api/vault/leases' || path.startsWith('/api/vault/leases/') || path.startsWith('/api/vault/broker/')) {
    const vaultLeaseListener = createNodeListener(createVaultLeaseApp(config.allowedOrigins, () => req));
    await vaultLeaseListener(req, res);
    return;
  }

  if (path === '/api/announcements' || path.startsWith('/api/announcements/') || path.startsWith('/api/agent-chat/')) {
    const commsListener = createNodeListener(createAgentCommsApp(config.allowedOrigins, () => req));
    await commsListener(req, res);
    return;
  }

  // ---- api ---------------------------------------------------------------
  if (
    path === '/api/health' ||
    path === '/api/sections' ||
    path.startsWith('/api/sections/') ||
    path === '/api/proton/history' ||
    path === '/api/vault/status' ||
    path === '/api/vault/unlock' ||
    path === '/api/vault/sync' ||
    path === '/api/patches' ||
    path === '/api/sessions' ||
    path.startsWith('/api/sessions/') ||
    path.startsWith('/api/github/') ||
    path === '/api/supabase/usage' ||
    path === '/api/neon/usage' ||
    path === '/api/vercel/usage' ||
    path === '/api/render/usage' ||
    path === '/api/audio/transcripts'
  ) {
    await coreListener(req, res);
    return;
  }

  if (path === '/api/agents-sync' || path.startsWith('/api/agents-sync/')) {
    await agentsSyncListener(req, res);
    return;
  }

  if (path.startsWith('/api/minimax/')) {
    await minimaxListener(req, res);
    return;
  }
  if (/^\/api\/(adcode|trae|antigravity|qoder|workbuddy|freebuff|chatgpt|muse|facebook)(\/|$)/.test(path)) {
    await poolListener(req, res);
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
