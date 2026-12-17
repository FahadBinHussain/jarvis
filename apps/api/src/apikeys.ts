import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { engineBase, engineSecret, engineFetch, enginePost, EngineConfigError, EngineUnreachableError } from './engine.js';
import { readBody } from './proxy.js';

/**
 * API keys (session management) + the /api/v1/* machine API.
 *
 * Port of Wopr's `app/api/admin/apikeys/*` (session routes) and
 * `src/lib/apikeys.ts` + `app/api/v1/*` (keyed routes), adapted from
 * Next.js route handlers to this server's mount convention:
 *
 *   import { mountApikeysRoutes } from './apikeys.js';
 *   if (await mountApikeysRoutes(req, res)) return;
 * placed with the other /api/* routes, before the generic /api/ 404.
 * This module does NOT edit server.ts -- the integrator wires the mount.
 *
 * Rules carried over verbatim from Wopr:
 * - the shell never sees a key's hash on disk and never stores a key:
 *   it hashes the presented key (SHA-256, server-side, first), asks the
 *   engine to verify the hash (POST /api/apikeys/verify, behind the
 *   shared secret), and enforces the endpoint's required scope on the
 *   answer. The raw key never leaves the caller.
 * - a wrong, revoked or expired key is a 401; a key without the scope is
 *   a 403 NAMING the scope it lacks; a rate-limited key is a 429 with
 *   Retry-After. The engine's own 401 (bad ENGINE_SHARED_SECRET) is a
 *   different error and stays a config error -- told apart by the
 *   response body, never guessed.
 * - both prefixes are accepted: `monitor_` (issued since 2026-11-28)
 *   and legacy `mchk_` -- the live key mk_eZaqb4ZpTE6L is an mchk_ key
 *   and must keep working.
 * - the list never shows hashes; create returns the raw secret ONCE
 *   (201) and the server forgets it; revoke is final -- rotate instead.
 * - send is NEVER retried (a send that landed must not duplicate);
 *   modify/trash/untrash/unsubscribe retry ONCE on the host's edge page
 *   only (proof the request never reached the engine).
 *
 * Session routes (GET/POST /api/apikeys, POST /api/apikeys/:keyId/revoke)
 * ride the same session gate as the other session routes once gate 4
 * lands -- the mount is called behind that gate by the integrator.
 * createdBy: the engine REQUIRES a non-empty createdBy on create (audit
 * label). Gate 4 passes the session email via opts.createdBy; until then
 * the caller may send createdBy in the body, else the shell records
 * 'shell' -- truthful (it was created via the shell), never a guessed
 * address. The security boundary is the session gate + shared secret,
 * not this label.
 */

export interface ApiKeyRow {
  keyId: string;
  name: string;
  scopes: string[];
  createdBy: string;
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface VerifiedApiKey {
  keyId: string;
  scopes: string[];
}

/** a verification failure that maps straight onto an HTTP answer. */
export class ApiKeyAuthError extends Error {
  readonly status: number;
  readonly retryAfterSec?: number;

