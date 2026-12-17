/**
 * Server-side API key verification for the shell's /api/v1/* routes.
 *
 * The shell never sees a key's hash on disk and never stores a key:
 * it hashes the presented key, asks the engine to verify the hash
 * (POST /api/apikeys/verify, behind the shared secret), and enforces
 * the endpoint's required scope on the answer. A wrong, revoked or
 * expired key is a 401; a key without the scope is a 403 naming the
 * scope it lacks; a rate-limited key is a 429 with Retry-After. The
 * engine's own 401 (bad ENGINE_SHARED_SECRET) is a different error
 * and stays a config error -- the two 401s are told apart by the
 * response body, never guessed.
 */

import { createHash } from 'node:crypto';
import { NextResponse, type NextRequest } from 'next/server';
import { engineBase, engineSecret, EngineConfigError, EngineUnreachableError } from './engine';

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
 *  a malformed value is rejected without touching the engine.
 *  both prefixes are accepted: `monitor_` (the neutral Monitor
 *  prefix, issued since 2026-11-28) and the legacy `mchk_` -- the
 *  live key mk_eZaqb4ZpTE6L is an mchk_ key and must keep working. */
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
      cache: 'no-store',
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

/**
 * Authenticate a /api/v1/* request: a well-formed Bearer key, verified
 * against the engine, holding the endpoint's required scope. Returns
 * the key on success, or the exact error response to send on failure.
 * The engine already expands 'admin' to all five scopes, so a plain
 * includes() is the whole check here.
 */
export async function authenticateV1(
  req: NextRequest,
  requiredScope: string,
): Promise<{ ok: true; keyId: string; scopes: string[] } | { ok: false; response: NextResponse }> {
  const header = req.headers.get('authorization') ?? '';
  const raw = header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
  if (!raw || !isApiKeyFormat(raw)) {
    return {
      ok: false,
      response: NextResponse.json(
        { ok: false, error: 'a valid monitor api key is required -- send Authorization: Bearer monitor_live_... (older mchk_ keys still work)' },
        { status: 401 },
      ),
    };
  }
  let verified: VerifiedApiKey;
  try {
    verified = await verifyApiKey(raw, req.nextUrl.pathname, req.method);
  } catch (e) {
    if (e instanceof ApiKeyAuthError) {
      const headers = e.retryAfterSec ? { 'retry-after': String(e.retryAfterSec) } : undefined;
      return { ok: false, response: NextResponse.json({ ok: false, error: e.message }, { status: e.status, headers }) };
    }
    return {
      ok: false,
      response: NextResponse.json(
        { ok: false, error: e instanceof Error ? e.message : String(e) },
        { status: 502 },
      ),
    };
  }
  if (!verified.scopes.includes(requiredScope)) {
    return {
      ok: false,
      response: NextResponse.json(
        { ok: false, error: `this key does not have the ${requiredScope} scope` },
        { status: 403 },
      ),
    };
  }
  return { ok: true, keyId: verified.keyId, scopes: verified.scopes };
}
