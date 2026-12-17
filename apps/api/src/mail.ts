import type { IncomingMessage, ServerResponse } from 'node:http';
import { engineFetch, enginePost } from './engine.js';
import { readBody, send } from './proxy.js';

/**
 * Mail routes: the shell's own proxy to the sync engine.
 *
 * Port of Wopr's `monitor/apps/cloud/src/app/api/engine/{mail,accounts,
 * thread,message,modify,send,trash,untrash,unsubscribe}/route.ts` plus the
 * `[...path]` catch-all's mail roots, re-homed here: one domain, one file,
 * the same shape as the other collectors in this api (minimax.ts, vault.ts).
 *
 *   GET  /api/mail            -> engine GET  /api/mail?folder=&limit=&offset=&q=&provider=&account=
 *   GET  /api/mail/accounts   -> engine GET  /api/accounts
 *   GET  /api/mail/thread     -> engine GET  /api/thread?account=&thread=
 *   GET  /api/mail/message    -> engine GET  /api/message?account=&id=
 *   POST /api/mail/send       -> engine POST /api/send       (NEVER retried)
 *   POST /api/mail/modify     -> engine POST /api/modify     (retry-once on the edge page)
 *   POST /api/mail/trash      -> engine POST /api/trash      (retry-once on the edge page)
 *   POST /api/mail/untrash    -> engine POST /api/untrash    (no retry)
 *   POST /api/mail/unsubscribe-> engine POST /api/unsubscribe (retry-once on the edge page)
 *
 * The retry rule is copied exactly from Wopr's lib/engine.ts via
 * enginePost's retryEdgeOnce: it fires ONLY when the host's edge answered
 * its html error page (502/503/504) -- proof the request never reached
 * the engine, so re-issuing cannot double-apply. send never retries: a
 * send that somehow did land must not be duplicated. untrash never
 * retries either (Wopr's own untrash proxy passed no retry flag).
 * unsubscribe retries the same way Wopr's did: the engine answers 422,
 * not a side effect, when nothing works, so an edge-page retry is safe.
 *
 * Query params pass through verbatim -- the engine owns the semantics of
 * folder/limit/offset/q/provider/account, and this proxy must not invent
 * defaults the engine would not. Errors surface as { error, fix } JSON,
 * loud, never an empty list pretending to be "no mail".
 *
 * server.ts does NOT call this directly yet -- the integrator wires
 * mountMailRoutes into the request handler. Auth is the gate-4 shell
 * auth in server.ts (the same gate every other route sits behind);
 * this module never decides who may call it.
 */

function json(res: ServerResponse, status: number, payload: unknown): void {
  send(res, status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, JSON.stringify(payload));
}

/** an engine failure, as the web's RequestError prints it: the engine's
 *  own sentence plus where to look. enginePost/engineFetch already carry
 *  the loud message (config mismatch, timeout, edge page collapsed);
 *  this only adds the fix line, never swallows the reason. */
function engineFailure(res: ServerResponse, e: unknown): void {
  json(res, 502, {
    ok: false,
    error: e instanceof Error ? e.message : String(e),
    fix: 'the engine did not answer cleanly -- check the engine service on its host, then ENGINE_BASE_URL / ENGINE_SHARED_SECRET in apps/api/.env',
  });
}

function badBody(res: ServerResponse, what: string): void {
  json(res, 400, { ok: false, error: what, fix: 'the panel posts a JSON object with the fields the route names' });
}