  constructor(status: 401 | 429, message: string, retryAfterSec?: number) {
    super(message);
    this.status = status;
    this.retryAfterSec = retryAfterSec;
  }
}

/** shape check for a presented key, before any hashing or network:
 *  a malformed value is rejected without touching the engine. */
export function isApiKeyFormat(raw: string): boolean {
  return /^(mchk|monitor)_(live|test)_[A-Za-z0-9_-]{43}$/.test(raw);
}

function hashApiKey(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

/** verify a presented key against the engine. throws ApiKeyAuthError
 *  (401 invalid/revoked/expired, 429 rate limited), EngineConfigError
 *  (the shared secret mismatched) or EngineUnreachableError. */
export async function verifyApiKey(rawKey: string, path: string, method: string): Promise<VerifiedApiKey> {
  const base = engineBase();
  const secret = engineSecret();
  let res: Response;
  try {
    res = await fetch(`${base}/api/apikeys/verify`, {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
      body: JSON.stringify({ keyHash: hashApiKey(rawKey), path, method }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (e) {
    throw new EngineUnreachableError(
      `engine unreachable at ${base} (${e instanceof Error ? e.message : String(e)}). if the host is the render free tier it may be waking from sleep -- retry in a minute.`,
    );
  }
  const body = (await res.json().catch(() => null)) as {
    ok?: boolean;
    error?: string;
    keyId?: string;
    scopes?: string[];
  } | null;
  if (res.status === 401) {
    // the engine's own gate says 'unauthorized' -- that is the shared
    // secret, a config error. anything else is the verify handler
    // refusing the key itself.
    if (body?.error === 'unauthorized') {
      throw new EngineConfigError(
        'the engine refused the shell (401) -- ENGINE_SHARED_SECRET does not match the value the engine holds.',
      );
    }
    throw new ApiKeyAuthError(401, body?.error ?? 'invalid api key');
  }
  if (res.status === 429) {
    const retryAfter = res.headers.get('retry-after');
    throw new ApiKeyAuthError(429, body?.error ?? 'rate limited', retryAfter ? Number(retryAfter) : undefined);
  }
  if (!res.ok || !body?.ok) {
    throw new EngineUnreachableError(
      `engine verify answered ${res.status}${body?.error ? `: ${body.error}` : ''} -- the key could not be checked.`,
    );
  }
  return { keyId: body.keyId ?? '', scopes: Array.isArray(body.scopes) ? body.scopes : [] };
}

// ---- response helpers (this server has no shared responder outside
// server.ts, and this module must not edit server.ts, so the mount
// answers with its own small json/err writers) ---------------------------

function json(res: ServerResponse, status: number, payload: unknown, extraHeaders?: Record<string, string>): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': String(Buffer.byteLength(body)),
    ...extraHeaders,
  });
  res.end(body);
}

function engineError(res: ServerResponse, e: unknown): void {
  const message = e instanceof Error ? e.message : String(e);
  json(res, 502, {
    ok: false,
    error: message,
    fix: e instanceof EngineConfigError
      ? 'set ENGINE_BASE_URL and ENGINE_SHARED_SECRET (same value the engine holds) in apps/api/.env, then restart the api'
      : 'the engine did not answer -- retry in a minute; if it persists, check the engine service',
  });
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const raw = await readBody(req);
  if (!raw) return null;
  try {
    return JSON.parse(raw.toString('utf8')) as unknown;
  } catch {
    return undefined;
  }
}

function badJson(res: ServerResponse, detail: string): void {
  json(res, 400, { ok: false, error: detail, fix: 'send a JSON object body' });
}

// ---- v1 auth ---------------------------------------------------------------

type V1Auth =
  | { ok: true; keyId: string; scopes: string[] }
  | { ok: false; status: number; error: string; retryAfterSec?: number };

async function authenticateV1(req: IncomingMessage, url: URL, requiredScope: string): Promise<V1Auth> {
  const header = req.headers.authorization ?? '';
  const raw = header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
  if (!raw || !isApiKeyFormat(raw)) {
    return {
      ok: false,
      status: 401,
      error: 'a valid monitor api key is required -- send Authorization: Bearer <redacted> (older mchk_ keys still work)',
    };
  }
  let verified: VerifiedApiKey;
  try {
    verified = await verifyApiKey(raw, url.pathname, req.method ?? 'GET');
  } catch (e) {
    if (e instanceof ApiKeyAuthError) {
      return { ok: false, status: e.status, error: e.message, retryAfterSec: e.retryAfterSec };
    }
    return { ok: false, status: 502, error: e instanceof Error ? e.message : String(e) };
  }
  // the engine already expands 'admin' to all five scopes, so a plain
  // includes() is the whole check here.
  if (!verified.scopes.includes(requiredScope)) {
    return { ok: false, status: 403, error: `this key does not have the ${requiredScope} scope` };
  }
  return { ok: true, keyId: verified.keyId, scopes: verified.scopes };
}

/** send a v1 auth failure with the exact status (401/403/429/502) and,
 *  on 429, the Retry-After the engine gave. returns true. */
function denyV1(res: ServerResponse, auth: Extract<V1Auth, { ok: false }>): boolean {
  json(
    res,
    auth.status,
    { ok: false, error: auth.error },
    auth.retryAfterSec !== undefined ? { 'retry-after': String(auth.retryAfterSec) } : undefined,
  );
  return true;
}

function requireMethod(req: IncomingMessage, res: ServerResponse, method: string, route: string): boolean {
  if ((req.method ?? 'GET') === method) return false;
  json(res, 405, { ok: false, error: `${route} is ${method} only`, fix: `send ${method} ${route}` });
  return true;
}

// ---- v1 handlers (engine-backed, scope-checked) ----------------------------

async function v1Accounts(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  if (requireMethod(req, res, 'GET', '/api/v1/accounts')) return true;
  const auth = await authenticateV1(req, url, 'accounts:read');
  if (!auth.ok) return denyV1(res, auth);
  try {
    json(res, 200, await engineFetch<{ accounts: unknown[] }>('/api/accounts'));
  } catch (e) {
    engineError(res, e);
  }
  return true;
}

async function v1MailSearch(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  if (requireMethod(req, res, 'GET', '/api/v1/mail/search')) return true;
  const auth = await authenticateV1(req, url, 'mail:read');
  if (!auth.ok) return denyV1(res, auth);
  const p = url.searchParams;
  const folder = p.get('folder') ?? 'inbox';
  const limit = p.get('limit') ?? '50';
  const offset = p.get('offset') ?? '0';
  const q = p.get('q');
  const provider = p.get('provider');
  const account = p.get('account');
  try {
    json(
      res,
      200,
      await engineFetch<unknown>(
        `/api/mail?folder=${encodeURIComponent(folder)}&limit=${encodeURIComponent(limit)}&offset=${encodeURIComponent(offset)}${q ? `&q=${encodeURIComponent(q)}` : ''}${provider ? `&provider=${encodeURIComponent(provider)}` : ''}${account ? `&account=${encodeURIComponent(account)}` : ''}`,
      ),
    );
  } catch (e) {
    engineError(res, e);
  }
  return true;
}

async function v1MailById(req: IncomingMessage, res: ServerResponse, url: URL, id: string): Promise<boolean> {
  if (requireMethod(req, res, 'GET', '/api/v1/mail/:id')) return true;
  const auth = await authenticateV1(req, url, 'mail:read');
  if (!auth.ok) return denyV1(res, auth);
  const account = url.searchParams.get('account') ?? '';
  if (!account) {
    json(res, 400, { ok: false, error: 'account is required', fix: 'send ?account=<mailbox> -- the message id alone does not say which mailbox holds it' });
    return true;
  }
  try {
    json(res, 200, await engineFetch<unknown>(`/api/message?account=${encodeURIComponent(account)}&id=${encodeURIComponent(id)}`));
  } catch (e) {
    engineError(res, e);
  }
  return true;
}

async function v1MailThread(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  if (requireMethod(req, res, 'GET', '/api/v1/mail/thread')) return true;
  const auth = await authenticateV1(req, url, 'mail:read');
  if (!auth.ok) return denyV1(res, auth);
  const account = url.searchParams.get('account') ?? '';
  const thread = url.searchParams.get('thread') ?? '';
  if (!account || !thread) {
    json(res, 400, { ok: false, error: 'account and thread are required', fix: 'send ?account=<mailbox>&thread=<thread id>' });
    return true;
  }
  try {
    json(res, 200, await engineFetch<unknown>(`/api/thread?account=${encodeURIComponent(account)}&thread=${encodeURIComponent(thread)}`));
  } catch (e) {
    engineError(res, e);
  }
  return true;
}

async function v1MailWrite(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  route: string,
  requiredScope: string,
  enginePath: string,
  retryEdgeOnce: boolean,
  validate: (body: unknown) => string | null,
): Promise<boolean> {
  if (requireMethod(req, res, 'POST', route)) return true;
  const auth = await authenticateV1(req, url, requiredScope);
  if (!auth.ok) return denyV1(res, auth);
  const body = await readJsonBody(req);
  if (body === undefined) return (badJson(res, 'the request body is not JSON'), true);
  const problem = validate(body);
  if (problem) {
    json(res, 400, { ok: false, error: problem });
    return true;
  }
  try {
    json(res, 200, await enginePost<unknown>(enginePath, body, retryEdgeOnce ? { retryEdgeOnce: true } : undefined));
  } catch (e) {
    engineError(res, e);
  }
  return true;
}

function hasAccountIds(body: unknown): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'send a JSON object body';
  const row = body as { account?: unknown; ids?: unknown };
  if (typeof row.account !== 'string' || !row.account) return 'account and a non-empty ids array are required';
  if (!Array.isArray(row.ids) || row.ids.length === 0) return 'account and a non-empty ids array are required';
  return null;
}

// ---- session handlers ------------------------------------------------------

async function sessionListKeys(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  if (requireMethod(req, res, 'GET', '/api/apikeys')) return true;
  try {
    json(res, 200, await engineFetch<{ keys: ApiKeyRow[] }>('/api/apikeys'));
  } catch (e) {
    engineError(res, e);
  }
  return true;
}

async function sessionCreateKey(
  req: IncomingMessage,
  res: ServerResponse,
  opts?: { createdBy?: string },
): Promise<boolean> {
  if (requireMethod(req, res, 'POST', '/api/apikeys')) return true;
  const body = await readJsonBody(req);
  if (body === undefined) return (badJson(res, 'the request body is not JSON'), true);
  if (!body || typeof body !== 'object' || Array.isArray(body)) return (badJson(res, 'send a JSON object body'), true);
  const row = body as { name?: unknown; scopes?: unknown; expiresAt?: unknown; createdBy?: unknown };
  if (typeof row.name !== 'string' || row.name.trim() === '') {
    json(res, 400, { ok: false, error: 'name is required' });
    return true;
  }
  if (!Array.isArray(row.scopes) || row.scopes.length === 0) {
    json(res, 400, { ok: false, error: 'at least one scope is required' });
    return true;
  }
  const createdBy =
    (opts?.createdBy?.trim() ? opts.createdBy.trim() : '') ||
    (typeof row.createdBy === 'string' && row.createdBy.trim() ? row.createdBy.trim() : '') ||
    'shell';
  try {
    const data = await enginePost<{ ok: boolean; keyId: string; key: string; scopes: string[]; expiresAt: string | null }>(
      '/api/apikeys',
      { name: row.name.trim(), scopes: row.scopes, expiresAt: row.expiresAt ?? null, createdBy },
    );
    json(res, 201, data);
  } catch (e) {
    engineError(res, e);
  }
  return true;
}

async function sessionRevokeKey(req: IncomingMessage, res: ServerResponse, keyId: string): Promise<boolean> {
  if (requireMethod(req, res, 'POST', `/api/apikeys/${keyId}/revoke`)) return true;
  try {
    json(res, 200, await enginePost<unknown>(`/api/apikeys/${encodeURIComponent(keyId)}/revoke`, {}));
  } catch (e) {
    engineError(res, e);
  }
  return true;
}

// ---- mount -----------------------------------------------------------------

/**
 * true when this request was an apikeys or v1 route and has been answered.
 * `opts.createdBy` is the session email once gate 4 lands (see header).
 */
export async function mountApikeysRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  opts?: { createdBy?: string },
): Promise<boolean> {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
  const path = url.pathname;

  // session routes (the API Keys tab)
  if (path === '/api/apikeys') {
    if ((req.method ?? 'GET') === 'GET') return sessionListKeys(req, res);
    if (req.method === 'POST') return sessionCreateKey(req, res, opts);
    json(res, 405, { ok: false, error: '/api/apikeys is GET or POST only' });
    return true;
  }
  const revoke = path.match(/^\/api\/apikeys\/([^/]+)\/revoke$/);
  if (revoke) return sessionRevokeKey(req, res, decodeURIComponent(revoke[1] as string));

  // machine API -- fixed subpaths first, so /api/v1/mail/search never
  // falls into the [id] catch below.
  if (path === '/api/v1/accounts') return v1Accounts(req, res, url);
  if (path === '/api/v1/mail/search') return v1MailSearch(req, res, url);
  if (path === '/api/v1/mail/thread') return v1MailThread(req, res, url);
  if (path === '/api/v1/mail/send') {
    return v1MailWrite(req, res, url, '/api/v1/mail/send', 'mail:send', '/api/send', false, (body) => {
      if (!body || typeof body !== 'object' || Array.isArray(body)) return 'send a JSON object body';
      const row = body as { account?: unknown; to?: unknown; body?: unknown };
      if (typeof row.account !== 'string' || typeof row.to !== 'string' || typeof row.body !== 'string') {
        return 'account, to and body are required';
      }
      return null;
    });
  }
  if (path === '/api/v1/mail/modify') {
    return v1MailWrite(req, res, url, '/api/v1/mail/modify', 'mail:write', '/api/modify', true, hasAccountIds);
  }
  if (path === '/api/v1/mail/trash') {
    return v1MailWrite(req, res, url, '/api/v1/mail/trash', 'mail:write', '/api/trash', true, hasAccountIds);
  }
  if (path === '/api/v1/mail/untrash') {
    return v1MailWrite(req, res, url, '/api/v1/mail/untrash', 'mail:write', '/api/untrash', true, hasAccountIds);
  }
  if (path === '/api/v1/mail/unsubscribe') {
    return v1MailWrite(req, res, url, '/api/v1/mail/unsubscribe', 'mail:unsubscribe', '/api/unsubscribe', true, (body) => {
      if (!body || typeof body !== 'object' || Array.isArray(body)) return 'send a JSON object body';
      const row = body as { account?: unknown; id?: unknown };
      if (typeof row.account !== 'string' || typeof row.id !== 'string' || !row.id) {
        return 'account and id (a gmail message id) are required';
      }
      return null;
    });
  }
  const byId = path.match(/^\/api\/v1\/mail\/([^/]+)$/);
  if (byId) return v1MailById(req, res, url, decodeURIComponent(byId[1] as string));

  return false;
}
