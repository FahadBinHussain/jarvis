/**
 * Vault unlock approvals -- the relay model (Part A of the design
 * doc in goals/vault-uri-upkeep-for-new-items/hidden_files/
 * monitor-unlock-approval-design.md). Part B (cloud-held session,
 * vault_cloud_session) is DROPPED and is never built here.
 *
 * The engine NEVER holds vault secrets. It is a relay + approval
 * queue only: a device posts a request carrying its ephemeral
 * RSA-2048 PUBLIC key + a 4-digit match code; the operator
 * approves by encrypting the master password in-browser with that
 * public key; the engine stores the resulting opaque RSA-OAEP
 * ciphertext blob, which it cannot decrypt (it never holds any
 * private key), and the device fetches it exactly once. No master
 * password, no session key, no data.json on Render, ever; `bw`
 * stays on the VM/laptop.
 *
 * The request row lifecycle IS the audit record (status + the *_at
 * timestamps + approved_by). There is no second audit table.
 *
 * State machine:
 *   pending -> approved -> completed   (approve stores the
 *                                        ciphertext; the one-time
 *                                        fetch completes it)
 *   pending -> denied                 (operator refuses)
 *   pending -> expired                (past expires_at; flipped
 *                                        lazily on every vault
 *                                        read/write, plus a 60 s
 *                                        sweep in server.ts main()
 *                                        so stale rows flip even
 *                                        when nobody is polling)
 * A device has at most one pending unexpired request (single-flight,
 * like mainframe's approval.lock): a second create while one is
 * pending answers 409.
 *
 * Auth is split by caller, and the split is load-bearing:
 * - device routes take ONE shared `monitor_live_...` API key with
 *   scope `vault:request` (verify by hash + scope; the raw key is
 *   never logged). Every device uses the same key -- there is no
 *   per-device key, no device allowlist, no device registry, no
 *   hardcoded device list or count: any device may ask, and device
 *   identity is self-declared (deviceId/host/agent/model in the
 *   request body) and display-only. The raw ENGINE_SHARED_SECRET
 *   must never be given to a device.
 * - shell routes sit behind the engine's shared-secret gate
 *   (requireAuth, the `authed` app in server.ts) -- the shell
 *   proxies them for the signed-in operator.
 *
 * This module owns the store interface (drizzle + in-memory
 * implementations), the state machine, and the device-key
 * middleware. server.ts owns the route wiring.
 */

import { and, desc, eq, gt, lte, sql } from 'drizzle-orm';
import type { MiddlewareHandler } from 'hono';
import {
  hasScope,
  hashApiKey,
  isApiKeyFormat,
  verifyApiKeyHash,
  type VerifiedKey,
} from './apikeys.js';
import type { Db } from './db/client.js';
import { vaultUnlockRequests } from './db/schema.js';

/** the device scope: granted explicitly to the one shared device
 *  key, never via 'admin' (see API_KEY_SCOPES in apikeys.ts). */
export const VAULT_REQUEST_SCOPE = 'vault:request';

export type VaultUnlockStatus = 'pending' | 'approved' | 'denied' | 'expired' | 'completed';

export const VAULT_UNLOCK_STATUSES: VaultUnlockStatus[] = ['pending', 'approved', 'denied', 'expired', 'completed'];

/** the row as stored, ciphertext included -- internal only. what
 *  leaves the engine is VaultUnlockRequestJson (no ciphertext). */
export interface VaultUnlockRow {
  sid: string;
  deviceId: string;
  deviceKeyId: string;
  code: string;
  publicKey: string;
  host: string;
  agent: string;
  model: string;
  ctx: string;
  ttlMinutes: number;
  status: VaultUnlockStatus;
  ciphertext: string | null;
  requestedAt: Date;
  expiresAt: Date;
  approvedAt: Date | null;
  approvedBy: string | null;
  completedAt: Date | null;
  deniedAt: Date | null;
}

/** the row as the shell (and the device, on create) sees it: the
 *  same fields minus ciphertext, timestamps as ISO strings. */
export interface VaultUnlockRequestJson {
  sid: string;
  deviceId: string;
  deviceKeyId: string;
  code: string;
  publicKey: string;
  host: string;
  agent: string;
  model: string;
  ctx: string;
  ttlMinutes: number;
  status: VaultUnlockStatus;
  requestedAt: string;
  expiresAt: string;
  approvedAt: string | null;
  approvedBy: string | null;
  completedAt: string | null;
  deniedAt: string | null;
}

