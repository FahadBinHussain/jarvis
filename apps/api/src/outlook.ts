/**
 * Outlook device-code flow (browser import, 2026-12-03).
 *
 * Port of Wopr monitor/apps/cloud/src/lib/outlook-device.ts + the two
 * routes (src/app/api/outlook/device-start/route.ts,
 * src/app/api/outlook/device-status/route.ts), adapted from Next.js
 * route handlers to node:http mount functions. the flow is unchanged:
 * the shell asks microsoft for a user code, the user types it at
 * microsoft.com/devicelogin in another tab, and the shell polls for
 * the tokens -- all token handling stays server-side.
 *
 * The in-flight device_code never reaches the browser: it is sealed
 * (AES-256-GCM, OUTLOOK_DEVICE_KEY) into an httpOnly cookie scoped
 * to /api/outlook. The refresh token is never logged, never put in
 * JSON, and only leaves the server inside the engine import call
 * (POST /api/outlook/import via enginePost -- ENGINE_SHARED_SECRET
 * never reaches the browser).
 *
 * AUTH: these handlers assume the caller (server.ts, the integrator's
 * wiring) already passed the auth gate -- mountOutlookRoutes only
 * serves when called.
 *
 * Env (fail LOUDLY when missing -- a half-configured import must say
 * so, never render a button that cannot work):
 * - MS_PUBLIC_CLIENT_ID: the microsoft-owned public client the laptop
 *   helper signs in through (a public client id is an identifier,
 *   not a secret). Wopr's value: 5ad1993c-36a4-4608-93bc-b2f2a84614e6
 *   (in its .env.example). the integrator owns copying it into
 *   apps/api/.env -- do NOT edit .env.example here.
 * - OUTLOOK_DEVICE_KEY: base64 of 32 random bytes
 *   (`openssl rand -base64 32`), seals the session cookie. NOT in
 *   deploy-secrets.env as of 2026-12-05 -- the integrator must take
 *   Wopr's value from the vault before this route can work.
 *
 * KNOWN UPSTREAM FAILURE (D2, port as-is, do NOT fix): microsoft
 * answers AADSTS70002 for this public client (not marked "mobile",
 * and its registration cannot change). the page must fail the SAME
 * way Wopr does, not differently.
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { enginePost } from './engine.js';
import { send } from './proxy.js';

export const MS_DEVICE_CODE_URL = 'https://login.microsoftonline.com/consumers/oauth2/v2.0/devicecode';
export const MS_TOKEN_URL = 'https://login.microsoftonline.com/consumers/oauth2/v2.0/token';
export const MS_GRAPH_ME_URL = 'https://graph.microsoft.com/v1.0/me?$select=mail,userPrincipalName';
export const MS_SCOPES = 'offline_access User.Read Mail.ReadWrite Mail.Send';

/** the in-flight session cookie: httpOnly, path-scoped to /api/outlook. */
export const DEVICE_COOKIE = 'outlook_device';

/** a microsoft call that never answered in time -- the render free
 *  tier taught this file's sibling (lib/engine.ts) that an unbounded
 *  fetch hangs the page, so every call here is bounded the same way. */
const MS_FETCH_TIMEOUT_MS = 10_000;

export class OutlookConfigError extends Error {}

export function deviceClientId(): string {
  const id = (process.env['MS_PUBLIC_CLIENT_ID'] ?? '').trim();
  if (!id) {
    throw new OutlookConfigError(
      'MS_PUBLIC_CLIENT_ID is not set in the shell env -- the outlook browser import has no client to sign in with. set it to the microsoft-owned public client id and redeploy.',
    );
  }
  return id;
}

function deviceKey(): Buffer {
  const raw = (process.env['OUTLOOK_DEVICE_KEY'] ?? '').trim();
  if (!raw) {
    throw new OutlookConfigError(
      'OUTLOOK_DEVICE_KEY is not set in the shell env -- the outlook browser import cannot seal its session cookie. generate one with `openssl rand -base64 32`, set it, and redeploy.',
    );
  }
  const key = Buffer.from(raw, 'base64');
  if (key.length !== 32) {
    throw new OutlookConfigError(
      `OUTLOOK_DEVICE_KEY must be the base64 of exactly 32 bytes (got ${key.length}). generate one with: openssl rand -base64 32`,
    );
  }
  return key;
}