async function readJsonObject(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const raw = await readBody(req);
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8')) as unknown;
  } catch (err) {
    throw new Error(`the request body is not json -- ${(err as Error).message}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return parsed as Record<string, unknown>;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

export async function mountMailRoutes(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
  const path = url.pathname;
  const method = req.method ?? 'GET';

  if (!path.startsWith('/api/mail')) return false;

  // ---- reads -------------------------------------------------------------
  if (method === 'GET' && path === '/api/mail') {
    // verbatim passthrough: folder/limit/offset/q/provider/account. the
    // engine defaults folder=inbox when absent; this proxy adds nothing.
    try {
      const data = await engineFetch<unknown>(`/api/mail${url.search}`);
      json(res, 200, data);
    } catch (e) {
      engineFailure(res, e);
    }
    return true;
  }

  if (method === 'GET' && path === '/api/mail/accounts') {
    try {
      const data = await engineFetch<unknown>('/api/accounts');
      json(res, 200, data);
    } catch (e) {
      engineFailure(res, e);
    }
    return true;
  }

  if (method === 'GET' && path === '/api/mail/thread') {
    const account = url.searchParams.get('account');
    const thread = url.searchParams.get('thread');
    if (!account || !thread) {
      badBody(res, 'account and thread query params are required');
      return true;
    }
    try {
      const data = await engineFetch<unknown>(
        `/api/thread?account=${encodeURIComponent(account)}&thread=${encodeURIComponent(thread)}`,
      );
      json(res, 200, data);
    } catch (e) {
      engineFailure(res, e);
    }
    return true;
  }

  if (method === 'GET' && path === '/api/mail/message') {
    const account = url.searchParams.get('account');
    const id = url.searchParams.get('id');
    if (!account || !id) {
      badBody(res, 'account and id query params are required');
      return true;
    }
    try {
      const data = await engineFetch<unknown>(
        `/api/message?account=${encodeURIComponent(account)}&id=${encodeURIComponent(id)}`,
      );
      json(res, 200, data);
    } catch (e) {
      engineFailure(res, e);
    }
    return true;
  }

  // ---- writes ------------------------------------------------------------
  if (method === 'POST' && path === '/api/mail/send') {
    let body: Record<string, unknown> | null;
    try {
      body = await readJsonObject(req);
    } catch (e) {
      badBody(res, e instanceof Error ? e.message : String(e));
      return true;
    }
    if (!body || !isNonEmptyString(body['account']) || !isNonEmptyString(body['to']) || typeof body['body'] !== 'string') {
      badBody(res, 'account, to and body are required');
      return true;
    }
    try {
      // NEVER retried: a send that landed must not duplicate.
      const data = await enginePost<unknown>('/api/send', body);
      json(res, 200, data);
    } catch (e) {
      engineFailure(res, e);
    }
    return true;
  }

  if (method === 'POST' && path === '/api/mail/modify') {
    let body: Record<string, unknown> | null;
    try {
      body = await readJsonObject(req);
    } catch (e) {
      badBody(res, e instanceof Error ? e.message : String(e));
      return true;
    }
    if (!body || !isNonEmptyString(body['account']) || !Array.isArray(body['ids']) || body['ids'].length === 0) {
      badBody(res, 'account and a non-empty ids array are required');
      return true;
    }
    try {
      const data = await enginePost<unknown>('/api/modify', body, { retryEdgeOnce: true });
      json(res, 200, data);
    } catch (e) {
      engineFailure(res, e);
    }
    return true;
  }

  if (method === 'POST' && path === '/api/mail/trash') {
    let body: Record<string, unknown> | null;
    try {
      body = await readJsonObject(req);
    } catch (e) {
      badBody(res, e instanceof Error ? e.message : String(e));
      return true;
    }
    if (!body || !isNonEmptyString(body['account']) || !Array.isArray(body['ids']) || body['ids'].length === 0) {
      badBody(res, 'account and a non-empty ids array are required');
      return true;
    }
    try {
      const data = await enginePost<unknown>('/api/trash', body, { retryEdgeOnce: true });
      json(res, 200, data);
    } catch (e) {
      engineFailure(res, e);
    }
    return true;
  }

  if (method === 'POST' && path === '/api/mail/untrash') {
    let body: Record<string, unknown> | null;
    try {
      body = await readJsonObject(req);
    } catch (e) {
      badBody(res, e instanceof Error ? e.message : String(e));
      return true;
    }
    if (!body || !isNonEmptyString(body['account']) || !Array.isArray(body['ids']) || body['ids'].length === 0) {
      badBody(res, 'account and a non-empty ids array are required');
      return true;
    }
    try {
      const data = await enginePost<unknown>('/api/untrash', body);
      json(res, 200, data);
    } catch (e) {
      engineFailure(res, e);
    }
    return true;
  }

  if (method === 'POST' && path === '/api/mail/unsubscribe') {
    let body: Record<string, unknown> | null;
    try {
      body = await readJsonObject(req);
    } catch (e) {
      badBody(res, e instanceof Error ? e.message : String(e));
      return true;
    }
    if (!body || !isNonEmptyString(body['account']) || !isNonEmptyString(body['id'])) {
      badBody(res, 'account and id (a gmail message id) are required');
      return true;
    }
    try {
      const data = await enginePost<unknown>('/api/unsubscribe', body, { retryEdgeOnce: true });
      json(res, 200, data);
    } catch (e) {
      engineFailure(res, e);
    }
    return true;
  }

  // a /api/mail* path that is none of the above: name it loudly instead
  // of falling through to the static handler (which would serve the SPA
  // shell and look like a working route that returns html).
  json(res, 404, {
    ok: false,
    error: `no mail route for ${method} ${path}`,
    fix: 'known mail routes: GET /api/mail, /api/mail/accounts, /api/mail/thread, /api/mail/message; POST /api/mail/send, /api/mail/modify, /api/mail/trash, /api/mail/untrash, /api/mail/unsubscribe',
  });
  return true;
}
