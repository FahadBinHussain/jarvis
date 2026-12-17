/**
 * The sync engine's database. Four tables, one job each:
 *
 * - accounts: one row per enrolled mailbox. the refresh token lives here
 *   ONLY as AES-256-GCM ciphertext (see ../crypto.ts). history_id is the
 *   Gmail sync cursor; watch_* is the push-notification bookkeeping.
 * - messages: the synced mirror the shell reads. every list the UI shows
 *   comes from this table, which is why reading mail costs zero Gmail
 *   quota -- the quota was spent once, at sync time, on the delta only.
 * - sync_state: one row per account of run bookkeeping (last outcome,
 *   consecutive failures) so /metrics and debugging never guess.
 * - proton_sessions: one row per proton account, holding the proton-cli
 *   session JSON (same AES-256-GCM v1 format) the engine sidecar
 *   restores before each sync run and saves back after -- proton-cli
 *   rotates its tokens on refresh, so a run that does not re-save its
 *   session strands the next run on a dead token.
 * - yahoo_credentials: one row per yahoo account, holding the
 *   app-specific password (same AES-256-GCM v1 format) the engine's
 *   IMAP reader logs in with, plus the UIDVALIDITY + last-UID cursor
 *   the sync advances each run.
 * - api_keys: one row per agent API key (migration 0006). key_hash is
 *   the SHA-256 hex of the full `mchk_live_...` secret -- the raw key
 *   is shown once at creation and never stored. scopes is the granted
 *   list; 'admin' expands to all five at verify time. revoked_at set
 *   means dead; expires_at null means no expiry.
 * - api_key_audit: one row per verified v1 call (key, method, path,
 *   outcome) -- the audit trail for every key. key_id has no FK: a
 *   revoked key's rows stay readable after a hand delete of the key
 *   row (revoke is the normal path and keeps the row).
 * - vault_unlock_requests: one row per Bitwarden unlock-approval
 *   request (migration 0013, relay model only). the device's
 *   ephemeral RSA-2048 public key + a 4-digit match code go in;
 *   the operator's approval stores an opaque RSA-OAEP ciphertext
 *   blob the engine cannot decrypt (it never holds any private
 *   key), and the device fetches it exactly once. no master
 *   password, no session key, no data.json on Render, ever. the
 *   row lifecycle (status + *_at timestamps + approved_by) IS the
 *   audit record -- there is no second audit table and no
 *   vault_cloud_session table (Part B of the design doc is dropped).
 */

import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  index,
  integer,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';