export function publicVaultUnlockRequest(row: VaultUnlockRow): VaultUnlockRequestJson {
  return {
    sid: row.sid,
    deviceId: row.deviceId,
    deviceKeyId: row.deviceKeyId,
    code: row.code,
    publicKey: row.publicKey,
    host: row.host,
    agent: row.agent,
    model: row.model,
    ctx: row.ctx,
    ttlMinutes: row.ttlMinutes,
    status: row.status,
    requestedAt: row.requestedAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    approvedAt: row.approvedAt?.toISOString() ?? null,
    approvedBy: row.approvedBy,
    completedAt: row.completedAt?.toISOString() ?? null,
    deniedAt: row.deniedAt?.toISOString() ?? null,
  };
}

/** the store the state machine runs against. every mutating
 *  transition is one conditional UPDATE (status + expiry in the
 *  WHERE clause), so two racing calls cannot both win: the loser
 *  updates zero rows and answers from the row it then reads. */
export interface VaultUnlockStore {
  create(row: VaultUnlockRow): Promise<VaultUnlockRow>;
  findPendingByDevice(deviceId: string, now: Date): Promise<VaultUnlockRow | null>;
  get(sid: string): Promise<VaultUnlockRow | null>;
  listRecent(limit: number): Promise<VaultUnlockRow[]>;
  /** pending + unexpired -> approved with the ciphertext. null
   *  when the row is not in that state (caller re-reads for the
   *  exact status). */
  approve(sid: string, ciphertext: string, approvedBy: string, now: Date): Promise<VaultUnlockRow | null>;
  /** pending + unexpired -> denied, recording who denied it (the
   *  shell user's email, like approve does). null when not in that
   *  state. approvedBy is null when the caller sent none -- the
   *  shell relay always sends one. */
  deny(sid: string, approvedBy: string | null, now: Date): Promise<VaultUnlockRow | null>;
  /** approved -> completed, returning the ciphertext for the one
   *  fetch. null when the row is not approved (already fetched,
   *  denied, expired, or still pending). */
  fetchOnce(sid: string, now: Date): Promise<{ ciphertext: string } | null>;
  /** pending rows past expires_at -> expired. returns how many
   *  flipped. called lazily before every vault read/write and by
   *  the periodic sweep. */
  expirePending(now: Date): Promise<number>;
  countByStatus(): Promise<Record<VaultUnlockStatus, number>>;
}

type VaultRowSelect = typeof vaultUnlockRequests.$inferSelect;

function toRow(r: VaultRowSelect): VaultUnlockRow {
  return {
    sid: r.sid,
    deviceId: r.deviceId,
    deviceKeyId: r.deviceKeyId,
    code: r.code,
    publicKey: r.publicKey,
    host: r.host,
    agent: r.agent,
    model: r.model,
    ctx: r.ctx,
    ttlMinutes: r.ttlMinutes,
    status: r.status as VaultUnlockStatus,
    ciphertext: r.ciphertext,
    requestedAt: r.requestedAt,
    expiresAt: r.expiresAt,
    approvedAt: r.approvedAt,
    approvedBy: r.approvedBy,
    completedAt: r.completedAt,
    deniedAt: r.deniedAt,
  };
}

export class DrizzleVaultUnlockStore implements VaultUnlockStore {
  constructor(private readonly db: Db) {}

  async create(row: VaultUnlockRow): Promise<VaultUnlockRow> {
    const [inserted] = await this.db
      .insert(vaultUnlockRequests)
      .values({
        sid: row.sid,
        deviceId: row.deviceId,
        deviceKeyId: row.deviceKeyId,
        code: row.code,
        publicKey: row.publicKey,
        host: row.host,
        agent: row.agent,
        model: row.model,
        ctx: row.ctx,
        ttlMinutes: row.ttlMinutes,
        status: row.status,
        ciphertext: row.ciphertext,
        requestedAt: row.requestedAt,
        expiresAt: row.expiresAt,
        approvedAt: row.approvedAt,
        approvedBy: row.approvedBy,
        completedAt: row.completedAt,
        deniedAt: row.deniedAt,
      })
      .returning();
    if (!inserted) throw new Error(`vault unlock request ${row.sid} insert returned no row`);
    return toRow(inserted);
  }

