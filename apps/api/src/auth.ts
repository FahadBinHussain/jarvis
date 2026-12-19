import { createHmac, createPublicKey, randomBytes, timingSafeEqual, verify as cryptoVerify } from 'node:crypto';
import { compare as bcryptCompare } from 'bcryptjs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dbPool } from './db.js';
import {
  create2faPendingChallenge,
  createRegistrationOptions,
  deleteUserPasskey,
  get2faOptionsForToken,
  hasPasskeysForEmail,
  listUserPasskeys,
  verify2faAssertion,
  verifyAndSaveRegistration,
} from './auth-passkeys.js';

/**
 * the auth gate for the hosted monitor (phase 2, gate 4).
 *
 * pattern copied from wopr (apps/cloud/src/auth.ts): google sign-in against
 * an explicit allowlist + ONE bcrypt password user, fail-closed. the code is
 * NOT copied -- auth.js cannot run on raw node:http, so the google flow is
 * implemented by hand here with node:crypto + fetch (authorization-code flow,
 * id_token RS256 verified against google's JWKS).
 *
 * DURABLE SESSIONS (2026-12-07, the login-persistence fix): sessions live
 * in Supabase (monitor_sessions, migration 0011) AND in a module-level
 * in-memory map that is only a cache. the phase-2 map-only store is what
 * logged the operator out on every Render deploy / restart / sleep: the
 * browser cookie survived (30-day Max-Age) but the new process had never
 * seen the id, so the next request 401d and the login screen came back.
 * now a fresh process re-loads the session from the db on first sight
 * (verifySessionToken's map miss goes to the db), so a redeploy no longer
 * logs anyone out. the map still serves the hot path: the second
 * authenticate() in one request (server.ts calls it twice) never touches
 * the db, and a session minted in this process keeps working through a
 * short db outage. logout deletes the row, so a logged-out token dies
 * everywhere at once. when DATABASE_URL is unset (local dev, unit
 * tests) the store is memory-only, exactly like phase 2, and the
 * login still works -- the db write is best-effort and loud on
 * failure, never a silent downgrade to a session that dies on
 * restart. one cost of the fix: sessions minted BEFORE this deploy
 * are not in the db, so the operator signs in once more after it
 * lands; after that the cookie survives redeploys.
 *
 * credentials, in order of preference for a request:
 *   1. Authorization: Bearer <MONITOR_API_TOKEN> -- machines, curl, crons.
 *      stateless, constant-time compared, never a session.
 *   2. Authorization: Bearer <session token> -- the web's in-memory token
 *      (setSessionToken), returned by POST /api/login and GET /api/session.
 *   3. the HttpOnly session cookie -- browsers. set by login + the google
 *      callback, SameSite=Lax like wopr after bdfd8449.
 * a session token is `<id>.<hmac>`: the id is 32 random bytes, the hmac is
 * HMAC-SHA256(MONITOR_SESSION_SECRET, id). a forged id fails the hmac before
 * the store is even consulted, so the store never has to guess.
 *
 * fail-closed rules (wopr's, kept):
 *   - an unset MONITOR_SESSION_SECRET means no session can be created or
 *     verified: login answers 503 naming the var, cookie sessions never
 *     validate. the bearer token still works if it is set.
 *   - an unset MONITOR_ADMIN_PASSWORD_HASH denies every password sign-in.
 *   - an unset MONITOR_ALLOWED_EMAILS falls back to the single operator
 *     address below (task decision -- wopr denies everyone on an empty
 *     allowlist; here the default IS the allowlist, and it is logged).
 *   - a google id_token whose email is not on the allowlist, whose
 *     email_verified is not true, whose audience is not this client, whose
 *     signature does not verify, or whose nonce does not match the one
 *     issued with the login, is denied. any google failure denies.
 *
 * public paths (isPublicPath): /api/health (watchdog liveness, no data),
 * /health + /pubsub (engine passthrough: Render health check + Google
 * push; the engine verifies the pubsub token itself),
 * /api/login*, /api/auth/*, /api/logout, /api/session -- plus the shell
 * itself ('/', '/index.html', '/assets/*'). the shell MUST stay public or
 * the login screen can never render: the login screen lives IN the shell,
 * exactly like wopr's /login page is public while every data route is
 * walled. serving the js bundle unauthenticated leaks no data -- every
 * /api/* route behind it is gated, and so is every /embed/* route.
 *
 * the password user is exactly one address, ako@monitor.local (wopr's),
 * verified against MONITOR_ADMIN_PASSWORD_HASH with bcryptjs -- the same
 * lib + hash format as wopr, so the wopr AKO_PASSWORD_HASH value works
 * here unchanged when it is placed in MONITOR_ADMIN_PASSWORD_HASH.
 * there is no signup, no second password user, no password reset.
 *
 * google: GET /api/login/google 302s to accounts.google.com with
 * response_type=code, scope `openid email profile`, a one-time `state`
 * (csrf) and a `nonce` (id_token replay). GET /api/auth/callback verifies
 * the state, exchanges the code at oauth2.googleapis.com/token, then
 * verifies the id_token signature against google's JWKS before checking
 * the allowlist. the redirect uri is AUTH_REDIRECT_URL and MUST match
 * exactly what is registered for this oauth client in google cloud
 * console -- a mismatch fails at google, before any of our code runs.
 */