export interface DeviceSession {
  dc: string;
  exp: number;
}

const SEAL_VERSION = 'odc1';

/** seal one device_code for the session cookie: AES-256-GCM, one
 *  random IV per seal, expiry carried inside the payload so a stale
 *  cookie refuses itself. base64url segments throughout, so the
 *  sealed value is cookie-safe as-is. */
export function sealDeviceCode(dc: string, expiresInSec: number): string {
  const key = deviceKey();
  const payload = JSON.stringify({ dc, exp: Date.now() + expiresInSec * 1000 } as DeviceSession);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(payload, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [SEAL_VERSION, iv.toString('base64url'), tag.toString('base64url'), ct.toString('base64url')].join('.');
}

/** open a sealed session cookie. a tampered value, a wrong key, or
 *  an expired code all fail LOUDLY with "start again" -- the user
 *  just starts a fresh flow, nothing is half-stored. */
export function openDeviceCode(sealed: string): DeviceSession {
  const key = deviceKey();
  const parts = sealed.split('.');
  if (parts.length !== 4 || parts[0] !== SEAL_VERSION) {
    throw new Error('the sign-in session is not a valid device-code session -- start again.');
  }
  const ivB64 = parts[1] as string;
  const tagB64 = parts[2] as string;
  const ctB64 = parts[3] as string;
  let payload: string;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64url'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
    payload = Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64url')), decipher.final()]).toString('utf8');
  } catch {
    throw new Error('the sign-in session failed to open (tampered or wrong key) -- start again.');
  }
  const session = JSON.parse(payload) as DeviceSession;
  if (!session.dc || typeof session.exp !== 'number' || session.exp <= Date.now()) {
    throw new Error('the sign-in code expired -- start again.');
  }
  return session;
}

export interface DeviceStart {
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string | null;
  expiresIn: number;
  interval: number;
  /** returned to the caller only so the route can seal it into the
   *  cookie -- it NEVER goes into a JSON response. */
  deviceCode: string;
}

/** microsoft's error shape, surfaced verbatim (minus the long tail):
 *  a 400 here is usually authorization_pending, which the poller
 *  treats as "not yet", not as a failure. */
function msError(status: number, body: unknown): Error {
  const parsed = body as { error?: string; error_description?: string };
  const code = typeof parsed.error === 'string' ? parsed.error : `http ${status}`;
  const detail = typeof parsed.error_description === 'string' ? parsed.error_description.replace(/\s+/g, ' ').slice(0, 200) : '';
  return new Error(`microsoft answered ${status} (${code})${detail ? `: ${detail}` : ''}`);
}

async function postForm(url: string, params: URLSearchParams): Promise<unknown> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: params,
    signal: AbortSignal.timeout(MS_FETCH_TIMEOUT_MS),
  });
  const body: unknown = await res.json().catch(() => ({}));
  if (!res.ok) throw msError(res.status, body);
  return body;
}

/** start one device-code flow: the user_code is for the browser, the
 *  device_code is for the sealed cookie only. */
export async function requestDeviceCode(): Promise<DeviceStart> {
  const body = (await postForm(
    MS_DEVICE_CODE_URL,
    new URLSearchParams({ client_id: deviceClientId(), scope: MS_SCOPES }),
  )) as {
    user_code?: string;
    device_code?: string;
    verification_uri?: string;
    verification_uri_complete?: string;
    expires_in?: number;
    interval?: number;
  };
  if (!body.user_code || !body.device_code || !body.verification_uri || !body.expires_in) {
    throw new Error('microsoft answered the device-code request without a user code -- try again.');
  }
  return {
    userCode: body.user_code,
    verificationUri: body.verification_uri,
    verificationUriComplete: body.verification_uri_complete ?? null,
    expiresIn: body.expires_in,
    interval: body.interval ?? 5,
    deviceCode: body.device_code,
  };
}