  async findPendingByDevice(deviceId: string, now: Date): Promise<VaultUnlockRow | null> {
    const rows = await this.db
      .select()
      .from(vaultUnlockRequests)
      .where(
        and(
          eq(vaultUnlockRequests.deviceId, deviceId),
          eq(vaultUnlockRequests.status, 'pending'),
          gt(vaultUnlockRequests.expiresAt, now),
        ),
      )
      .orderBy(desc(vaultUnlockRequests.requestedAt))
      .limit(1);
    const row = rows[0];
    return row ? toRow(row) : null;
  }

  async get(sid: string): Promise<VaultUnlockRow | null> {
    const row = await this.db.query.vaultUnlockRequests.findFirst({
      where: eq(vaultUnlockRequests.sid, sid),
    });
    return row ? toRow(row) : null;
  }

  async listRecent(limit: number): Promise<VaultUnlockRow[]> {
    const rows = await this.db.query.vaultUnlockRequests.findMany({
      orderBy: (t, { desc }) => [desc(t.requestedAt)],
      limit,
    });
    return rows.map(toRow);
  }

  async approve(sid: string, ciphertext: string, approvedBy: string, now: Date): Promise<VaultUnlockRow | null> {
    const rows = await this.db
      .update(vaultUnlockRequests)
      .set({ ciphertext, status: 'approved', approvedAt: now, approvedBy })
      .where(
        and(
          eq(vaultUnlockRequests.sid, sid),
          eq(vaultUnlockRequests.status, 'pending'),
          gt(vaultUnlockRequests.expiresAt, now),
        ),
      )
      .returning();
    const row = rows[0];
    return row ? toRow(row) : null;
  }

  async deny(sid: string, approvedBy: string | null, now: Date): Promise<VaultUnlockRow | null> {
    const rows = await this.db
      .update(vaultUnlockRequests)
      .set({ status: 'denied', deniedAt: now, approvedBy })
      .where(
        and(
          eq(vaultUnlockRequests.sid, sid),
          eq(vaultUnlockRequests.status, 'pending'),
          gt(vaultUnlockRequests.expiresAt, now),
        ),
      )
      .returning();
    const row = rows[0];
    return row ? toRow(row) : null;
  }

  async fetchOnce(sid: string, now: Date): Promise<{ ciphertext: string } | null> {
    const rows = await this.db
      .update(vaultUnlockRequests)
      .set({ status: 'completed', completedAt: now })
      .where(and(eq(vaultUnlockRequests.sid, sid), eq(vaultUnlockRequests.status, 'approved')))
      .returning();
    const row = rows[0];
    // an approved row always carries a ciphertext (approve sets it
    // in the same UPDATE); a null here would mean a hand-edited row,
    // which must not answer as a fetch.
    if (!row || row.ciphertext === null) return null;
    return { ciphertext: row.ciphertext };
  }

  async expirePending(now: Date): Promise<number> {
    const rows = await this.db
      .update(vaultUnlockRequests)
      .set({ status: 'expired' })
      .where(and(eq(vaultUnlockRequests.status, 'pending'), lte(vaultUnlockRequests.expiresAt, now)))
      .returning({ sid: vaultUnlockRequests.sid });
    return rows.length;
  }

  async countByStatus(): Promise<Record<VaultUnlockStatus, number>> {
    const counts: Record<VaultUnlockStatus, number> = {
      pending: 0,
      approved: 0,
      denied: 0,
      expired: 0,
      completed: 0,
    };
    const rows = await this.db
      .select({ status: vaultUnlockRequests.status, n: sql<number>`count(*)::int` })
      .from(vaultUnlockRequests)
      .groupBy(vaultUnlockRequests.status);
    for (const r of rows) {
      if ((VAULT_UNLOCK_STATUSES as readonly string[]).includes(r.status)) {
        counts[r.status as VaultUnlockStatus] = r.n;
      }
    }
    return counts;
  }
}

/** in-memory store with the same conditional-update semantics as
 *  the drizzle one, for tests: no test may write to the production
 *  mirror, so the HTTP tests run the real routes against this. */