export const PASSWORD_USER_EMAIL = 'ako@monitor.local';
export const DEFAULT_ALLOWED_EMAIL = 'owner@example.com';
export const SESSION_COOKIE = 'monitor-session';
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days, sliding
const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const GOOGLE_ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com']);
const LOGIN_BODY_MAX_BYTES = 64 * 1024;
const LOGIN_FAIL_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_FAIL_MAX = 10;
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const JWKS_CACHE_TTL_MS = 60 * 60 * 1000;

interface AuthConfig {
  sessionSecret: string;
  apiToken: string;
  passwordHash: string;
  allowedEmails: string[];
  allowedEmailsDefaulted: boolean;
  googleClientId: string;
  googleClientSecret: string;
  redirectUrl: string;
  secureCookies: boolean;
}

export function getAuthConfig(): AuthConfig {
  const allowedRaw = (process.env['MONITOR_ALLOWED_EMAILS'] ?? '').trim();
  const allowedEmails = allowedRaw
    ? allowedRaw
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
    : [DEFAULT_ALLOWED_EMAIL];
  const redirectUrl = (process.env['AUTH_REDIRECT_URL'] ?? '').trim() || 'http://127.0.0.1:8200/api/auth/callback';
  return {
    sessionSecret: process.env['MONITOR_SESSION_SECRET'] ?? '',
    apiToken: process.env['MONITOR_API_TOKEN'] ?? '',
    passwordHash: process.env['MONITOR_ADMIN_PASSWORD_HASH'] ?? '',
    allowedEmails,
    allowedEmailsDefaulted: !allowedRaw,
    googleClientId: (process.env['AUTH_GOOGLE_ID'] ?? '').trim(),
    googleClientSecret: (process.env['AUTH_GOOGLE_SECRET'] ?? '').trim(),
    redirectUrl,
    secureCookies:
      redirectUrl.startsWith('https://') || process.env['NODE_ENV'] === 'production',
  };
}

/** config problems worth shouting about at boot (the integrator logs these).
 *  every one of them is a fail-closed denial, never a silent downgrade. */
export function authWarnings(): string[] {
  const cfg = getAuthConfig();
  const out: string[] = [];
  if (!cfg.sessionSecret) out.push('MONITOR_SESSION_SECRET is not set -- no session can be created or verified (login answers 503).');
  if (!cfg.apiToken) out.push('MONITOR_API_TOKEN is not set -- machine/bearer auth is off; only cookie sessions work.');
  if (!cfg.passwordHash) out.push('MONITOR_ADMIN_PASSWORD_HASH is not set -- password sign-in denies everyone.');
  if (!cfg.googleClientId || !cfg.googleClientSecret) {
    out.push('AUTH_GOOGLE_ID / AUTH_GOOGLE_SECRET are not both set -- google sign-in is off.');
  }
  if (cfg.allowedEmailsDefaulted) {
    out.push(`MONITOR_ALLOWED_EMAILS is unset -- defaulting to the single operator address ${DEFAULT_ALLOWED_EMAIL}.`);
  }
  return out;
}

// ---- sessions (durable: Supabase monitor_sessions + in-memory cache) ----

export interface Session {
  email: string;
  method: 'google' | 'password';
  createdAt: number;
  expiresAt: number;
  /** google profile from the id_token at sign-in time (name + picture).
   *  absent for password sessions and for google sessions minted before
   *  this landed -- the header falls back to initials then. persisted
   *  with the session now, so a restart no longer forgets it either. */
  name?: string | null;
  picture?: string | null;
}

/** a cached session also remembers what the db row currently holds, so
 *  the sliding write stays rare: the db expiry is only re-written when
 *  its remaining life drops under a day (or the row was never written).
 *  dbExpiresAt 0 = never persisted (no DATABASE_URL, or the write
 *  failed) -- such a session dies on restart, and verify tries to
 *  persist it again on sight. */
interface CachedSession extends Session {
  dbExpiresAt: number;
}

const sessions = new Map<string, CachedSession>();

/** test seam: point the session store at a fake pool (auth-persist.test.ts
 *  proves restart survival without a live db). null restores the real
 *  dbPool(). never set in production. */
type SessionDb = { query: (text: string, params: unknown[]) => Promise<{ rows: unknown[] }> };
let sessionDbOverride: SessionDb | null = null;
export function setSessionDbForTests(pool: SessionDb | null): void {
  sessionDbOverride = pool;
}
function sessionDb(): SessionDb {
  return sessionDbOverride ?? dbPool();
}

/** re-write the db row only once its remaining life drops under a day:
 *  an active session then always has >= a day of validity in the db,
 *  and a verify costs a db write at most once a day per session. */
const DB_SLIDE_THRESHOLD_MS = 24 * 60 * 60 * 1000;

/** upsert one session row. returns the expires_at the db now holds, or 0
 *  when there is no db to write to (DATABASE_URL unset: dev/test) or the
 *  write failed -- the failure is loud, never silent. */
async function persistSession(id: string, s: Session): Promise<number> {
  if (!process.env['DATABASE_URL']) return 0;
  try {
    await sessionDb().query(
      `INSERT INTO monitor_sessions (id, email, method, name, picture, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, to_timestamp($6::double precision / 1000), to_timestamp($7::double precision / 1000))
       ON CONFLICT (id) DO UPDATE SET expires_at = EXCLUDED.expires_at`,
      [id, s.email, s.method, s.name ?? null, s.picture ?? null, s.createdAt, s.expiresAt],
    );
    return s.expiresAt;
  } catch (e) {
    console.error(
      `[auth] session ${id.slice(0, 8)}... NOT persisted to monitor_sessions ` +
        `(${(e as Error).message}) -- this session dies on restart.`,
    );
    return 0;
  }
}