export type DevicePoll =
  | { status: 'pending'; retryIn?: number }
  | { status: 'done'; accessToken: string; refreshToken: string }
  | { status: 'expired' }
  | { status: 'denied' };

/** one poll of the token endpoint. authorization_pending and
 *  slow_down are "not yet" (slow_down asks for a longer pause);
 *  expired_token and access_denied end the flow; anything else is a
 *  loud failure. the tokens are returned to the caller only -- they
 *  are never logged or serialized. */
export async function pollDeviceCode(dc: string): Promise<DevicePoll> {
  let body: unknown;
  try {
    body = await postForm(
      MS_TOKEN_URL,
      new URLSearchParams({
        client_id: deviceClientId(),
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        device_code: dc,
      }),
    );
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (message.includes('(authorization_pending)')) return { status: 'pending' };
    if (message.includes('(slow_down)')) return { status: 'pending', retryIn: 10 };
    if (message.includes('(expired_token)')) return { status: 'expired' };
    if (message.includes('(access_denied)')) return { status: 'denied' };
    throw e;
  }
  const parsed = body as { access_token?: string; refresh_token?: string };
  if (!parsed.access_token || !parsed.refresh_token) {
    throw new Error('microsoft answered the device-code poll without tokens -- start again.');
  }
  return { status: 'done', accessToken: parsed.access_token, refreshToken: parsed.refresh_token };
}

/** the signed-in mailbox identity: mail wins, UPN is the fallback
 *  (personal accounts sometimes answer with a null mail) -- the same
 *  rule the engine's GraphClient.fetchProfileEmail uses. */
export async function fetchMsProfileEmail(accessToken: string): Promise<string> {
  const res = await fetch(MS_GRAPH_ME_URL, {
    headers: { authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(MS_FETCH_TIMEOUT_MS),
  });
  const body = (await res.json().catch(() => ({}))) as { mail?: string | null; userPrincipalName?: string };
  if (!res.ok) {
    throw new Error(`graph /me failed (${res.status}) while resolving the signed-in mailbox`);
  }
  const email = (body.mail ?? body.userPrincipalName ?? '').toLowerCase();
  if (!email) throw new Error('graph /me returned neither mail nor userPrincipalName -- cannot name the mailbox');
  return email;
}

// ---- node:http wiring ------------------------------------------------------

function json(res: ServerResponse, status: number, payload: unknown, extraHeaders?: Record<string, string>): void {
  send(res, status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extraHeaders }, JSON.stringify(payload));
}