export class MemoryVaultUnlockStore implements VaultUnlockStore {
  private readonly rows = new Map<string, VaultUnlockRow>();

  async create(row: VaultUnlockRow): Promise<VaultUnlockRow> {
    const copy = { ...row };
    this.rows.set(copy.sid, copy);
    return { ...copy };
  }

  async findPendingByDevice(deviceId: string, now: Date): Promise<VaultUnlockRow | null> {
    let best: VaultUnlockRow | null = null;
    for (const r of this.rows.values()) {
      if (r.deviceId === deviceId && r.status === 'pending' && r.expiresAt.getTime() > now.getTime()) {
        if (!best || r.requestedAt.getTime() > best.requestedAt.getTime()) best = r;
      }
    }
    return best ? { ...best } : null;
  }

  async get(sid: string): Promise<VaultUnlockRow | null> {
    const row = this.rows.get(sid);
    return row ? { ...row } : null;
  }

  async listRecent(limit: number): Promise<VaultUnlockRow[]> {
    return [...this.rows.values()]
      .sort((a, b) => b.requestedAt.getTime() - a.requestedAt.getTime())
      .slice(0, limit)
      .map((r) => ({ ...r }));
  }

  async approve(sid: string, ciphertext: string, approvedBy: string, now: Date): Promise<VaultUnlockRow | null> {
    const row = this.rows.get(sid);
    if (!row || row.status !== 'pending' || row.expiresAt.getTime() <= now.getTime()) return null;
    row.ciphertext = ciphertext;
    row.status = 'approved';
    row.approvedAt = now;
    row.approvedBy = approvedBy;
    return { ...row };
  }

  async deny(sid: string, approvedBy: string | null, now: Date): Promise<VaultUnlockRow | null> {
    const row = this.rows.get(sid);
    if (!row || row.status !== 'pending' || row.expiresAt.getTime() <= now.getTime()) return null;
    row.status = 'denied';
    row.deniedAt = now;
    row.approvedBy = approvedBy;
    return { ...row };
  }

  async fetchOnce(sid: string, now: Date): Promise<{ ciphertext: string } | null> {
    const row = this.rows.get(sid);
    if (!row || row.status !== 'approved' || row.ciphertext === null) return null;
    row.status = 'completed';
    row.completedAt = now;
    return { ciphertext: row.ciphertext };
  }

  async expirePending(now: Date): Promise<number> {
    let n = 0;
    for (const row of this.rows.values()) {
      if (row.status === 'pending' && row.expiresAt.getTime() <= now.getTime()) {
        row.status = 'expired';
        n++;
      }
    }
    return n;
  }

  async countByStatus(): Promise<Record<VaultUnlockStatus, number>> {
    const counts: Record<VaultUnlockStatus, number> = {
      pending: 0,
      approved: 0,
      denied: 0,
      expired: 0,
      completed: 0,
    };
    for (const row of this.rows.values()) counts[row.status]++;
    return counts;
  }
}

// ---------------------------------------------------------------------------
// validation
// ---------------------------------------------------------------------------

export interface CreateVaultUnlockInput {
  sid: string;
  code: string;
  publicKey: string;
  host: string;
  agent: string;
  model: string;
  ctx: string;
  ttlMinutes: number;
  deviceId: string;
}

const MAX_SID_LEN = 128;
const MAX_DEVICE_ID_LEN = 128;
const MAX_PUBLIC_KEY_LEN = 8192;
const MAX_META_LEN = 512;
const MAX_CTX_LEN = 1024;
const MAX_CIPHERTEXT_LEN = 16384;
const MAX_APPROVED_BY_LEN = 256;
const DEFAULT_TTL_MINUTES = 5;
const MAX_TTL_MINUTES = 720;
export const VAULT_UNLOCK_LIST_LIMIT = 20;

type Fail = { ok: false; error: string; fix: string };

function optString(body: Record<string, unknown>, key: string, max: number): { ok: true; value: string } | Fail {
  const v = body[key];
  if (v === undefined || v === null) return { ok: true, value: '' };
  if (typeof v !== 'string') return { ok: false, error: `${key} must be a string`, fix: `send ${key} as a string, or leave it out.` };
  if (v.length > max) return { ok: false, error: `${key} is too long (max ${max} chars)`, fix: `shorten ${key} to ${max} characters or fewer.` };
  return { ok: true, value: v };
}