/** load one row. null when there is no db, no row, or the read failed
 *  (the failure is loud; the caller fails closed). */
async function loadSessionRow(id: string): Promise<{
  email: string;
  method: Session['method'];
  createdAt: number;
  expiresAt: number;
  name: string | null;
  picture: string | null;
} | null> {
  if (!process.env['DATABASE_URL']) return null;
  try {
    const r = await sessionDb().query(
      `SELECT email, method, name, picture,
              extract(epoch FROM created_at) * 1000 AS created_at_ms,
              extract(epoch FROM expires_at) * 1000 AS expires_at_ms
       FROM monitor_sessions WHERE id = $1`,
      [id],
    );
    if (r.rows.length === 0) return null;
    const row = r.rows[0] as Record<string, unknown>;
    return {
      email: String(row['email']),
      method: row['method'] === 'password' ? 'password' : 'google',
      createdAt: Number(row['created_at_ms']),
      expiresAt: Number(row['expires_at_ms']),
      name: (row['name'] as string | null) ?? null,
      picture: (row['picture'] as string | null) ?? null,
    };
  } catch (e) {
    console.error(`[auth] monitor_sessions read failed (${(e as Error).message}) -- failing closed.`);
    return null;
  }
}

/** best-effort row delete (logout / expiry). silent without a db. */
async function deleteSessionRow(id: string): Promise<void> {
  if (!process.env['DATABASE_URL']) return;
  try {
    await sessionDb().query('DELETE FROM monitor_sessions WHERE id = $1', [id]);
  } catch (e) {
    console.error(`[auth] monitor_sessions delete failed (${(e as Error).message}) -- the row may outlive the logout.`);
  }
}

function hmac(secret: string, id: string): string {
  return createHmac('sha256', secret).update(id, 'utf8').digest('hex');
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

/** mint a session for an authenticated email. returns the bearer token
 *  (`<id>.<hmac>`) the caller hands back, as a header or a cookie. the
 *  row is written before the token is returned, so the session already
 *  survives a restart the moment the browser holds it. */
export async function createSession(
  email: string,
  method: Session['method'],
  profile?: { name?: string | null; picture?: string | null },
): Promise<string> {
  const cfg = getAuthConfig();
  const id = randomBytes(32).toString('hex');
  const now = Date.now();
  const session: CachedSession = {
    email,
    method,
    createdAt: now,
    expiresAt: now + SESSION_TTL_MS,
    name: profile?.name ?? null,
    picture: profile?.picture ?? null,
    dbExpiresAt: 0,
  };
  session.dbExpiresAt = await persistSession(id, session);
  sessions.set(id, session);
  return `${id}.${hmac(cfg.sessionSecret, id)}`;
}

/** verify a `<id>.<hmac>` token. null on any failure: bad shape, bad hmac,
 *  unknown id, expired. a valid token slides its expiry (30 days from now).
 *  the map is only a cache: a miss goes to the db, so a session minted by
 *  a previous process (before a redeploy) still verifies. */
export async function verifySessionToken(token: string): Promise<Session | null> {
  const cfg = getAuthConfig();
  if (!cfg.sessionSecret) return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const id = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!/^[0-9a-f]{64}$/.test(id) || !/^[0-9a-f]{64}$/.test(sig)) return null;
  if (!safeEqual(sig, hmac(cfg.sessionSecret, id))) return null;
  const now = Date.now();
  const cached = sessions.get(id);
  if (cached) {
    if (cached.expiresAt <= now) {
      sessions.delete(id);
      await deleteSessionRow(id);
      return null;
    }
    cached.expiresAt = now + SESSION_TTL_MS;
    if (cached.dbExpiresAt === 0 || cached.dbExpiresAt - now < DB_SLIDE_THRESHOLD_MS) {
      cached.dbExpiresAt = await persistSession(id, cached);
    }
    return cached;
  }
  const row = await loadSessionRow(id);
  if (!row) return null;
  if (row.expiresAt <= now) {
    await deleteSessionRow(id);
    return null;
  }
  const session: CachedSession = {
    email: row.email,
    method: row.method,
    createdAt: row.createdAt,
    expiresAt: now + SESSION_TTL_MS,
    name: row.name,
    picture: row.picture,
    dbExpiresAt: row.expiresAt,
  };
  sessions.set(id, session);
  session.dbExpiresAt = await persistSession(id, session);
  return session;
}

export async function destroySession(token: string): Promise<void> {
  const dot = token.indexOf('.');
  if (dot <= 0) return;
  const id = token.slice(0, dot);
  sessions.delete(id);
  await deleteSessionRow(id);
}

/** test seam: drop every cached session (logout-invalidates test, restart
 *  proof). the db rows are untouched on purpose: clearing the cache is
 *  exactly what a restart does, and the persistence test proves the
 *  session still verifies from the db afterwards. */
export function resetSessionsForTests(): void {
  sessions.clear();
}

// ---- cookies ---------------------------------------------------------------

function cookieName(secure: boolean): string {
  return secure ? `__Secure-${SESSION_COOKIE}` : SESSION_COOKIE;
}

function parseSessionCookie(req: IncomingMessage): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() === cookieName(getAuthConfig().secureCookies)) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
    // the cookie name flips with the scheme (see cookieName): accept the
    // other spelling too, so an http->https move does not orphan a session.
    if (part.slice(0, eq).trim() === SESSION_COOKIE || part.slice(0, eq).trim() === `__Secure-${SESSION_COOKIE}`) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return null;
}

