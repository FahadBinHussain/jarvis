/**
 * Vault login approvals -- the relay model, mirroring the unlock
 * queue in vault-approvals.ts (same contract, same security rules,
 * one extra field: the target email).
 *
 * A device that is LOGGED OUT (`bw status` unauthenticated -- an
 * unlock cannot fix that, only a login can) posts a request carrying
 * its ephemeral RSA-2048 PUBLIC key + a 4-digit match code + the
 * email it wants to log in as; the operator approves by encrypting
 * the master password AND the TOTP code in-browser with that public
 * key (one JSON blob, {"pw", "totp"}); the engine stores the
 * resulting opaque RSA-OAEP ciphertext blob, which it cannot decrypt
 * (it never holds any private key), and the device fetches it exactly
 * once and runs `bw login <email>` with it.
 *
 * The engine NEVER holds vault secrets. No master password, no TOTP
 * code, no session key, no data.json on Render, ever; `bw` stays on
 * the VM/laptop. Part B of the design doc (cloud-held session,
 * vault_cloud_session) is DROPPED and is never built here.
 *
 * The request row lifecycle IS the audit record (status + the *_at
 * timestamps + approved_by). There is no second audit table.
 *
 * State machine:
 *   pending -> approved -> completed   (approve stores the
 *                                        ciphertext; the one-time
 *                                        fetch completes it AND pins
 *                                        the device's email)
 *   pending -> denied                 (operator refuses)
 *   pending -> expired                (past expires_at; flipped
 *                                        lazily on every vault
 *                                        read/write, plus a 60 s
 *                                        sweep in server.ts main())
 * A device has at most one pending unexpired request (single-flight,
 * like the unlock queue): a second create while one is pending
 * answers 409.
 *
 * EMAIL PIN (vault_login_device_emails): the first email a deviceId
 * ever logs in with is pinned when its ciphertext is fetched -- a
 * later login request from that deviceId for a DIFFERENT email is
 * rejected at create (409). A denied/expired request pins nothing:
 * only an approved + fetched login does. The comparison is
 * case-insensitive; the stored value keeps the casing it arrived
 * with. If the account really changes, delete the device's pin row
 * in the database -- there is deliberately no UI for it.
 *
 * Auth is the same split as the unlock queue, and it is load-bearing:
 * device routes take the ONE shared `monitor_live_...` API key with
 * scope `vault:request` (requireDeviceVaultKey from
 * vault-approvals.ts -- imported, not duplicated); shell routes sit
 * behind the engine's shared-secret gate (requireAuth, the `authed`
 * app in server.ts).
 *
 * This module owns the store interface (drizzle + in-memory
 * implementations), the state machine, and the validation. server.ts
 * owns the route wiring. The ciphertext/deny body validators are
 * shared with the unlock queue (validateCiphertextBody,
 * validateDenyBody in vault-approvals.ts) -- one shape, one place.
 */

import { and, desc, eq, gt, lte, sql } from 'drizzle-orm';
import {
  validateCiphertextBody,
  validateDenyBody,
  type VaultCreateResult,
  type VaultReadResult,
} from './vault-approvals.js';
import type { Db } from './db/client.js';
import { vaultLoginDeviceEmails, vaultLoginRequests } from './db/schema.js';

export type VaultLoginStatus = 'pending' | 'approved' | 'denied' | 'expired' | 'completed';

export const VAULT_LOGIN_STATUSES: VaultLoginStatus[] = ['pending', 'approved', 'denied', 'expired', 'completed'];

/** the row as stored, ciphertext included -- internal only. what
 *  leaves the engine is VaultLoginRequestJson (no ciphertext). */