export const accounts = pgTable('accounts', {
  email: text('email').primaryKey(),
  /** which provider's mailbox this is: 'gmail' | 'outlook' |
   *  'proton' | 'yahoo'. existing rows predate the column and default
   *  to 'gmail'. */
  provider: text('provider').notNull().default('gmail'),
  /** AES-256-GCM ciphertext, v1.<iv>.<tag>.<ct> -- never the raw token.
   *  NULL means the account has no oauth grant at all: proton rows
   *  (provider 'proton') sync by ingest over POST /api/proton/ingest,
   *  and yahoo rows (provider 'yahoo') sync by IMAP with an app
   *  password stored in yahoo_credentials, never by a provider call,
   *  so there is nothing to store here. a sentinel string would lie
   *  about that -- null is the honest value, and the type forces every
   *  decrypt site to refuse it loudly (see loadAccountGrant in
   *  server.ts). migration 0003 drops NOT NULL. */
  refreshTokenEnc: text('refresh_token_enc'),
  /** Gmail history cursor: history.list(from here) returns only the delta. */
  historyId: text('history_id'),
  /** Outlook delta cursors: a JSON map of well-known folder name ->
   *  that folder's @odata.deltaLink (consumer accounts take change
   *  tracking per folder, never on /me/messages as a whole). */
  deltaLink: text('delta_link'),
  /** the public client that minted this row's refresh token (imported
   *  outlook accounts only): refresh posts with this id and NO secret
   *  to the consumers endpoint. null = the engine's own confidential
   *  app refreshes the row (see microsoft.ts buildMsRefreshRequest). */
  msClientId: text('ms_client_id'),
  /** users.watch expiration (ms epoch from Google) + the historyId the
   *  watch was registered at. a watch lives at most 7 days; the sweep
   *  renews it before it lapses. */
  watchExpiration: bigint('watch_expiration', { mode: 'number' }),
  watchHistoryId: text('watch_history_id'),
  lastSyncAt: timestamp('last_sync_at', { withTimezone: true }),
  lastSyncError: text('last_sync_error'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const messages = pgTable(
  'messages',
  {
    accountEmail: text('account_email')
      .notNull()
      .references(() => accounts.email, { onDelete: 'cascade' }),
    gmailId: text('gmail_id').notNull(),
    threadId: text('thread_id').notNull(),
    /** ms epoch, Gmail's own arrival stamp: the unified sort key. */
    internalDate: bigint('internal_date', { mode: 'number' }).notNull(),
    fromAddr: text('from_addr').notNull().default(''),
    fromName: text('from_name').notNull().default(''),
    toAddr: text('to_addr').notNull().default(''),
    subject: text('subject').notNull().default(''),
    snippet: text('snippet').notNull().default(''),
    labelIds: text('label_ids')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    hasAttachment: boolean('has_attachment').notNull().default(false),
    /** body cache: filled once (at sync for metadata-only rows it stays
     *  null until the first read, then never fetched again). */
    bodyText: text('body_text'),
    bodyHtml: text('body_html'),
    bodyFetchedAt: timestamp('body_fetched_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.accountEmail, t.gmailId] }),
    index('messages_account_date_idx').on(t.accountEmail, t.internalDate),
    index('messages_date_idx').on(t.internalDate),
    index('messages_account_thread_idx').on(t.accountEmail, t.threadId),
  ],
);

export const syncState = pgTable('sync_state', {
  accountEmail: text('account_email')
    .primaryKey()
    .references(() => accounts.email, { onDelete: 'cascade' }),
  lastOutcome: text('last_outcome').notNull().default('never'),
  lastError: text('last_error'),
  consecutiveFailures: integer('consecutive_failures').notNull().default(0),
  totalSyncs: integer('total_syncs').notNull().default(0),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** proton-cli session store for the engine sidecar (migration 0004).
 *  session_enc is the proton-cli session JSON for one account --
 *  tokens + the encrypted key password -- sealed with the same
 *  AES-256-GCM v1 format as accounts.refresh_token_enc. the sidecar
 *  restores it into a temp profile dir before each run and saves it
 *  back after, because proton-cli rotates tokens on refresh. the
 *  session is an opaque blob to this engine: it is never parsed, only
 *  stored, restored verbatim, and read back verbatim. */
export const protonSessions = pgTable('proton_sessions', {
  accountEmail: text('account_email')
    .primaryKey()
    .references(() => accounts.email, { onDelete: 'cascade' }),
  sessionEnc: text('session_enc').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** yahoo app-password store for the engine's IMAP reader (migration
 *  0005). password_enc is the account's yahoo app-specific password
 *  (16 chars, created at login.yahoo.com/account/security) sealed
 *  with the same AES-256-GCM v1 format as accounts.refresh_token_enc.
 *  last_uid + uid_validity are the sync cursor: the reader fetches
 *  UIDs above last_uid, and a uid_validity change means yahoo
 *  reassigned the UIDs, so the cursor resets and the sync re-lists
 *  from UID 1 (the upsert on (account_email, gmail_id) dedupes).
 *  both are 32-bit IMAP values, so mode 'number' is exact. */
export const yahooCredentials = pgTable('yahoo_credentials', {
  accountEmail: text('account_email')
    .primaryKey()
    .references(() => accounts.email, { onDelete: 'cascade' }),
  passwordEnc: text('password_enc').notNull(),
  lastUid: bigint('last_uid', { mode: 'number' }),
  uidValidity: bigint('uid_validity', { mode: 'number' }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** agent API keys (migration 0006) -- see the header comment. the
 *  raw `mchk_live_...` secret exists only at creation time (returned
 *  once by POST /api/apikeys); afterwards only its SHA-256 hash is
 *  on disk, so a database read never yields a usable key. */
export const apiKeys = pgTable(
  'api_keys',
  {
    keyId: text('key_id').primaryKey(),
    keyHash: text('key_hash').notNull().unique(),
    name: text('name').notNull(),
    scopes: text('scopes')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (t) => [index('api_keys_hash_idx').on(t.keyHash)],
);

/** one row per verified v1 call -- see the header comment. */
export const apiKeyAudit = pgTable(
  'api_key_audit',
  {
    id: serial('id').primaryKey(),
    keyId: text('key_id').notNull(),
    method: text('method').notNull(),
    path: text('path').notNull(),
    status: integer('status').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('api_key_audit_key_time_idx').on(t.keyId, t.createdAt)],
);

/** vault unlock-approval requests (migration 0013) -- see the header
 *  comment. device_key_id is the api_keys row that presented the
 *  request (a monitor_live_... key with the vault:request scope),
 *  never the raw key. ciphertext is the operator's approval: an
 *  opaque RSA-OAEP blob encrypted to the device's ephemeral public
 *  key, which this engine cannot decrypt -- it is stored only so
 *  the device can fetch it once. a row with a ciphertext is either
 *  approved (not yet fetched) or completed (fetched); list/get
 *  responses never carry it (see publicVaultUnlockRequest in
 *  ../vault-approvals.ts). */
export const vaultUnlockRequests = pgTable(
  'vault_unlock_requests',
  {
    sid: text('sid').primaryKey(),
    deviceId: text('device_id').notNull(),
    deviceKeyId: text('device_key_id').notNull(),
    code: text('code').notNull(),
    publicKey: text('public_key').notNull(),
    host: text('host').notNull().default(''),
    agent: text('agent').notNull().default(''),
    model: text('model').notNull().default(''),
    ctx: text('ctx').notNull().default(''),
    ttlMinutes: integer('ttl_minutes').notNull().default(5),
    status: text('status').notNull().default('pending'),
    ciphertext: text('ciphertext'),
    requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    approvedBy: text('approved_by'),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    deniedAt: timestamp('denied_at', { withTimezone: true }),
  },
  (t) => [
    index('vault_unlock_requests_device_pending_idx').on(t.deviceId, t.status),
    index('vault_unlock_requests_expires_at_idx').on(t.expiresAt),
    index('vault_unlock_requests_requested_at_idx').on(t.requestedAt),
  ],
);

/** vault login requests (2026-12-11, migration 0014): the LOGIN
 *  queue -- same shape as vaultUnlockRequests plus the target
 *  email. a device that is logged out asks to log in; the operator
 *  approves by encrypting {password, totp} in-browser to the
 *  request's public key. see apps/engine/src/vault-login.ts. */
export const vaultLoginRequests = pgTable(
  'vault_login_requests',
  {
    sid: text('sid').primaryKey(),
    deviceId: text('device_id').notNull(),
    deviceKeyId: text('device_key_id').notNull(),
    code: text('code').notNull(),
    publicKey: text('public_key').notNull(),
    email: text('email').notNull(),
    host: text('host').notNull().default(''),
    agent: text('agent').notNull().default(''),
    model: text('model').notNull().default(''),
    ctx: text('ctx').notNull().default(''),
    ttlMinutes: integer('ttl_minutes').notNull().default(5),
    status: text('status').notNull().default('pending'),
    ciphertext: text('ciphertext'),
    requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    approvedBy: text('approved_by'),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    deniedAt: timestamp('denied_at', { withTimezone: true }),
  },
  (t) => [
    index('vault_login_requests_device_pending_idx').on(t.deviceId, t.status),
    index('vault_login_requests_expires_at_idx').on(t.expiresAt),
    index('vault_login_requests_requested_at_idx').on(t.requestedAt),
  ],
);

/** the email pin (migration 0014): the first email a deviceId ever
 *  logged in with, recorded when its login ciphertext was fetched.
 *  a later login request from that deviceId for a different email is
 *  rejected at create -- see vault-login.ts. */
export const vaultLoginDeviceEmails = pgTable('vault_login_device_emails', {
  deviceId: text('device_id').primaryKey(),
  email: text('email').notNull(),
  firstLoginAt: timestamp('first_login_at', { withTimezone: true }).notNull().defaultNow(),
  lastLoginAt: timestamp('last_login_at', { withTimezone: true }).notNull().defaultNow(),
});