function setSessionCookie(res: ServerResponse, token: string): void {
  const cfg = getAuthConfig();
  const maxAge = Math.floor(SESSION_TTL_MS / 1000);
  const secure = cfg.secureCookies ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `${cookieName(cfg.secureCookies)}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`,
  );
}

function clearSessionCookie(res: ServerResponse): void {
  const cfg = getAuthConfig();
  const secure = cfg.secureCookies ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `${cookieName(cfg.secureCookies)}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`,
  );
}

// ---- the gate --------------------------------------------------------------

export function isPublicPath(pathname: string): boolean {
  if (pathname === '/api/health') return true;
  // engine passthrough (see engine-passthrough.ts): Render's health check
  // GETs /health and Google Pub/Sub POSTs /pubsub to the service's public
  // port, and only the api listens there. the engine itself verifies the
  // pubsub token; /health carries no auth upstream. method-gated in the
  // mount (GET /health, POST /pubsub only); anything else falls through.
  if (pathname === '/health' || pathname === '/pubsub') return true;
  // microsoft graph change notifications: graph cannot send our bearer;
  // the engine verifies clientState itself (see engine-passthrough.ts).
  if (pathname === '/outlook-webhook') return true;
  if (pathname === '/api/login' || pathname.startsWith('/api/login/')) return true;
  if (pathname === '/api/auth' || pathname.startsWith('/api/auth/')) return true;
  if (pathname === '/api/logout') return true;
  if (pathname === '/api/session') return true;
  // the shell itself: the login screen lives in it (see header). data
  // routes are what is walled, not the bundle that renders the wall.
  if (pathname === '/' || pathname === '/index.html' || pathname === '/favicon.svg' || pathname === '/favicon.ico' || pathname.startsWith('/assets/') || pathname.startsWith('/icons/')) return true;
  // the shell's own routes: a logged-out bookmark to /overview must land on
  // the login screen, not a JSON 401 -- the SPA fallback serves index.html
  // for these, and App.tsx shows the login gate. data routes stay walled.
  if (
    pathname === '/mail' ||
    pathname === '/overview' ||
    pathname === '/pulse' ||
    pathname === '/apikeys' ||
    pathname === '/outlook-import' ||
    pathname === '/mails' ||
    pathname.startsWith('/mails/')
  )
    return true;
  return false;
}

export type AuthResult =
  | { kind: 'session'; session: Session; token: string }
  | { kind: 'token'; token: string }
  | { kind: 'none' };

/**
 * the two device vault routes (POST create + GET one-time ciphertext
 * fetch): devices authenticate with a per-device API key (scope
 * vault:request), which the ENGINE verifies itself (hash + scope).
 * the api must never gate these on a shell session or cookie -- a
 * device key is neither MONITOR_API_TOKEN nor a session token, so
 * authenticate() would 401 it -- and must never substitute the
 * shared secret for one (the proxy forwards the device's own
 * Authorization header verbatim; see vault-approvals.ts).
 * method-precise on purpose: POST /api/vault/unlock-requests/:sid/
 * ciphertext is the shell's approve (shared-secret relay, session-
 * gated) and GET /api/vault/unlock-requests is the shell's queue
 * list -- neither is a device route, and neither is exempted here.
 * the login queue (POST /api/vault/login-requests + GET
 * /:sid/ciphertext) is exempted the same way, and its shell routes
 * (list, single-get, approve, deny) stay gated.
 */
export function isDeviceVaultRoute(method: string, pathname: string): boolean {
  if (method === 'POST' && pathname === '/api/vault/unlock-requests') return true;
  if (method === 'GET' && /^\/api\/vault\/unlock-requests\/[^/]+\/ciphertext$/.test(pathname)) return true;
  if (method === 'POST' && pathname === '/api/vault/login-requests') return true;
  if (method === 'GET' && /^\/api\/vault\/login-requests\/[^/]+\/ciphertext$/.test(pathname)) return true;
  if (method === 'POST' && pathname === '/api/vault/leases/request') return true;
  if (method === 'POST' && pathname === '/api/vault/broker/read') return true;
  if (method === 'POST' && pathname === '/api/vault/broker/write') return true;
  if (method === 'GET' && pathname === '/api/announcements') return true;
  if (pathname === '/api/agent-chat/rooms' || pathname === '/api/agent-chat/messages' || pathname === '/api/agent-chat/teammates' || pathname === '/api/agent-chat/inbox' || pathname === '/api/agent-chat/mcp' || pathname === '/api/agent-chat/runs' || pathname.startsWith('/api/agent-chat/attachments/')) return true;
  return false;
}

/** authenticate one request, by bearer token first, then session cookie.
 *  'token' is the stateless MONITOR_API_TOKEN (machine); 'session' is a
 *  durable session (browser or the web's in-memory bearer), verified
 *  against the in-memory cache first and the db on a miss. */
export async function authenticate(req: IncomingMessage): Promise<AuthResult> {
  const cfg = getAuthConfig();
  const authHeader = req.headers.authorization ?? '';
  const bearer = /^Bearer\s+(.+)$/.exec(authHeader.trim())?.[1]?.trim();
  if (bearer) {
    if (cfg.apiToken && safeEqual(bearer, cfg.apiToken)) return { kind: 'token', token: bearer };
    const session = await verifySessionToken(bearer);
    if (session) return { kind: 'session', session, token: bearer };
  }
  const cookie = parseSessionCookie(req);
  if (cookie) {
    const session = await verifySessionToken(cookie);
    if (session) return { kind: 'session', session, token: cookie };
  }
  return { kind: 'none' };
}

