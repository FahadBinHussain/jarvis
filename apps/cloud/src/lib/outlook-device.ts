/**
 * Outlook device-code flow (browser import, 2026-12-03).
 *
 * The engine's own azure app was never provisioned for personal
 * microsoft accounts (AADSTS700016), so no browser consent flow
 * against it can ever work. The device-code flow is the only
 * browser-only OAuth that works with a public client and needs no
 * redirect URI: the shell asks microsoft for a user code, the user
 * types it at microsoft.com/devicelogin in another tab, and the
 * shell polls for the tokens -- all token handling stays server-side.
 *
 * The in-flight device_code never reaches the browser: it is sealed
 * (AES-256-GCM, OUTLOOK_DEVICE_KEY) into an httpOnly cookie scoped
 * to /api/outlook. The refresh token is never logged, never put in
 * JSON, and only leaves the server inside the engine import call.
 *
 * Env (fail LOUDLY when missing -- a half-configured import must say
 * so, never render a button that cannot work):
 * - MS_PUBLIC_CLIENT_ID: the microsoft-owned public client the laptop
 *   helper signs in through (a public client id is an identifier,
 *   not a secret).
 * - OUTLOOK_DEVICE_KEY: base64 of 32 random bytes
 *   (`openssl rand -base64 32`), seals the session cookie.
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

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