export function validateCreateVaultUnlockRequest(
  body: unknown,
): { ok: true; input: CreateVaultUnlockInput } | Fail {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'request body must be a JSON object', fix: 'POST a JSON object with sid, code, publicKey, deviceId and the optional host/agent/model/ctx/ttlMinutes fields.' };
  }
  const b = body as Record<string, unknown>;
  const sid = b['sid'];
  if (typeof sid !== 'string' || sid.trim() === '') {
    return { ok: false, error: 'sid is required', fix: 'send a sid (single-use id for this request, e.g. mf-vault-<random>).' };
  }
  if (sid.length > MAX_SID_LEN) {
    return { ok: false, error: `sid is too long (max ${MAX_SID_LEN} chars)`, fix: `shorten sid to ${MAX_SID_LEN} characters or fewer.` };
  }
  const code = b['code'];
  if (typeof code !== 'string' || !/^[0-9]{4}$/.test(code)) {
    return { ok: false, error: 'code must be a 4-digit match code', fix: 'send code as exactly 4 digits, e.g. "4821" -- it is what the operator compares against the phone card.' };
  }
  const publicKey = b['publicKey'];
  if (typeof publicKey !== 'string' || publicKey.trim() === '') {
    return { ok: false, error: 'publicKey is required', fix: 'send publicKey as the device\'s ephemeral RSA-2048 public key (base64url SPKI) -- the approval is encrypted to it.' };
  }
  if (publicKey.length > MAX_PUBLIC_KEY_LEN) {
    return { ok: false, error: `publicKey is too long (max ${MAX_PUBLIC_KEY_LEN} chars)`, fix: 'send a single RSA-2048 public key, not a bundle.' };
  }
  const deviceId = b['deviceId'];
  if (typeof deviceId !== 'string' || deviceId.trim() === '') {
    return { ok: false, error: 'deviceId is required', fix: 'send deviceId (the requesting machine\'s hostname).' };
  }
  if (deviceId.length > MAX_DEVICE_ID_LEN) {
    return { ok: false, error: `deviceId is too long (max ${MAX_DEVICE_ID_LEN} chars)`, fix: `shorten deviceId to ${MAX_DEVICE_ID_LEN} characters or fewer.` };
  }
  for (const [key, max] of [['host', MAX_META_LEN], ['agent', MAX_META_LEN], ['model', MAX_META_LEN], ['ctx', MAX_CTX_LEN]] as const) {
    const v = optString(b, key, max);
    if (!v.ok) return v;
  }
  let ttlMinutes = DEFAULT_TTL_MINUTES;
  const ttl = b['ttlMinutes'];
  if (ttl !== undefined && ttl !== null) {
    if (typeof ttl !== 'number' || !Number.isInteger(ttl) || ttl < 1 || ttl > MAX_TTL_MINUTES) {
      return { ok: false, error: `ttlMinutes must be an integer between 1 and ${MAX_TTL_MINUTES}`, fix: `send ttlMinutes as whole minutes (default ${DEFAULT_TTL_MINUTES} when omitted).` };
    }
    ttlMinutes = ttl;
  }
  return {
    ok: true,
    input: {
      sid,
      code,
      publicKey,
      host: b['host'] as string | undefined ?? '',
      agent: b['agent'] as string | undefined ?? '',
      model: b['model'] as string | undefined ?? '',
      ctx: b['ctx'] as string | undefined ?? '',
      ttlMinutes,
      deviceId,
    },
  };
}