function json401(res: ServerResponse): void {
  const body = JSON.stringify({
    ok: false,
    error: 'unauthorized -- sign in first',
    fix: 'sign in at / (google or password), or send Authorization: Bearer <MONITOR_API_TOKEN>.',
  });
  res.writeHead(401, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(Buffer.byteLength(body)) });
  res.end(body);
}

/**
 * the gate. the integrator calls this at the top of server.ts's handler,
 * before any route dispatch. true = authenticated (or the path is public),
 * proceed. false = 401 already sent, stop here.
 */
export async function requireAuth(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
  if (isPublicPath(url.pathname)) return true;
  // /api/v1/* is NOT session-gated: its own verifyApiKey (engine hash check
  // + scope enforcement in mountApikeysRoutes) is the auth. the gate must
  // not 401 a valid machine key before the mount ever sees it.
  if (url.pathname === '/api/v1' || url.pathname.startsWith('/api/v1/')) return true;
  // the two device vault routes are NOT session-gated either: the device's
  // own API key is the auth, and the engine verifies it (see
  // isDeviceVaultRoute -- method-precise, so the shell's approve/list
  // routes on the same shapes stay gated).
  if (isDeviceVaultRoute(req.method ?? 'GET', url.pathname)) return true;
  const auth = await authenticate(req);
  if (auth.kind === 'none') {
    json401(res);
    return false;
  }
  // sliding session: a cookie-authenticated request re-issues its cookie so
  // the browser's Max-Age tracks the store's sliding expiry.
  if (auth.kind === 'session' && req.headers.cookie?.includes(SESSION_COOKIE)) {
    setSessionCookie(res, auth.token);
  }
  return true;
}

// ---- auth routes -----------------------------------------------------------

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(Buffer.byteLength(body)) });
  res.end(body);
}

function sendRedirect(res: ServerResponse, location: string): void {
  res.writeHead(302, { location });
  res.end();
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    total += buf.length;
    if (total > LOGIN_BODY_MAX_BYTES) throw new Error('request body too large');
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) return {};
  return JSON.parse(text) as unknown;
}

// password sign-in throttle: 10 failures in 5 minutes per ip+email, then 429.
const loginFailures = new Map<string, { count: number; firstAt: number }>();

function throttleKey(req: IncomingMessage, email: string): string {
  return `${req.socket.remoteAddress ?? 'unknown'}|${email}`;
}

function throttleBlocked(req: IncomingMessage, email: string): boolean {
  const rec = loginFailures.get(throttleKey(req, email));
  if (!rec) return false;
  if (Date.now() - rec.firstAt > LOGIN_FAIL_WINDOW_MS) {
    loginFailures.delete(throttleKey(req, email));
    return false;
  }
  return rec.count >= LOGIN_FAIL_MAX;
}

function recordLoginFailure(req: IncomingMessage, email: string): void {
  const key = throttleKey(req, email);
  const now = Date.now();
  const rec = loginFailures.get(key);
  if (!rec || now - rec.firstAt > LOGIN_FAIL_WINDOW_MS) {
    loginFailures.set(key, { count: 1, firstAt: now });
  } else {
    rec.count += 1;
  }
}

async function handlePasswordLogin(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const cfg = getAuthConfig();
  if (!cfg.sessionSecret) {
    sendJson(res, 503, {
      ok: false,
      error: 'MONITOR_SESSION_SECRET is not set, so no session can be issued',
      fix: 'set MONITOR_SESSION_SECRET in apps/api/.env (a long random string, from the vault item monitor / MONITOR_SESSION_SECRET), then restart the api.',
    });
    return;
  }
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch {
    sendJson(res, 400, { ok: false, error: 'the login body is not json', fix: 'POST {"email": "ako@monitor.local", "password": "..."}' });
    return;
  }
  const parsed = body as { email?: unknown; password?: unknown };
  const email = typeof parsed.email === 'string' ? parsed.email.trim().toLowerCase() : '';
  const password = typeof parsed.password === 'string' ? parsed.password : '';
  if (throttleBlocked(req, email)) {
    sendJson(res, 429, {
      ok: false,
      error: 'too many failed sign-ins -- try again in 5 minutes',
      fix: 'the throttle clears 5 minutes after the first failed attempt in the window.',
    });
    return;
  }
  // one message for every failure shape (wrong email, wrong password, unset
  // hash): a distinct answer would let a prober enumerate which half is right.
  // the unset-hash case is the exception -- it is a deploy misconfig, and the
  // operator needs to hear that instead of guessing at the password.
  if (!cfg.passwordHash) {
    console.error('[auth] MONITOR_ADMIN_PASSWORD_HASH is empty or unset -- denying password sign-in.');
    sendJson(res, 503, {
      ok: false,
      error: 'MONITOR_ADMIN_PASSWORD_HASH is not set, so password sign-in is off',
      fix: 'set MONITOR_ADMIN_PASSWORD_HASH in apps/api/.env to the bcrypt hash of the admin password (vault item monitor / MONITOR_ADMIN_PASSWORD), then restart the api.',
    });
    return;
  }
  let ok = false;
  if (email === PASSWORD_USER_EMAIL && password) {
    try {
      ok = await bcryptCompare(password, cfg.passwordHash);
    } catch {
      ok = false;
    }
  }
  if (!ok) {
    recordLoginFailure(req, email);
    sendJson(res, 401, { ok: false, error: 'wrong email or password', fix: 'the only password user is ako@monitor.local.' });
    return;
  }
  loginFailures.delete(throttleKey(req, email));
  if (await hasPasskeysForEmail(email)) {
    const pending2fa = await create2faPendingChallenge({ email, method: 'password', req });
    sendJson(res, 200, { ok: true, requiresPasskey: true, email, ...pending2fa });
    return;
  }
  const token = await createSession(email, 'password');
  setSessionCookie(res, token);
  sendJson(res, 200, { ok: true, email, method: 'password', token });
}

