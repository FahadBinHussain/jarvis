/**
 * Engine passthrough: the two engine endpoints the service's public port
 * must answer, proxied to the engine process running beside the api in
 * the same Render deployment (see scripts/render-start.mjs).
 *
 * GET /health -- Render's health check. the engine's own liveness + db
 * reachability; unauthenticated upstream, and the api must not 401 it
 * or Render never marks the service live.
 *
 * POST /pubsub -- Gmail push notifications land here from Google. the
 * engine verifies the push itself (x-pubsub-token header or ?token=
 * against PUBSUB_VERIFICATION_TOKEN, 401 on mismatch -- see
 * apps/engine/src/server.ts), so the api forwards the request verbatim
 * and adds no credential of its own: no Bearer shared secret, no
 * session. stripping the token would break the push; adding one would
 * be a credential the engine never asked for.
 *
 * POST /outlook-webhook -- Microsoft Graph change notifications land
 * here. public like /pubsub: Graph cannot send our bearer, and the
 * engine verifies the clientState on every notification itself (and
 * answers the validationToken handshake), so the api forwards verbatim
 * and adds no credential.
 *
 * POST /api/proton/sync + POST /api/yahoo/sync -- the cron triggers.
 * these are NOT public: server.ts runs the auth gate first, so the
 * caller must present MONITOR_API_TOKEN (or a session) before this
 * mount sees the request. the caller's credential is then swapped for
 * ENGINE_SHARED_SECRET, which is the only credential the engine
 * accepts -- the cron never holds the engine secret, and the engine
 * never sees the monitor token. (before this mount existed the cron
 * jobs pointed at a dead host and proton/yahoo sync was dark from
 * 2026-12-05; the engine routes existed all along, unreachable.)
 *
 * This mount is wired in server.ts with the other mounts, after the
 * gate: the gate lets /health + /pubsub + /outlook-webhook through
 * (isPublicPath in auth.ts, pinned by the auth tests), and the mount
 * itself is method-gated. nothing else is proxied -- the rest of the
 * engine's /api/* surface stays behind the api's own gates.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { engineBase, engineSecret, EngineConfigError } from './engine.js';
import { ProxyError, proxy, readBody, requestHeaders, send } from './proxy.js';

/** same bound as every engine call in engine.ts. */
const ENGINE_TIMEOUT_MS = 10_000;

function json(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  send(res, status, { 'content-type': 'application/json; charset=utf-8' }, body);
}

export async function mountEnginePassthroughRoutes(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
  const path = url.pathname;
  const method = req.method ?? 'GET';

  const isHealth = path === '/health' && method === 'GET';
  const isPubsub = path === '/pubsub' && method === 'POST';
  const isOutlookWebhook = path === '/outlook-webhook' && method === 'POST';
  // gated by requireAuth in server.ts before this mount runs -- the
  // caller already proved MONITOR_API_TOKEN or a session.
  const isSyncTrigger =
    method === 'POST' && (path === '/api/proton/sync' || path === '/api/yahoo/sync');
  const isInstantStatus = method === 'GET' && path === '/api/instant/status';
  if (!isHealth && !isPubsub && !isOutlookWebhook && !isSyncTrigger && !isInstantStatus) return false;

  let base: string;
  let secret: string | null = null;
  try {
    base = engineBase().replace(/\/+$/, '');
    if (isSyncTrigger || isInstantStatus) secret = engineSecret();
  } catch (err) {
    if (err instanceof EngineConfigError) {
      json(res, 502, {
        ok: false,
        error: err.message,
        fix: 'set ENGINE_BASE_URL (and ENGINE_SHARED_SECRET) in the service env and redeploy.',
      });
      return true;
    }
    throw err;
  }

  const target = isHealth
    ? `${base}/health`
    : isPubsub
      ? `${base}/pubsub${url.search}`
      : isOutlookWebhook
        ? `${base}/outlook-webhook${url.search}`
        : `${base}${path}`;
  const headers = requestHeaders(req);
  if (isSyncTrigger || isInstantStatus) {
    // swap the caller's monitor credential for the engine's own.
    // requestHeaders already strips authorization + cookie.
    headers['authorization'] = `Bearer ${secret}`;
    headers['content-type'] = 'application/json';
  }
  try {
    const result = await proxy({
      target,
      method,
      headers,
      body: await readBody(req),
      timeoutMs: ENGINE_TIMEOUT_MS,
    });
    send(res, result.status, result.headers, result.body);
  } catch (err) {
    if (err instanceof ProxyError) {
      json(res, err.status, { ok: false, error: err.message, fix: err.hint });
      return true;
    }
    throw err;
  }
  return true;
}