export function validateCiphertextBody(
  body: unknown,
): { ok: true; ciphertext: string; approvedBy: string } | Fail {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'request body must be a JSON object', fix: 'POST a JSON object with ciphertext and approvedBy.' };
  }
  const b = body as Record<string, unknown>;
  const ciphertext = b['ciphertext'];
  if (typeof ciphertext !== 'string' || ciphertext.trim() === '') {
    return { ok: false, error: 'ciphertext is required', fix: 'send ciphertext as the master password RSA-OAEP-encrypted to the request\'s public key -- the engine stores the blob, it never sees the password.' };
  }
  if (ciphertext.length > MAX_CIPHERTEXT_LEN) {
    return { ok: false, error: `ciphertext is too long (max ${MAX_CIPHERTEXT_LEN} chars)`, fix: 'send a single RSA-OAEP ciphertext for this request, not a bundle.' };
  }
  const approvedBy = b['approvedBy'];
  if (typeof approvedBy !== 'string' || approvedBy.trim() === '') {
    return { ok: false, error: 'approvedBy is required', fix: 'send approvedBy as the signed-in shell user\'s email, so the audit row names who approved.' };
  }
  if (approvedBy.length > MAX_APPROVED_BY_LEN) {
    return { ok: false, error: `approvedBy is too long (max ${MAX_APPROVED_BY_LEN} chars)`, fix: 'send approvedBy as one email address.' };
  }
  return { ok: true, ciphertext, approvedBy };
}

/**
 * Deny body: `{ approvedBy }`, the shell user's email, so the audit
 * row names who denied -- the same field approve requires. A missing
 * body (or a body without approvedBy) still denies: older callers
 * sent no body at all, and a denial with no name is still a denial
 * -- the row just records approvedBy null. A present-but-wrong
 * approvedBy (non-string, empty, too long) is a loud 400 instead.
 */
export function validateDenyBody(
  body: unknown,
): { ok: true; approvedBy: string | null } | Fail {
  if (body === null || body === undefined) return { ok: true, approvedBy: null };
  if (typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'request body must be a JSON object', fix: 'POST a JSON object with approvedBy, or no body at all.' };
  }
  const b = body as Record<string, unknown>;
  const approvedBy = b['approvedBy'];
  if (approvedBy === undefined || approvedBy === null) return { ok: true, approvedBy: null };
  if (typeof approvedBy !== 'string' || approvedBy.trim() === '') {
    return { ok: false, error: 'approvedBy is required', fix: 'send approvedBy as the signed-in shell user\'s email, so the audit row names who denied.' };
  }
  if (approvedBy.length > MAX_APPROVED_BY_LEN) {
    return { ok: false, error: `approvedBy is too long (max ${MAX_APPROVED_BY_LEN} chars)`, fix: 'send approvedBy as one email address.' };
  }
  return { ok: true, approvedBy };
}

// ---------------------------------------------------------------------------
// state machine -- every op lazily expires stale pending rows first,
// so a caller can never act on (or count) a request whose window
// already closed.
// ---------------------------------------------------------------------------

/** create only ever answers 201 or 409; get/approve/deny only 200,
 *  404 or 409 -- the split types keep the call sites narrowable,
 *  so a `status === 201` check really excludes the error member. */
export type VaultCreateResult<T> =
  | { status: 201; value: T }
  | { status: 409; error: string; fix: string };
export type VaultReadResult<T> =
  | { status: 200; value: T }
  | { status: 404 | 409; error: string; fix: string };

function unknownRequest(sid: string): { status: 404; error: string; fix: string } {
  return {
    status: 404,
    error: `unknown unlock request "${sid}"`,
    fix: 'the sid is wrong or the request never reached the engine -- the device should post a new request.',
  };
}

function notPending(sid: string, status: VaultUnlockStatus, action: string): { status: 409; error: string; fix: string } {
  return {
    status: 409,
    error: `request ${sid} is ${status}, not pending -- only a pending request can be ${action}`,
    fix:
      status === 'approved'
        ? 'this request is already approved -- the device fetches the ciphertext once, then it completes.'
        : status === 'completed'
          ? 'this request already completed -- the ciphertext was fetched once and is gone; the device should post a new request.'
          : status === 'expired'
            ? 'this request expired unapproved -- the device should post a new request.'
            : 'this request was denied -- the device should post a new request if the unlock is still wanted.',
  };
}