// ---- google oauth (authorization-code flow, hand-rolled) -------------------

interface PendingOAuth {
  nonce: string;
  createdAt: number;
}
const pendingOAuth = new Map<string, PendingOAuth>();

function prunePendingOAuth(): void {
  const now = Date.now();
  for (const [state, rec] of pendingOAuth) {
    if (now - rec.createdAt > OAUTH_STATE_TTL_MS) pendingOAuth.delete(state);
  }
}

function startGoogleLogin(res: ServerResponse): void {
  const cfg = getAuthConfig();
  if (!cfg.googleClientId || !cfg.googleClientSecret) {
    sendJson(res, 503, {
      ok: false,
      error: 'AUTH_GOOGLE_ID / AUTH_GOOGLE_SECRET are not both set, so google sign-in is off',
      fix: 'set both in apps/api/.env from the google cloud console oauth client (the same client wopr uses), then restart the api.',
    });
    return;
  }
  prunePendingOAuth();
  const state = randomBytes(32).toString('hex');
  const nonce = randomBytes(32).toString('hex');
  pendingOAuth.set(state, { nonce, createdAt: Date.now() });
  const params = new URLSearchParams({
    client_id: cfg.googleClientId,
    redirect_uri: cfg.redirectUrl,
    response_type: 'code',
    scope: 'openid email profile',
    state,
    nonce,
    access_type: 'online',
    prompt: 'select_account',
  });
  sendRedirect(res, `${GOOGLE_AUTH_URL}?${params.toString()}`);
}

export class GoogleTokenError extends Error {}

interface Jwk {
  kid: string;
  kty: string;
  [key: string]: unknown;
}

let jwksCache: { keys: Jwk[]; fetchedAt: number } | null = null;

async function fetchJwks(): Promise<Jwk[]> {
  if (jwksCache && Date.now() - jwksCache.fetchedAt < JWKS_CACHE_TTL_MS) return jwksCache.keys;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const resp = await fetch(GOOGLE_JWKS_URL, { signal: controller.signal, headers: { accept: 'application/json' } });
    if (!resp.ok) throw new GoogleTokenError(`google JWKS fetch failed: HTTP ${resp.status}`);
    const data = (await resp.json()) as { keys?: Jwk[] };
    if (!Array.isArray(data.keys) || data.keys.length === 0) {
      throw new GoogleTokenError('google JWKS answer had no keys');
    }
    jwksCache = { keys: data.keys, fetchedAt: Date.now() };
    return data.keys;
  } catch (err) {
    if (err instanceof GoogleTokenError) throw err;
    throw new GoogleTokenError(`google JWKS fetch failed: ${(err as Error).message}`);
  } finally {
    clearTimeout(timer);
  }
}

