/**
 * Agent API keys (migration 0006): generation, hashing, scopes and
 * verification. The raw `monitor_live_...` secret is generated here and
 * returned once by POST /api/apikeys; afterwards only its SHA-256
 * hash lives in the api_keys table, so a database read never yields
 * a usable key. Verification hashes the presented key and looks the
 * hash up -- there is no secret comparison in app code, and a wrong
 * key is indistinguishable from a revoked or expired one (all 401),
 * so probing learns nothing about which keys exist.
 *
 * Rate limiting is an in-memory sliding window per key (60 req/min),
 * kept here because the engine is a single Render instance -- the
 * window is consistent by construction. A restart clears it (fail
 * open, documented in the design doc); a future Upstash limiter can
 * replace checkRateLimit without touching callers.
 */

import { createHash, randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { Db } from './db/client.js';
import { apiKeyAudit, apiKeys } from './db/schema.js';

/** the scopes a key can carry. 'admin' is not a capability of its
 *  own -- it expands to the five mail/accounts scopes at verify
 *  time (expandScopes). 'vault:request' is deliberately NOT one of
 *  them: a device key that may ask for a vault unlock must be
 *  granted it explicitly -- admin keys must not silently gain
 *  vault-request rights. */
export const API_KEY_SCOPES = [
  'mail:read',
  'mail:write',
  'mail:unsubscribe',
  'mail:send',
  'accounts:read',
  'vault:request',
  'admin',
] as const;

export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

/** the five real capabilities 'admin' stands for. */
export const API_KEY_ALL_SCOPES: ApiKeyScope[] = [
  'mail:read',
  'mail:write',
  'mail:unsubscribe',
  'mail:send',
  'accounts:read',
];

export const API_KEY_RATE_LIMIT_PER_MIN = 60;

/** expand a stored scope list to the capabilities it grants.
 *  unknown strings are dropped, never honored -- a hand-edited row
 *  cannot smuggle a scope past this. */
export function expandScopes(scopes: string[]): ApiKeyScope[] {
  const out = new Set<ApiKeyScope>();
  for (const s of scopes) {
    if (s === 'admin') {
      for (const a of API_KEY_ALL_SCOPES) out.add(a);
    } else if ((API_KEY_SCOPES as readonly string[]).includes(s)) {
      out.add(s as ApiKeyScope);
    }
  }
  return [...out];
}

/** validate a scope list supplied at creation: non-empty, every
 *  entry a known scope. */
export function validateScopes(scopes: unknown): { ok: true; scopes: ApiKeyScope[] } | { ok: false; error: string } {
  if (!Array.isArray(scopes) || scopes.length === 0) {
    return { ok: false, error: 'scopes must be a non-empty array' };
  }
  for (const s of scopes) {
    if (typeof s !== 'string' || !(API_KEY_SCOPES as readonly string[]).includes(s)) {
      return { ok: false, error: `unknown scope "${String(s)}" - allowed: ${API_KEY_SCOPES.join(', ')}` };
    }
  }
  return { ok: true, scopes: scopes as ApiKeyScope[] };
}

export function hasScope(granted: string[], required: string): boolean {
  return expandScopes(granted).includes(required as ApiKeyScope);
}

/** SHA-256 hex of the full raw key -- the only form ever stored. */
export function hashApiKey(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

/** `monitor_live_` + base64url(32 bytes) = 43 chars of entropy (256
 *  bits). `monitor_test_` is the reserved test-env prefix. the legacy
 *  `mchk_` prefix is still accepted everywhere (verify is by hash, so
 *  old keys keep working) -- only new keys are issued under monitor_. */
export function generateApiKey(prefix: 'live' | 'test' = 'live'): { raw: string; keyId: string; keyHash: string } {
  const raw = `monitor_${prefix}_${randomBytes(32).toString('base64url')}`;
  const keyId = `mk_${randomBytes(9).toString('base64url')}`;
  return { raw, keyId, keyHash: hashApiKey(raw) };
}

/** shape check for a presented key, before any hashing or lookup:
 *  a malformed value is rejected without touching the database.
 *  both prefixes are accepted -- see generateApiKey. */
export function isApiKeyFormat(raw: string): boolean {
  return /^(mchk|monitor)_(live|test)_[A-Za-z0-9_-]{43}$/.test(raw);
}

/** per-key sliding window: keyId -> epoch ms of the hits inside the
 *  current 60 s window. entries with no recent hit are dropped, so
 *  the map holds only keys used in the last minute. */
const rateHits = new Map<string, number[]>();

export function checkRateLimit(
  keyId: string,
  now = Date.now(),
): { ok: true } | { ok: false; retryAfterSec: number } {
  const windowStart = now - 60_000;
  const list = (rateHits.get(keyId) ?? []).filter((t) => t > windowStart);
  if (list.length >= API_KEY_RATE_LIMIT_PER_MIN) {
    const oldest = list[0];
    const retryAfterSec =
      oldest === undefined ? 60 : Math.max(1, Math.ceil((oldest - windowStart) / 1000));
    rateHits.set(keyId, list);
    return { ok: false, retryAfterSec };
  }
  list.push(now);
  rateHits.set(keyId, list);
  return { ok: true };
}

export interface VerifiedKey {
  keyId: string;
  scopes: ApiKeyScope[];
}

/**
 * Verify a key by its hash (the shell hashes the presented key, so
 * the raw secret never reaches the engine). Every outcome is
 * audited against the key row when the key exists; an unknown hash
 * is a bare 401 with nothing to attribute it to. A successful
 * verify also refreshes last_used_at, in the same transaction as
 * the audit row.
 */
export async function verifyApiKeyHash(
  db: Db,
  keyHash: string,
  path: string,
  method: string,
): Promise<
  | { ok: true; key: VerifiedKey }
  | { ok: false; status: 401 | 429; error: string; retryAfterSec?: number }
> {
  const row = await db.query.apiKeys.findFirst({ where: eq(apiKeys.keyHash, keyHash) });
  if (!row) return { ok: false, status: 401, error: 'invalid api key' };
  if (row.revokedAt) {
    await db.insert(apiKeyAudit).values({ keyId: row.keyId, method, path, status: 401 });
    return { ok: false, status: 401, error: 'api key revoked' };
  }
  if (row.expiresAt && row.expiresAt.getTime() <= Date.now()) {
    await db.insert(apiKeyAudit).values({ keyId: row.keyId, method, path, status: 401 });
    return { ok: false, status: 401, error: 'api key expired' };
  }
  const rl = checkRateLimit(row.keyId);
  if (!rl.ok) {
    await db.insert(apiKeyAudit).values({ keyId: row.keyId, method, path, status: 429 });
    return { ok: false, status: 429, error: 'rate limited: 60 requests per minute per key', retryAfterSec: rl.retryAfterSec };
  }
  await db.transaction(async (tx) => {
    await tx.insert(apiKeyAudit).values({ keyId: row.keyId, method, path, status: 200 });
    await tx.update(apiKeys).set({ lastUsedAt: new Date() }).where(eq(apiKeys.keyId, row.keyId));
  });
  return { ok: true, key: { keyId: row.keyId, scopes: expandScopes(row.scopes) } };
}

/** create a key row and return the raw secret ONCE -- the caller
 *  shows it to the creator and then forgets it; it is never stored
 *  or logged anywhere. */
export async function createApiKey(
  db: Db,
  input: { name: string; scopes: unknown; expiresAt: Date | null; createdBy: string },
): Promise<{ raw: string; keyId: string; scopes: ApiKeyScope[]; expiresAt: Date | null }> {
  const v = validateScopes(input.scopes);
  if (!v.ok) throw new Error(v.error);
  if (!input.name || input.name.trim() === '') throw new Error('name is required');
  if (!input.createdBy || input.createdBy.trim() === '') throw new Error('createdBy is required');
  const { raw, keyId, keyHash } = generateApiKey('live');
  await db.insert(apiKeys).values({
    keyId,
    keyHash,
    name: input.name.trim(),
    scopes: v.scopes,
    createdBy: input.createdBy.trim(),
    expiresAt: input.expiresAt,
  });
  return { raw, keyId, scopes: v.scopes, expiresAt: input.expiresAt };
}