export async function createVaultUnlockRequest(
  store: VaultUnlockStore,
  input: CreateVaultUnlockInput,
  deviceKeyId: string,
  now = new Date(),
): Promise<VaultCreateResult<VaultUnlockRequestJson>> {
  await store.expirePending(now);
  const existingSid = await store.get(input.sid);
  if (existingSid) {
    return {
      status: 409,
      error: `a request with sid ${input.sid} already exists (status ${existingSid.status})`,
      fix: 'sids are single-use -- the device should generate a new sid for each unlock request.',
    };
  }
  const pending = await store.findPendingByDevice(input.deviceId, now);
  if (pending) {
    return {
      status: 409,
      error: `device ${input.deviceId} already has a pending unlock request ${pending.sid}`,
      fix: `wait for ${pending.sid} to be approved, denied or expire (at ${pending.expiresAt.toISOString()}) before requesting again -- one pending request per device.`,
    };
  }
  const row = await store.create({
    sid: input.sid,
    deviceId: input.deviceId,
    deviceKeyId,
    code: input.code,
    publicKey: input.publicKey,
    host: input.host,
    agent: input.agent,
    model: input.model,
    ctx: input.ctx,
    ttlMinutes: input.ttlMinutes,
    status: 'pending',
    ciphertext: null,
    requestedAt: now,
    expiresAt: new Date(now.getTime() + input.ttlMinutes * 60_000),
    approvedAt: null,
    approvedBy: null,
    completedAt: null,
    deniedAt: null,
  });
  return { status: 201, value: publicVaultUnlockRequest(row) };
}

export async function listVaultUnlockRequests(
  store: VaultUnlockStore,
  now = new Date(),
): Promise<VaultUnlockRequestJson[]> {
  await store.expirePending(now);
  const rows = await store.listRecent(VAULT_UNLOCK_LIST_LIMIT);
  return rows.map(publicVaultUnlockRequest);
}

export async function getVaultUnlockRequest(
  store: VaultUnlockStore,
  sid: string,
  now = new Date(),
): Promise<VaultReadResult<VaultUnlockRequestJson>> {
  await store.expirePending(now);
  const row = await store.get(sid);
  if (!row) return unknownRequest(sid);
  return { status: 200, value: publicVaultUnlockRequest(row) };
}

export async function approveVaultUnlockRequest(
  store: VaultUnlockStore,
  sid: string,
  ciphertext: string,
  approvedBy: string,
  now = new Date(),
): Promise<VaultReadResult<VaultUnlockRequestJson>> {
  await store.expirePending(now);
  const row = await store.get(sid);
  if (!row) return unknownRequest(sid);
  if (row.status !== 'pending') return notPending(sid, row.status, 'approved');
  const approved = await store.approve(sid, ciphertext, approvedBy, now);
  if (!approved) {
    // lost a race (or the window closed between the read and the
    // write): re-read so the answer names the real state.
    const current = await store.get(sid);
    return current ? notPending(sid, current.status, 'approved') : unknownRequest(sid);
  }
  return { status: 200, value: publicVaultUnlockRequest(approved) };
}

export async function denyVaultUnlockRequest(
  store: VaultUnlockStore,
  sid: string,
  approvedBy: string | null = null,
  now = new Date(),
): Promise<VaultReadResult<VaultUnlockRequestJson>> {
  await store.expirePending(now);
  const row = await store.get(sid);
  if (!row) return unknownRequest(sid);
  if (row.status !== 'pending') return notPending(sid, row.status, 'denied');
  const denied = await store.deny(sid, approvedBy, now);
  if (!denied) {
    const current = await store.get(sid);
    return current ? notPending(sid, current.status, 'denied') : unknownRequest(sid);
  }
  return { status: 200, value: publicVaultUnlockRequest(denied) };
}

/** the one-time fetch. pending -> 409 (nothing to fetch yet);
 *  approved -> the ciphertext, and the row completes in the same
 *  UPDATE, so a second fetch finds status completed -> 410.
 *  denied / expired -> 410 (the window is gone for good). */
export async function fetchVaultCiphertextOnce(
  store: VaultUnlockStore,
  sid: string,
  now = new Date(),
): Promise<
  | { status: 200; ciphertext: string }
  | { status: 404 | 409 | 410; error: string; fix: string }