function base64urlDecode(input: string): Buffer {
  return Buffer.from(input.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

function decodeJwtPart(part: string): Record<string, unknown> {
  return JSON.parse(base64urlDecode(part).toString('utf8')) as Record<string, unknown>;
}

/**
 * verify a google id_token end to end: RS256 signature against google's
 * JWKS, issuer + audience + expiry, email_verified, nonce, allowlist.
 * `fetchKeys` is injectable so tests can verify against a local keypair
 * instead of the network. throws GoogleTokenError with the reason on any
 * failure -- every failure denies, no partial trust.
 */
export async function verifyGoogleIdToken(
  idToken: string,
  opts: { clientId: string; allowlist: string[]; expectedNonce?: string; fetchKeys?: () => Promise<Jwk[]> },
): Promise<{ email: string; name?: string | null; picture?: string | null }> {
  const parts = idToken.split('.');
  if (parts.length !== 3) throw new GoogleTokenError('id_token is not a JWT (expected 3 parts)');
  const [headerB64, payloadB64, signatureB64] = parts as [string, string, string];
  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  try {
    header = decodeJwtPart(headerB64);
    payload = decodeJwtPart(payloadB64);
  } catch {
    throw new GoogleTokenError('id_token header/payload is not valid JSON');
  }
  if (header['alg'] !== 'RS256') throw new GoogleTokenError(`id_token alg is ${String(header['alg'] ?? 'missing')}, expected RS256`);
  const kid = header['kid'];
  if (typeof kid !== 'string' || !kid) throw new GoogleTokenError('id_token header has no kid');
  const keys = opts.fetchKeys ? await opts.fetchKeys() : await fetchJwks();
  const jwk = keys.find((k) => k.kid === kid);
  if (!jwk) {
    // one refetch: google rotates keys, and a stale cache must not lock the
    // operator out. a second miss is a real denial, not a cache problem.
    if (!opts.fetchKeys) jwksCache = null;
    const fresh = opts.fetchKeys ? await opts.fetchKeys() : await fetchJwks();
    const retry = fresh.find((k) => k.kid === kid);
    if (!retry) throw new GoogleTokenError(`no JWKS key for kid ${kid}`);
    return verifyWithKey(headerB64, payloadB64, signatureB64, payload, retry, opts);
  }
  return verifyWithKey(headerB64, payloadB64, signatureB64, payload, jwk, opts);
}

function verifyWithKey(
  headerB64: string,
  payloadB64: string,
  signatureB64: string,
  payload: Record<string, unknown>,
  jwk: Jwk,
  opts: { clientId: string; allowlist: string[]; expectedNonce?: string },
): { email: string; name?: string | null; picture?: string | null } {
  let key: ReturnType<typeof createPublicKey>;
  try {
    key = createPublicKey({ key: jwk as never, format: 'jwk' });
  } catch {
    throw new GoogleTokenError('JWKS key for this kid is not a usable RSA key');
  }
  const signed = Buffer.from(`${headerB64}.${payloadB64}`, 'utf8');
  const signature = base64urlDecode(signatureB64);
  if (!cryptoVerify('sha256', signed, key, signature)) {
    throw new GoogleTokenError('id_token signature does not verify against google JWKS');
  }
  const iss = payload['iss'];
  if (typeof iss !== 'string' || !GOOGLE_ISSUERS.has(iss)) {
    throw new GoogleTokenError(`id_token iss is ${String(iss ?? 'missing')}, not google`);
  }
  if (payload['aud'] !== opts.clientId) throw new GoogleTokenError('id_token aud is not this oauth client');
  const nowSec = Math.floor(Date.now() / 1000);
  const exp = payload['exp'];
  if (typeof exp !== 'number' || exp <= nowSec) throw new GoogleTokenError('id_token is expired');
  const iat = payload['iat'];
  if (typeof iat === 'number' && iat > nowSec + 60) throw new GoogleTokenError('id_token was issued in the future');
  if (opts.expectedNonce !== undefined && payload['nonce'] !== opts.expectedNonce) {
    throw new GoogleTokenError('id_token nonce does not match the login that issued it');
  }
  const email = typeof payload['email'] === 'string' ? payload['email'].toLowerCase() : '';
  if (!email) throw new GoogleTokenError('id_token carries no email');
  if (payload['email_verified'] !== true) throw new GoogleTokenError('id_token email is not verified by google');
  if (opts.allowlist.length === 0 || !opts.allowlist.includes(email)) {
    throw new GoogleTokenError(`email ${email} is not on MONITOR_ALLOWED_EMAILS`);
  }
  // the profile claims ride the same verified token as the email, so they
  // are as trustworthy as the email itself -- no extra fetch needed.
  const name = typeof payload['name'] === 'string' && payload['name'].trim() ? payload['name'] : null;
  const picture = typeof payload['picture'] === 'string' && payload['picture'].trim() ? payload['picture'] : null;
  return { email, name, picture };
}

async function handleGoogleCallback(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const cfg = getAuthConfig();
  const error = url.searchParams.get('error');
  if (error) {
    console.error(`[auth] google refused the sign-in: ${error} (${url.searchParams.get('error_description') ?? 'no detail'})`);
    sendRedirect(res, '/?auth_error=google_refused');
    return;
  }
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  prunePendingOAuth();
  const pending = state ? pendingOAuth.get(state) : undefined;
  if (!code || !state || !pending) {
    console.error('[auth] google callback without a matching state -- possible csrf, denying.');
    sendRedirect(res, '/?auth_error=bad_state');
    return;
  }
  pendingOAuth.delete(state);
  if (!cfg.sessionSecret) {
    console.error('[auth] MONITOR_SESSION_SECRET is not set -- cannot issue a session after google sign-in.');
    sendRedirect(res, '/?auth_error=no_session_secret');
    return;
  }
  if (!cfg.googleClientId || !cfg.googleClientSecret) {
    sendRedirect(res, '/?auth_error=google_not_configured');
    return;
  }
  // exchange the code for tokens. the secret rides in the POST body to
  // google only -- it is never logged, never put in a url, never returned.
  let tokenResp: Response;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      tokenResp = await fetch(GOOGLE_TOKEN_URL, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code,
          client_id: cfg.googleClientId,
          client_secret: cfg.googleClientSecret,
          redirect_uri: cfg.redirectUrl,
          grant_type: 'authorization_code',
        }).toString(),
      });
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    console.error(`[auth] google token exchange failed: ${(err as Error).message}`);
    sendRedirect(res, '/?auth_error=token_exchange_failed');
    return;
  }
  if (!tokenResp.ok) {
    console.error(`[auth] google token exchange answered HTTP ${tokenResp.status}`);
    sendRedirect(res, '/?auth_error=token_exchange_failed');
    return;
  }
  const tokens = (await tokenResp.json().catch(() => null)) as { id_token?: unknown } | null;
  const idToken = tokens?.id_token;
  if (typeof idToken !== 'string' || !idToken) {
    console.error('[auth] google token exchange answered without an id_token');
    sendRedirect(res, '/?auth_error=no_id_token');
    return;
  }
  let verified: { email: string; name?: string | null; picture?: string | null };
  try {
    verified = await verifyGoogleIdToken(idToken, {
      clientId: cfg.googleClientId,
      allowlist: cfg.allowedEmails,
      expectedNonce: pending.nonce,
    });
  } catch (err) {
    console.error(`[auth] google id_token rejected: ${(err as Error).message}`);
    sendRedirect(res, '/?auth_error=id_token_rejected');
    return;
  }
  if (await hasPasskeysForEmail(verified.email)) {
    const pending2fa = await create2faPendingChallenge({
      email: verified.email,
      method: 'google',
      name: verified.name ?? null,
      picture: verified.picture ?? null,
      req,
    });
    sendRedirect(res, `/?passkey_2fa=${encodeURIComponent(pending2fa.challengeToken)}`);
    return;
  }
  const token = await createSession(verified.email, 'google', { name: verified.name ?? null, picture: verified.picture ?? null });
  setSessionCookie(res, token);
  sendRedirect(res, '/');
}

