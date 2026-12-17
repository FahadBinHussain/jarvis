import type { IncomingMessage, ServerResponse } from 'node:http';

/**
 * Pulse config: GET /api/pulse/config.
 *
 * Returns the Grafana Cloud embed URL from the SERVER env GRAFANA_EMBED_URL
 * -- never a VITE_* build var (build-time baked = redeploy to rotate).
 * The dashboards themselves stay as-is in monitor/grafana/
 * (quota-and-sync.json, mail-analytics.json).
 *
 * An unset URL is a normal 200 with configured:false, NOT an error: the
 * Pulse tab renders that as a loud "not configured" panel with the fix,
 * never a blank frame. A 5xx here would hide the fix behind a transport
 * error, which is exactly the silence the shell forbids.
 *
 * Wiring (integrator, server.ts -- this module does NOT edit server.ts):
 *   import { mountPulseRoutes } from './pulse.js';
 *   if (await mountPulseRoutes(req, res)) return;
 * placed with the other /api/* routes, before the generic /api/ 404.
 *
 * Env (integrator owns .env.example): GRAFANA_EMBED_URL -- a Grafana Cloud
 * dashboard/panel share embed URL, copied from the quota dashboard's
 * share -> embed. Rotate it by changing the Render env var, no rebuild.
 */

export interface PulseConfig {
  ok: boolean;
  configured: boolean;
  /** the embed URL when configured, null when not. */
  url: string | null;
  /** how to configure it, when it is not. */
  fix: string | null;
}

export function readPulseConfig(): PulseConfig {
  const url = process.env['GRAFANA_EMBED_URL']?.trim() || '';
  if (!url) {
    return {
      ok: true,
      configured: false,
      url: null,
      fix: 'set GRAFANA_EMBED_URL in the api env to a Grafana Cloud dashboard embed URL (quota dashboard -> share -> embed; dashboards live in monitor/grafana/), then restart the api -- no rebuild needed, the value is read at request time.',
    };
  }
  return { ok: true, configured: true, url, fix: null };
}

function json(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': String(Buffer.byteLength(body)),
  });
  res.end(body);
}

/** true when this request was the pulse config route and has been answered. */
export async function mountPulseRoutes(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
  if (url.pathname !== '/api/pulse/config') return false;
  if ((req.method ?? 'GET') !== 'GET') {
    json(res, 405, { ok: false, error: 'pulse config is GET only', fix: 'send GET /api/pulse/config (the Pulse tab does this)' });
    return true;
  }
  json(res, 200, readPulseConfig());
  return true;
}