> {
  await store.expirePending(now);
  const row = await store.get(sid);
  if (!row) return unknownRequest(sid);
  if (row.status === 'pending') {
    return {
      status: 409,
      error: `request ${sid} is still pending -- no ciphertext yet`,
      fix: 'wait for the operator to approve it in the monitor, then fetch again.',
    };
  }
  if (row.status === 'denied' || row.status === 'expired') {
    return {
      status: 410,
      error: `request ${sid} is ${row.status} -- no ciphertext will ever arrive for it`,
      fix: 'post a new unlock request if the unlock is still wanted.',
    };
  }
  if (row.status === 'completed') {
    return {
      status: 410,
      error: `ciphertext for ${sid} was already fetched once -- it is single-use`,
      fix: 'the ciphertext is gone by design; post a new unlock request if the device still needs one.',
    };
  }
  const fetched = await store.fetchOnce(sid, now);
  if (!fetched) {
    // lost a race to another fetch: re-read so the answer is 410,
    // not a phantom 200.
    const current = await store.get(sid);
    if (current?.status === 'completed') {
      return {
        status: 410,
        error: `ciphertext for ${sid} was already fetched once -- it is single-use`,
        fix: 'the ciphertext is gone by design; post a new unlock request if the device still needs one.',
      };
    }
    return current ? notPending(sid, current.status, 'fetched') : unknownRequest(sid);
  }
  return { status: 200, ciphertext: fetched.ciphertext };
}

export async function vaultUnlockStatusCounts(
  store: VaultUnlockStore,
  now = new Date(),
): Promise<Record<VaultUnlockStatus, number>> {
  await store.expirePending(now);
  return store.countByStatus();
}

// ---------------------------------------------------------------------------
// device auth -- ONE shared API key with scope vault:request.
// ---------------------------------------------------------------------------

/** verifies a presented device key: shape, then hash lookup (which
 *  also audits + rate-limits, see verifyApiKeyHash). scope is NOT
 *  checked here -- requireDeviceVaultKey enforces vault:request
 *  itself, so the check cannot be skipped by swapping verifiers.
 *  the raw key is never logged anywhere in this path -- only its
 *  hash reaches the database. */
export type DeviceKeyVerifier = (
  rawKey: string,
  path: string,
  method: string,
) => Promise<
  | { ok: true; key: VerifiedKey }
  | { ok: false; status: 401 | 429; error: string; retryAfterSec?: number }
>;

export function createDeviceKeyVerifier(db: Db): DeviceKeyVerifier {
  return async (rawKey, path, method) => {
    if (!isApiKeyFormat(rawKey)) return { ok: false, status: 401, error: 'invalid api key' };
    return verifyApiKeyHash(db, hashApiKey(rawKey), path, method);
  };
}

/** Hono variables the device routes carry: the verified key, so the
 *  create handler can record device_key_id without re-verifying. */
export interface VaultDeviceVariables {
  deviceKey: VerifiedKey;
}

export function requireDeviceVaultKey(
  verify: DeviceKeyVerifier,
): MiddlewareHandler<{ Variables: VaultDeviceVariables }> {
  return async (c, next) => {
    const header = c.req.header('authorization') ?? '';
    const raw = header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
    if (!raw) {
      return c.json(
        {
          error: 'unauthorized',
          fix: 'send Authorization: Bearer <the shared vault-request key (monitor_live_..., scope vault:request)>. the engine shared secret is never given to devices.',
        },
        401,
      );
    }
    const v = await verify(raw, c.req.path, c.req.method);
    if (!v.ok) {
      const fix =
        v.status === 429
          ? 'the shared key is rate-limited (60 requests per minute across all devices) -- wait and retry.'
          : 'the shared vault-request key is unknown, revoked or expired -- mint a fresh shared key (see monitor/AGENTS.md, vault section) and put its raw value in every device\'s key file.';
      return c.json(
        { error: v.error, fix },
        v.status,
        v.retryAfterSec ? { 'retry-after': String(v.retryAfterSec) } : undefined,
      );
    }
    // scope is enforced here, not in the verifier: a key that
    // verifies but carries no vault:request (e.g. a mail-only key,
    // or an admin key -- admin never expands to vault:request)
    // gets a 403 naming the scope it needs.
    if (!hasScope(v.key.scopes, VAULT_REQUEST_SCOPE)) {
      return c.json(
        {
          error: `api key lacks the ${VAULT_REQUEST_SCOPE} scope`,
          fix: `the key needs the ${VAULT_REQUEST_SCOPE} scope -- mint the shared key with that scope (see monitor/AGENTS.md, vault section); admin keys do not carry it.`,
        },
        403,
      );
    }
    c.set('deviceKey', v.key);
    await next();
  };
}