async function handleLogout(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const auth = await authenticate(req);
  if (auth.kind === 'session') await destroySession(auth.token);
  clearSessionCookie(res);
  if (req.method === 'GET') {
    sendRedirect(res, '/');
    return;
  }
  sendJson(res, 200, { ok: true, loggedOut: true });
}

async function handleSession(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const auth = await authenticate(req);
  if (auth.kind === 'none') {
    sendJson(res, 401, { authenticated: false, error: 'unauthorized -- sign in first' });
    return;
  }
  if (auth.kind === 'token') {
    sendJson(res, 200, { authenticated: true, method: 'token', email: null });
    return;
  }
  // the cookie already proved who this is, so returning the session's
  // bearer token here lets the web re-arm setSessionToken after a reload
  // without a second password prompt. the token is only ever handed to a
  // caller that already holds the session cookie or the token itself.
  // name/picture come from the google id_token at sign-in (null for
  // password sessions and for sessions minted before this landed).
  sendJson(res, 200, {
    authenticated: true,
    email: auth.session.email,
    method: auth.session.method,
    token: auth.token,
    name: auth.session.name ?? null,
    picture: auth.session.picture ?? null,
  });
}

/**
 * auth routes. the integrator calls this at the top of server.ts's handler
 * (before requireAuth -- these paths are public by design). true = this
 * request was an auth route and the answer is already sent. false = not an
 * auth route, carry on to the gate + the normal routes.
 */
export async function mountAuthRoutes(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
  const path = url.pathname;
  const method = req.method ?? 'GET';
  if (path === '/api/login' && method === 'POST') {
    await handlePasswordLogin(req, res);
    return true;
  }
  if (path === '/api/login/google' && method === 'GET') {
    startGoogleLogin(res);
    return true;
  }
  if (path === '/api/auth/callback' && method === 'GET') {
    await handleGoogleCallback(req, res, url);
    return true;
  }
  if (path === '/api/logout' && (method === 'POST' || method === 'GET')) {
    await handleLogout(req, res);
    return true;
  }
  if (path === '/api/session' && method === 'GET') {
    await handleSession(req, res);
    return true;
  }
  if (path === '/api/auth/passkey/2fa/options' && method === 'GET') {
    const tok = url.searchParams.get('token') ?? '';
    const opts = get2faOptionsForToken(tok, req);
    if (!opts) {
      sendJson(res, 404, { ok: false, error: '2-step verification challenge expired or unknown.' });
      return true;
    }
    const keys = await listUserPasskeys(opts.email);
    sendJson(res, 200, {
      ok: true,
      ...opts,
      allowCredentials: keys.map((k) => ({ id: k.credentialId, type: 'public-key' })),
    });
    return true;
  }
  if (path === '/api/auth/passkey/2fa/verify' && method === 'POST') {
    try {
      const b = (await readJsonBody(req)) as Record<string, unknown>;
      const verified = await verify2faAssertion({
        challengeToken: String(b['challengeToken'] ?? ''),
        credentialId: String(b['credentialId'] ?? ''),
        clientDataJSON: String(b['clientDataJSON'] ?? ''),
        authenticatorData: String(b['authenticatorData'] ?? ''),
        signature: String(b['signature'] ?? ''),
        req,
      });
      const token = await createSession(verified.email, verified.method, {
        name: verified.name,
        picture: verified.picture,
      });
      setSessionCookie(res, token);
      sendJson(res, 200, { ok: true, email: verified.email, method: verified.method, token });
    } catch (err) {
      sendJson(res, 401, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }
  if (path.startsWith('/api/auth/passkey/')) {
    const auth = await authenticate(req);
    if (auth.kind !== 'session') {
      sendJson(res, 401, { ok: false, error: 'browser session authentication required' });
      return true;
    }
    const email = auth.session.email;
    if (path === '/api/auth/passkey/list' && method === 'GET') {
      sendJson(res, 200, { ok: true, passkeys: await listUserPasskeys(email) });
      return true;
    }
    if (path === '/api/auth/passkey/register/options' && method === 'POST') {
      sendJson(res, 200, { ok: true, ...createRegistrationOptions(email, req) });
      return true;
    }
    if (path === '/api/auth/passkey/register/verify' && method === 'POST') {
      try {
        const b = (await readJsonBody(req)) as Record<string, unknown>;
        const passkey = await verifyAndSaveRegistration({
          email,
          label: typeof b['label'] === 'string' ? b['label'] : undefined,
          credentialId: String(b['credentialId'] ?? ''),
          clientDataJSON: String(b['clientDataJSON'] ?? ''),
          authenticatorData: String(b['authenticatorData'] ?? ''),
          publicKeySpki: String(b['publicKeySpki'] ?? ''),
          alg: Number(b['alg'] ?? -7),
          req,
        });
        sendJson(res, 200, { ok: true, passkey });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }
    if (method === 'DELETE') {
      const credId = decodeURIComponent(path.slice('/api/auth/passkey/'.length));
      const deleted = await deleteUserPasskey(email, credId);
      sendJson(res, 200, { ok: true, deleted });
      return true;
    }
  }
  return false;
}