export interface VaultLoginRow {
  sid: string;
  deviceId: string;
  deviceKeyId: string;
  code: string;
  publicKey: string;
  email: string;
  host: string;
  agent: string;
  model: string;
  ctx: string;
  ttlMinutes: number;
  status: VaultLoginStatus;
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
export interface VaultLoginRequestJson {
  sid: string;
  deviceId: string;
  deviceKeyId: string;
  code: string;
  publicKey: string;
  email: string;
  host: string;
  agent: string;
  model: string;
  ctx: string;
  ttlMinutes: number;
  status: VaultLoginStatus;
  requestedAt: string;
  expiresAt: string;
  approvedAt: string | null;
  approvedBy: string | null;
  completedAt: string | null;
  deniedAt: string | null;
}

export function publicVaultLoginRequest(row: VaultLoginRow): VaultLoginRequestJson {
  return {
    sid: row.sid,
    deviceId: row.deviceId,
    deviceKeyId: row.deviceKeyId,
    code: row.code,
    publicKey: row.publicKey,
    email: row.email,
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
 *  updates zero rows and answers from the row it then reads. the
 *  email pin is insert-if-absent (ON CONFLICT DO NOTHING): the
 *  first writer wins, which IS the pin semantic. */
export interface VaultLoginStore {
  create(row: VaultLoginRow): Promise<VaultLoginRow>;
  findPendingByDevice(deviceId: string, now: Date): Promise<VaultLoginRow | null>;
  get(sid: string): Promise<VaultLoginRow | null>;
  listRecent(limit: number): Promise<VaultLoginRow[]>;
  /** pending + unexpired -> approved with the ciphertext. null
   *  when the row is not in that state (caller re-reads for the
   *  exact status). */
  approve(sid: string, ciphertext: string, approvedBy: string, now: Date): Promise<VaultLoginRow | null>;
  /** pending + unexpired -> denied, recording who denied it (the
   *  shell user's email, like approve does). null when not in that
   *  state. approvedBy is null when the caller sent none -- the
   *  shell relay always sends one. */
  deny(sid: string, approvedBy: string | null, now: Date): Promise<VaultLoginRow | null>;
  /** approved -> completed, returning the ciphertext for the one
   *  fetch. null when the row is not approved (already fetched,
   *  denied, expired, or still pending). */
  fetchOnce(sid: string, now: Date): Promise<{ ciphertext: string } | null>;
  /** pending rows past expires_at -> expired. returns how many
   *  flipped. called lazily before every vault read/write and by
   *  the periodic sweep. */
  expirePending(now: Date): Promise<number>;
  countByStatus(): Promise<Record<VaultLoginStatus, number>>;
  /** the email this deviceId is pinned to, or null when it never
   *  completed a login. compared case-insensitively by the caller. */
  getPinnedEmail(deviceId: string): Promise<string | null>;
  /** pin this deviceId to this email, first writer wins. returns
   *  the email that is pinned afterwards (the caller's, or the
   *  earlier winner's when the pin already existed). */
  pinEmail(deviceId: string, email: string, now: Date): Promise<string>;
}

type VaultLoginRowSelect = typeof vaultLoginRequests.$inferSelect;

function toRow(r: VaultLoginRowSelect): VaultLoginRow {
  return {
    sid: r.sid,
    deviceId: r.deviceId,
    deviceKeyId: r.deviceKeyId,
    code: r.code,
    publicKey: r.publicKey,
    email: r.email,
    host: r.host,
    agent: r.agent,
    model: r.model,
    ctx: r.ctx,
    ttlMinutes: r.ttlMinutes,
    status: r.status as VaultLoginStatus,
    ciphertext: r.ciphertext,
    requestedAt: r.requestedAt,
    expiresAt: r.expiresAt,
    approvedAt: r.approvedAt,
    approvedBy: r.approvedBy,
    completedAt: r.completedAt,
    deniedAt: r.deniedAt,
  };
}

export class DrizzleVaultLoginStore implements VaultLoginStore {
  constructor(private readonly db: Db) {}

  async create(row: VaultLoginRow): Promise<VaultLoginRow> {
    const [inserted] = await this.db
      .insert(vaultLoginRequests)
      .values({
        sid: row.sid,
        deviceId: row.deviceId,
        deviceKeyId: row.deviceKeyId,
        code: row.code,
        publicKey: row.publicKey,
        email: row.email,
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
    if (!inserted) throw new Error(`vault login request ${row.sid} insert returned no row`);
    return toRow(inserted);
  }

  async findPendingByDevice(deviceId: string, now: Date): Promise<VaultLoginRow | null> {
    const rows = await this.db
      .select()
      .from(vaultLoginRequests)
      .where(
        and(
          eq(vaultLoginRequests.deviceId, deviceId),
          eq(vaultLoginRequests.status, 'pending'),
          gt(vaultLoginRequests.expiresAt, now),
        ),
      )
      .orderBy(desc(vaultLoginRequests.requestedAt))
      .limit(1);
    const row = rows[0];
    return row ? toRow(row) : null;
  }

  async get(sid: string): Promise<VaultLoginRow | null> {
    const row = await this.db.query.vaultLoginRequests.findFirst({
      where: eq(vaultLoginRequests.sid, sid),
    });
    return row ? toRow(row) : null;
  }

  async listRecent(limit: number): Promise<VaultLoginRow[]> {
    const rows = await this.db.query.vaultLoginRequests.findMany({
      orderBy: (t, { desc }) => [desc(t.requestedAt)],
      limit,
    });
    return rows.map(toRow);
  }

  async approve(sid: string, ciphertext: string, approvedBy: string, now: Date): Promise<VaultLoginRow | null> {
    const rows = await this.db
      .update(vaultLoginRequests)
      .set({ ciphertext, status: 'approved', approvedAt: now, approvedBy })
      .where(
        and(
          eq(vaultLoginRequests.sid, sid),
          eq(vaultLoginRequests.status, 'pending'),
          gt(vaultLoginRequests.expiresAt, now),
        ),
      )
      .returning();
    const row = rows[0];
    return row ? toRow(row) : null;
  }

  async deny(sid: string, approvedBy: string | null, now: Date): Promise<VaultLoginRow | null> {
    const rows = await this.db
      .update(vaultLoginRequests)
      .set({ status: 'denied', deniedAt: now, approvedBy })
      .where(
        and(
          eq(vaultLoginRequests.sid, sid),
          eq(vaultLoginRequests.status, 'pending'),
          gt(vaultLoginRequests.expiresAt, now),
        ),
      )
      .returning();
    const row = rows[0];
    return row ? toRow(row) : null;
  }

  async fetchOnce(sid: string, now: Date): Promise<{ ciphertext: string } | null> {
    const rows = await this.db
      .update(vaultLoginRequests)
      .set({ status: 'completed', completedAt: now })
      .where(and(eq(vaultLoginRequests.sid, sid), eq(vaultLoginRequests.status, 'approved')))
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
      .update(vaultLoginRequests)
      .set({ status: 'expired' })
      .where(and(eq(vaultLoginRequests.status, 'pending'), lte(vaultLoginRequests.expiresAt, now)))
      .returning({ sid: vaultLoginRequests.sid });
    return rows.length;
  }

  async countByStatus(): Promise<Record<VaultLoginStatus, number>> {
    const counts: Record<VaultLoginStatus, number> = {
      pending: 0,
      approved: 0,
      denied: 0,
      expired: 0,
      completed: 0,
    };
    const rows = await this.db
      .select({ status: vaultLoginRequests.status, n: sql<number>`count(*)::int` })
      .from(vaultLoginRequests)
      .groupBy(vaultLoginRequests.status);
    for (const r of rows) {
      if ((VAULT_LOGIN_STATUSES as readonly string[]).includes(r.status)) {
        counts[r.status as VaultLoginStatus] = r.n;
      }
    }
    return counts;
  }

  async getPinnedEmail(deviceId: string): Promise<string | null> {
    const rows = await this.db
      .select()
      .from(vaultLoginDeviceEmails)
      .where(eq(vaultLoginDeviceEmails.deviceId, deviceId))
      .limit(1);
    return rows[0]?.email ?? null;
  }

  async pinEmail(deviceId: string, email: string, now: Date): Promise<string> {
    await this.db
      .insert(vaultLoginDeviceEmails)
      .values({ deviceId, email, firstLoginAt: now, lastLoginAt: now })
      .onConflictDoNothing();
    // the pin already existed (or this insert won): refresh the
    // last-login stamp for the pinned row, whichever it is.
    await this.db
      .update(vaultLoginDeviceEmails)
      .set({ lastLoginAt: now })
      .where(eq(vaultLoginDeviceEmails.deviceId, deviceId));
    const pinned = await this.getPinnedEmail(deviceId);
    return pinned ?? email;
  }
}

/** in-memory store with the same conditional-update semantics as
 *  the drizzle one, for tests: no test may write to the production
 *  mirror, so the HTTP tests run the real routes against this. */
export class MemoryVaultLoginStore implements VaultLoginStore {
  private readonly rows = new Map<string, VaultLoginRow>();
  private readonly pins = new Map<string, { email: string; firstLoginAt: Date; lastLoginAt: Date }>();

  async create(row: VaultLoginRow): Promise<VaultLoginRow> {
    const copy = { ...row };
    this.rows.set(copy.sid, copy);
    return { ...copy };
  }

  async findPendingByDevice(deviceId: string, now: Date): Promise<VaultLoginRow | null> {
    let best: VaultLoginRow | null = null;
    for (const r of this.rows.values()) {
      if (r.deviceId === deviceId && r.status === 'pending' && r.expiresAt.getTime() > now.getTime()) {
        if (!best || r.requestedAt.getTime() > best.requestedAt.getTime()) best = r;
      }
    }
    return best ? { ...best } : null;
  }

  async get(sid: string): Promise<VaultLoginRow | null> {
    const row = this.rows.get(sid);
    return row ? { ...row } : null;
  }

  async listRecent(limit: number): Promise<VaultLoginRow[]> {
    return [...this.rows.values()]
      .sort((a, b) => b.requestedAt.getTime() - a.requestedAt.getTime())
      .slice(0, limit)
      .map((r) => ({ ...r }));
  }

  async approve(sid: string, ciphertext: string, approvedBy: string, now: Date): Promise<VaultLoginRow | null> {
    const row = this.rows.get(sid);
    if (!row || row.status !== 'pending' || row.expiresAt.getTime() <= now.getTime()) return null;
    row.ciphertext = ciphertext;
    row.status = 'approved';
    row.approvedAt = now;
    row.approvedBy = approvedBy;
    return { ...row };
  }

  async deny(sid: string, approvedBy: string | null, now: Date): Promise<VaultLoginRow | null> {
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

  async countByStatus(): Promise<Record<VaultLoginStatus, number>> {
    const counts: Record<VaultLoginStatus, number> = {
      pending: 0,
      approved: 0,
      denied: 0,
      expired: 0,
      completed: 0,
    };
    for (const row of this.rows.values()) counts[row.status]++;
    return counts;
  }

  async getPinnedEmail(deviceId: string): Promise<string | null> {
    return this.pins.get(deviceId)?.email ?? null;
  }

  async pinEmail(deviceId: string, email: string, now: Date): Promise<string> {
    const existing = this.pins.get(deviceId);
    if (existing) {
      existing.lastLoginAt = now;
      return existing.email;
    }
    this.pins.set(deviceId, { email, firstLoginAt: now, lastLoginAt: now });
    return email;
  }
}

// ---------------------------------------------------------------------------
// validation
// ---------------------------------------------------------------------------

export interface CreateVaultLoginInput {
  sid: string;
  code: string;
  publicKey: string;
  email: string;
  host: string;
  agent: string;
  model: string;
  ctx: string;
  ttlMinutes: number;
  deviceId: string;
}

const MAX_SID_LEN = 128;
const MAX_DEVICE_ID_LEN = 128;
const MAX_EMAIL_LEN = 256;
const MAX_PUBLIC_KEY_LEN = 8192;
const MAX_META_LEN = 512;
const MAX_CTX_LEN = 1024;
const DEFAULT_TTL_MINUTES = 5;
const MAX_TTL_MINUTES = 720;
export const VAULT_LOGIN_LIST_LIMIT = 20;

/** loose on purpose: the engine must not reject a real mailbox
 *  over a strict regex. the requester sends the account's email
 *  verbatim; `bw login` itself is the final check that it exists. */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type Fail = { ok: false; error: string; fix: string };

function optString(body: Record<string, unknown>, key: string, max: number): { ok: true; value: string } | Fail {
  const v = body[key];
  if (v === undefined || v === null) return { ok: true, value: '' };
  if (typeof v !== 'string') return { ok: false, error: `${key} must be a string`, fix: `send ${key} as a string, or leave it out.` };
  if (v.length > max) return { ok: false, error: `${key} is too long (max ${max} chars)`, fix: `shorten ${key} to ${max} characters or fewer.` };
  return { ok: true, value: v };
}

export function validateCreateVaultLoginRequest(
  body: unknown,
): { ok: true; input: CreateVaultLoginInput } | Fail {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'request body must be a JSON object', fix: 'POST a JSON object with sid, code, publicKey, email, deviceId and the optional host/agent/model/ctx/ttlMinutes fields.' };
  }
  const b = body as Record<string, unknown>;
  const sid = b['sid'];
  if (typeof sid !== 'string' || sid.trim() === '') {
    return { ok: false, error: 'sid is required', fix: 'send a sid (single-use id for this request, e.g. mf-vault-login-<random>).' };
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
  const email = b['email'];
  if (typeof email !== 'string' || email.trim() === '') {
    return { ok: false, error: 'email is required', fix: 'send email as the Bitwarden account this device wants to log in as -- a login request without a target account cannot be approved.' };
  }
  if (email.length > MAX_EMAIL_LEN) {
    return { ok: false, error: `email is too long (max ${MAX_EMAIL_LEN} chars)`, fix: `shorten email to ${MAX_EMAIL_LEN} characters or fewer.` };
  }
  if (!EMAIL_RE.test(email)) {
    return { ok: false, error: `email "${email}" is not an email address`, fix: 'send email as a plain address, e.g. you@example.com.' };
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
      email,
      host: b['host'] as string | undefined ?? '',
      agent: b['agent'] as string | undefined ?? '',
      model: b['model'] as string | undefined ?? '',
      ctx: b['ctx'] as string | undefined ?? '',
      ttlMinutes,
      deviceId,
    },
  };
}

// ---------------------------------------------------------------------------
// state machine -- every op lazily expires stale pending rows first,
// so a caller can never act on (or count) a request whose window
// already closed.
// ---------------------------------------------------------------------------

function unknownRequest(sid: string): { status: 404; error: string; fix: string } {
  return {
    status: 404,
    error: `unknown login request "${sid}"`,
    fix: 'the sid is wrong or the request never reached the engine -- the device should post a new request.',
  };
}

function notPending(sid: string, status: VaultLoginStatus, action: string): { status: 409; error: string; fix: string } {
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
            : 'this request was denied -- the device should post a new request if the login is still wanted.',
  };
}

export async function createVaultLoginRequest(
  store: VaultLoginStore,
  input: CreateVaultLoginInput,
  deviceKeyId: string,
  now = new Date(),
): Promise<VaultCreateResult<VaultLoginRequestJson>> {
  await store.expirePending(now);
  const existingSid = await store.get(input.sid);
  if (existingSid) {
    return {
      status: 409,
      error: `a request with sid ${input.sid} already exists (status ${existingSid.status})`,
      fix: 'sids are single-use -- the device should generate a new sid for each login request.',
    };
  }
  // the email pin: this device logged in as `pinned` before, so a
  // request for any other mailbox is refused here, server-side --
  // the operator never even sees it. a device that never logged in
  // has no pin and may ask for any email.
  const pinned = await store.getPinnedEmail(input.deviceId);
  if (pinned && pinned.toLowerCase() !== input.email.toLowerCase()) {
    return {
      status: 409,
      error: `device ${input.deviceId} is pinned to ${pinned} -- it can only log in as that email`,
      fix: `log in as ${pinned} instead, or delete the pin row for ${input.deviceId} in vault_login_device_emails if the account really changed.`,
    };
  }
  const pending = await store.findPendingByDevice(input.deviceId, now);
  if (pending) {
    return {
      status: 409,
      error: `device ${input.deviceId} already has a pending login request ${pending.sid}`,
      fix: `wait for ${pending.sid} to be approved, denied or expire (at ${pending.expiresAt.toISOString()}) before requesting again -- one pending request per device.`,
    };
  }
  const row = await store.create({
    sid: input.sid,
    deviceId: input.deviceId,
    deviceKeyId,
    code: input.code,
    publicKey: input.publicKey,
    email: input.email,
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
  return { status: 201, value: publicVaultLoginRequest(row) };
}

export async function listVaultLoginRequests(
  store: VaultLoginStore,
  now = new Date(),
): Promise<VaultLoginRequestJson[]> {
  await store.expirePending(now);
  const rows = await store.listRecent(VAULT_LOGIN_LIST_LIMIT);
  return rows.map(publicVaultLoginRequest);
}

export async function getVaultLoginRequest(
  store: VaultLoginStore,
  sid: string,
  now = new Date(),
): Promise<VaultReadResult<VaultLoginRequestJson>> {
  await store.expirePending(now);
  const row = await store.get(sid);
  if (!row) return unknownRequest(sid);
  return { status: 200, value: publicVaultLoginRequest(row) };
}

export async function approveVaultLoginRequest(
  store: VaultLoginStore,
  sid: string,
  ciphertext: string,
  approvedBy: string,
  now = new Date(),
): Promise<VaultReadResult<VaultLoginRequestJson>> {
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
  return { status: 200, value: publicVaultLoginRequest(approved) };
}

export async function denyVaultLoginRequest(
  store: VaultLoginStore,
  sid: string,
  approvedBy: string | null = null,
  now = new Date(),
): Promise<VaultReadResult<VaultLoginRequestJson>> {
  await store.expirePending(now);
  const row = await store.get(sid);
  if (!row) return unknownRequest(sid);
  if (row.status !== 'pending') return notPending(sid, row.status, 'denied');
  const denied = await store.deny(sid, approvedBy, now);
  if (!denied) {
    const current = await store.get(sid);
    return current ? notPending(sid, current.status, 'denied') : unknownRequest(sid);
  }
  return { status: 200, value: publicVaultLoginRequest(denied) };
}

/** the one-time fetch. pending -> 409 (nothing to fetch yet);
 *  approved -> the ciphertext, and the row completes in the same
 *  UPDATE, so a second fetch finds status completed -> 410.
 *  denied / expired -> 410 (the window is gone for good). the
 *  successful fetch also pins the device to this email: the fetch
 *  IS the login happening, so from here on this deviceId may only
 *  log in as this email. */
export async function fetchVaultLoginCiphertextOnce(
  store: VaultLoginStore,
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
      fix: 'post a new login request if the login is still wanted.',
    };
  }
  if (row.status === 'completed') {
    return {
      status: 410,
      error: `ciphertext for ${sid} was already fetched once -- it is single-use`,
      fix: 'the ciphertext is gone by design; post a new login request if the device still needs one.',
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
        fix: 'the ciphertext is gone by design; post a new login request if the device still needs one.',
      };
    }
    return current ? notPending(sid, current.status, 'fetched') : unknownRequest(sid);
  }
  await store.pinEmail(row.deviceId, row.email, now);
  return { status: 200, ciphertext: fetched.ciphertext };
}

export async function vaultLoginStatusCounts(
  store: VaultLoginStore,
  now = new Date(),
): Promise<Record<VaultLoginStatus, number>> {
  await store.expirePending(now);
  return store.countByStatus();
}

// the ciphertext/deny body validators live in vault-approvals.ts
// (one shape for both queues) -- re-exported here so callers of
// this module do not import two files for one request.
export { validateCiphertextBody, validateDenyBody };
