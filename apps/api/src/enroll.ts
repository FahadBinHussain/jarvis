import type { IncomingMessage, ServerResponse } from 'node:http';
import { engineBase, EngineConfigError } from './engine.js';

/**
 * Enroll redirects: GET /api/enroll, /api/enroll/google, /api/enroll/microsoft.
 *
 * Port of Wopr's `app/api/engine/enroll/route.ts` (and its google/microsoft
 * siblings): the enroll flow lives on the engine -- it owns the OAuth
 * clients -- so the shell only hands the browser over to it with a 302.
 * The OAuth redirect URIs point at the engine, and the engine 302s back to
 * SHELL_BASE_URL/?enrolled=<email> / ?enroll_error=<detail>; nothing about
 * that changes in phase 1.
 *
 * Wiring (integrator, server.ts -- this module does NOT edit server.ts):
 *   import { mountEnrollRoutes } from './enroll.js';
 *   if (await mountEnrollRoutes(req, res)) return;
 * placed with the other /api/* routes, before the generic /api/ 404.
 *
 * Auth: these are browser navigations (the Overview enroll buttons link
 * here), so they ride the same session gate as the other session routes
 * once gate 4 lands -- the mount is called behind that gate by the
 * integrator, exactly like the mail session routes.
 */

const ROUTES: Record<string, string> = {
  '/api/enroll': '/enroll',
  '/api/enroll/google': '/enroll/google',
  '/api/enroll/microsoft': '/enroll/microsoft',
};

function json(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': String(Buffer.byteLength(body)),
  });
  res.end(body);
}

/** true when this request was an enroll route and has been answered. */
export async function mountEnrollRoutes(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
  const target = ROUTES[url.pathname];
  if (!target) return false;
  if ((req.method ?? 'GET') !== 'GET') {
    json(res, 405, { ok: false, error: `enroll is GET only`, fix: `open ${url.pathname} in the browser (the Overview enroll buttons do this)` });
    return true;
  }
  let base: string;
  try {
    base = engineBase();
  } catch (e) {
    json(res, 502, {
      ok: false,
      error: e instanceof EngineConfigError ? e.message : String(e),
      fix: 'set ENGINE_BASE_URL (and ENGINE_SHARED_SECRET) in apps/api/.env, then restart the api',
    });
    return true;
  }
  res.writeHead(302, { location: `${base}${target}` });
  res.end();
  return true;
}