function parseCookies(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function setDeviceCookie(res: ServerResponse, value: string, maxAge: number): Record<string, string> {
  const secure = process.env['NODE_ENV'] === 'production' ? '; Secure' : '';
  return {
    'set-cookie': `${DEVICE_COOKIE}=${value}; HttpOnly; Path=/api/outlook; SameSite=Lax; Max-Age=${maxAge}${secure}`,
  };
}

function clearDeviceCookie(): Record<string, string> {
  return { 'set-cookie': `${DEVICE_COOKIE}=; HttpOnly; Path=/api/outlook; SameSite=Lax; Max-Age=0` };
}

/**
 * POST /api/outlook/device-start: begin one outlook device-code flow.
 *
 * Returns the user_code + verification uri for the browser. The
 * device_code itself NEVER leaves the server: it is sealed into an
 * httpOnly cookie (path /api/outlook) that only device-status reads.
 * No tokens in the JSON, no tokens in logs.
 */
async function deviceStart(res: ServerResponse): Promise<void> {
  try {
    const started = await requestDeviceCode();
    const sealed = sealDeviceCode(started.deviceCode, started.expiresIn);
    json(
      res,
      200,
      {
        ok: true,
        user_code: started.userCode,
        verification_uri: started.verificationUri,
        verification_uri_complete: started.verificationUriComplete,
        expires_in: started.expiresIn,
        interval: started.interval,
      },
      setDeviceCookie(res, sealed, Math.min(started.expiresIn, 900)),
    );
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const status = e instanceof OutlookConfigError ? 503 : 502;
    json(res, status, { ok: false, error: message });
  }
}

/**
 * GET /api/outlook/device-status: one poll of the in-flight device-code
 * flow. The browser polls this every `interval` seconds until the user
 * finishes signing in at microsoft.com/devicelogin.
 *
 * - pending: keep polling (retryIn says how long to wait when
 *   microsoft asked us to slow down).
 * - expired / denied: the session is dead -- the cookie is cleared
 *   and the user starts again.
 * - done: the mailbox is resolved via Graph server-side, then the
 *   refresh token is imported into the engine server-side (the shell's
 *   engine proxy pattern -- ENGINE_SHARED_SECRET never reaches the
 *   browser). The cookie is cleared either way: on success the flow
 *   is over; on import failure the user starts a fresh flow (the
 *   upsert is idempotent, so a re-import of a landed account is a
 *   no-op, and the message says to check the overview first).
 */
async function deviceStatus(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const sealed = parseCookies(req)[DEVICE_COOKIE];
  if (!sealed) {
    json(res, 400, { ok: false, error: 'no sign-in in progress -- start again from the outlook import page.' });
    return;
  }
  let dc: string;
  try {
    dc = openDeviceCode(sealed).dc;
  } catch (e) {
    json(res, 400, { ok: false, error: e instanceof Error ? e.message : String(e) }, clearDeviceCookie());
    return;
  }
  try {
    const polled = await pollDeviceCode(dc);
    if (polled.status === 'pending') {
      json(res, 200, {
        ok: true,
        status: 'pending',
        ...(polled.retryIn ? { retryIn: polled.retryIn } : {}),
      });
      return;
    }
    if (polled.status === 'expired') {
      json(res, 200, { ok: true, status: 'expired', error: 'the sign-in code expired before you finished -- start again.' }, clearDeviceCookie());
      return;
    }
    if (polled.status === 'denied') {
      json(res, 200, { ok: true, status: 'denied', error: 'the sign-in was refused on the microsoft page -- start again if that was a mistake.' }, clearDeviceCookie());
      return;
    }
    const email = await fetchMsProfileEmail(polled.accessToken);
    try {
      await enginePost<{ ok: boolean; email: string }>('/api/outlook/import', {
        email,
        refreshToken: polled.refreshToken,
        msClientId: deviceClientId(),
      });
    } catch (e) {
      json(
        res,
        502,
        {
          ok: false,
          error: `signed in as ${email}, but the import into the engine failed: ${e instanceof Error ? e.message : String(e)} -- check the overview first: if the mailbox is there, it landed; if not, start again.`,
        },
        clearDeviceCookie(),
      );
      return;
    }
    json(res, 200, { ok: true, status: 'done', email }, clearDeviceCookie());
  } catch (e) {
    json(res, 502, { ok: false, error: e instanceof Error ? e.message : String(e) });
  }
}

/**
 * Serve one Outlook device-code request. returns true when the path
 * was an Outlook route (handled, even on error), false when it is not
 * ours -- the integrator calls this from server.ts AFTER the auth
 * gate, before the generic /api/ 404.
 */
export async function mountOutlookRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
): Promise<boolean> {
  if (path === '/api/outlook/device-start') {
    if ((req.method ?? 'GET') !== 'POST') {
      json(res, 405, { ok: false, error: 'device-start is POST only', fix: 'send POST /api/outlook/device-start (the panel button does this)' });
      return true;
    }
    await deviceStart(res);
    return true;
  }
  if (path === '/api/outlook/device-status') {
    if ((req.method ?? 'GET') !== 'GET') {
      json(res, 405, { ok: false, error: 'device-status is GET only', fix: 'send GET /api/outlook/device-status' });
      return true;
    }
    await deviceStatus(req, res);
    return true;
  }
  return false;
}
