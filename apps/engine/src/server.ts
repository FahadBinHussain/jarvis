/**
 * The cloud mail engine: enrollment, push-driven Gmail sync, and the read
 * API the monitor shell consumes.
 *
 * route map:
 *   GET  /health          liveness + db reachability (no auth: it carries
 *                         no data, and the host's health check needs it)
 *   GET  /enroll          starts the google consent flow for one mailbox
 *   GET  /oauth/callback  stores the grant (token encrypted), kicks the
 *                         initial sync + watch registration, then
 *                         redirects the browser to the shell main page
 *                         (?enrolled=<mail> on success, ?enroll_error=
 *                         on refusal / missing code / exchange failure)
 *   GET  /oauth/ms/callback  the same, for a microsoft (outlook) grant
 *   POST /pubsub          gmail push notifications land here (own token)
 *   POST /outlook-webhook microsoft graph change notifications (clientState
 *                         verified in src/instant.ts; validation handshake
 *                         echoes the token)
 *   --- everything below needs Authorization: Bearer (see auth.ts) ---
 *   GET  /api/accounts    enrolled accounts + sync/watch state
 *   GET  /api/mail        unified list from the DB mirror (zero quota)
 *   GET  /api/message     one message; body from the DB cache, fetch-on-miss
 *   POST /api/send        compose + send (gmail.modify; raw built server-side)
 *   POST /api/modify      batchModify: archive / star / read / label moves
 *   POST /api/trash       move to trash -- never a permanent delete
 *   POST /api/untrash     move back out of trash, to the inbox (undo)
 *   POST /api/sync        run a sync now: {email} for one, none for a sweep
 *   POST /api/proton/ingest  land a batch of already-decrypted proton
 *                         messages (from the laptop's proton-cli) in the
 *                         mirror; auto-creates the proton account row
 *   POST /api/proton/seed  pre-create proton account rows: {emails: [...]}
 *   POST /api/proton/sync  run the proton sidecar now (202 accepted):
 *                         {email} for one account, none for all proton
 *                         accounts with stored sessions. fired every 10
 *                         minutes by a cron-job.org job -- the sweep
 *                         never syncs proton, and there is no vercel cron
 *   POST /api/proton/sessions  store one account's proton-cli session
 *                         JSON (encrypted): {account, session}
 *   POST /api/yahoo/seed  pre-create yahoo account rows: {emails: [...]}
 *   POST /api/yahoo/credentials  store one account's yahoo app password
 *                         (encrypted): {account, appPassword} -- the
 *                         account row must exist first (seed it)
 *   POST /api/yahoo/sync  run the yahoo IMAP reader now (202 accepted):
 *                         {email} for one account, none for all yahoo
 *                         accounts with stored credentials. fired every
 *                         10 minutes by a cron-job.org job -- the sweep
 *                         never syncs yahoo, and there is no vercel cron
 *   POST /api/outlook/import  seed one outlook account from a refresh
 *                         token minted elsewhere (the shell's device-code
 *                         flow): {email, refreshToken, msClientId}
 *   GET  /metrics         prometheus text
 *   --- vault unlock approvals (relay model, vault-approvals.ts) ---
 *   the shell routes live on `authed` (shared-secret gate); the two
 *   device routes live on their own sub-app with ONE shared API key
 *   gate (scope vault:request) -- every device uses the same key,
 *   there is no per-device key or device registry; a device key
 *   must NEVER pass requireAuth, and the shared secret must never
 *   reach a device.
 *   POST /api/vault/unlock-requests  device: open a request
 *   GET  /api/vault/unlock-requests/:sid/ciphertext  device: one-time fetch
 *   GET  /api/vault/unlock-requests  shell: pending + recent, no ciphertext
 *   GET  /api/vault/unlock-requests/:sid  shell: one request, no ciphertext
 *   POST /api/vault/unlock-requests/:sid/ciphertext  shell: approve (stores it)
 *   POST /api/vault/unlock-requests/:sid/deny  shell: deny
 *   GET  /api/vault/status  shell: counts by status
 *   --- vault login approvals (relay model, vault-login.ts) ---
 *   same shape as unlock, plus the target email on every row:
 *   POST /api/vault/login-requests  device: open a request
 *   GET  /api/vault/login-requests/:sid/ciphertext  device: one-time fetch
 *   GET  /api/vault/login-requests  shell: pending + recent, no ciphertext
 *   GET  /api/vault/login-requests/:sid  shell: one request, no ciphertext
 *   POST /api/vault/login-requests/:sid/ciphertext  shell: approve (stores it)
 *   POST /api/vault/login-requests/:sid/deny  shell: deny
 *   GET  /api/vault/login-status  shell: counts by status
 *   the fetch also pins the device to the request's email
 *   (vault_login_device_emails): a later login request from that
 *   deviceId for a different email is refused at create (409).
 *
 * /api/* shapes mirror the local inbox (emails/inbox/server.mjs) on
 * purpose: the shell learned those shapes first, and a second dialect
 * would be a second thing to keep honest.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { asc, desc, eq, sql, type SQL } from 'drizzle-orm';
import { Hono, type Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { requireAuth } from './auth.js';
import { createApiKey, verifyApiKeyHash } from './apikeys.js';
import { buildRawMessage } from './compose.js';
import { loadConfig, type EngineConfig } from './config.js';
import { decryptToken, encryptToken } from './crypto.js';
import { createDb, type Db } from './db/client.js';
import { accounts, apiKeys, messages } from './db/schema.js';
import { GmailApiError, GmailClient, buildConsentUrl, exchangeCode, fetchGoogleProfileEmail } from './gmail.js';
import { GraphApiError, GraphClient, buildMsPublicConsentUrl, createPkcePair, exchangeMsCodePublic, msPublicMissing } from './microsoft.js';
import { renderMetrics } from './metrics.js';
import { toProtonRow, validateProtonIngestBody, validateProtonSeedBody, validateProtonSessionBody } from './proton-envelope.js';
import { ProtonSidecar } from './proton-sidecar.js';
import { ProtonProviderConflictError, SyncEngine, YahooProviderConflictError } from './sync.js';
import { UnsubscribeError, unsubscribeMessage } from './unsubscribe.js';
import {
  approveVaultUnlockRequest,
  createDeviceKeyVerifier,
  createVaultUnlockRequest,
  denyVaultUnlockRequest,
  DrizzleVaultUnlockStore,
  fetchVaultCiphertextOnce,
  getVaultUnlockRequest,
  listVaultUnlockRequests,
  requireDeviceVaultKey,
  validateCiphertextBody,
  validateCreateVaultUnlockRequest,
  validateDenyBody,
  vaultUnlockStatusCounts,
  type DeviceKeyVerifier,
  type VaultDeviceVariables,
  type VaultUnlockStore,
} from './vault-approvals.js';
import {
  approveVaultLoginRequest,
  createVaultLoginRequest,
  denyVaultLoginRequest,
  DrizzleVaultLoginStore,
  fetchVaultLoginCiphertextOnce,
  getVaultLoginRequest,
  listVaultLoginRequests,
  validateCreateVaultLoginRequest,
  vaultLoginStatusCounts,
  type VaultLoginStore,
} from './vault-login.js';
import { validateYahooCredentialsBody, validateYahooSeedBody } from './yahoo-envelope.js';
import { YahooImap } from './yahoo-imap.js';
import { createInstantManager, type InstantManager } from './instant.js';

const FOLDERS: Record<string, string | null> = { inbox: 'INBOX', spam: 'SPAM', trash: 'TRASH', all: null };

/** the providers ?provider= accepts on /api/mail -- the same four the
 *  accounts table writes. an unknown value is a loud 400, like the
 *  folder check, never a silent unfiltered list. */
const PROVIDERS = ['gmail', 'outlook', 'proton', 'yahoo'] as const;

/** an account whose sync died only because no credential/session was ever
 *  stored for it is dark by decision, not failing: the operator dropped
 *  those accounts on purpose (2026-12-05: the two yahoo accounts ship
 *  dark, no seeding), so they must not feed the red "failing to sync"
 *  banner. the marker is the shared "seed one first" sentence both
 *  never-seeded errors carry (yahoo's YahooCredentialsMissingError and
 *  proton's ProtonSessionMissingError). a real sync error -- expired
 *  token, refused connection -- carries no such sentence and still alarms.
 *  the account itself stays dark in the accounts list: only the banner
 *  count drops it. the web's overview banner applies the same rule
 *  (MailsOverviewSection.tsx) because it reads lastSyncError directly. */
function isNeverSeededError(error: string): boolean {
  return error.includes(' -- seed one first ');
}

function flagsFromLabels(labelIds: string[]): string[] {
  const flags: string[] = [];
  if (!labelIds.includes('UNREAD')) flags.push('seen');
  if (labelIds.includes('STARRED')) flags.push('flagged');
  if (labelIds.includes('IMPORTANT')) flags.push('important');
  if (labelIds.includes('SENT')) flags.push('sent');
  return flags;
}

interface EngineDeps {
  cfg: EngineConfig;
  db: Db;
  sync: SyncEngine;
  graph: GraphClient;
  /** the proton sidecar. Optional only so tests that do not touch
   *  proton can build the app without one -- main() always passes
   *  it, and the proton routes 503 loudly without it. */
  proton?: ProtonSidecar | null;
  /** the yahoo IMAP reader. Same optional-only-for-tests shape as
   *  proton: main() always passes it, and the yahoo routes 503
   *  loudly without it. */
  yahoo?: YahooImap | null;
  /** the vault unlock-approval store. Optional only so tests can
   *  pass an in-memory store (no test may write to the production
   *  mirror); main() always passes the drizzle store, and buildApp
   *  builds one from `db` when none is given. */
  vaultStore?: VaultUnlockStore;
  /** the vault login-approval store. Same optional-only-for-tests
   *  shape as vaultStore: main() always passes the drizzle store,
   *  and buildApp builds one from `db` when none is given. */
  vaultLoginStore?: VaultLoginStore;
  /** the device-key verifier for the vault device routes. Optional
   *  only so tests can pass a fake; main() always leaves it unset
   *  and buildApp builds the real hash+scope verifier from `db`. */
  verifyDeviceKey?: DeviceKeyVerifier;
  /** instant mail (src/instant.ts): outlook subscriptions + yahoo
   *  IDLE + proton fast poll. Optional only for tests; main() always
   *  passes it and starts the loops. the webhook route 503s loudly
   *  without it -- a notification must never read as accepted when
   *  nothing will sync. */
  instant?: InstantManager | null;
}

/** where enrollment success lands: the shell's main page, with the
 * enrolled address attached so the shell can confirm it. never a bare
 * html stub on the engine host again -- test/enroll-redirect.test.ts
 * pins the redirect for both providers. */
function enrolledRedirectUrl(cfg: EngineConfig, email: string): string {
  return `${cfg.shellBaseUrl}/?enrolled=${encodeURIComponent(email)}`;
}

/** where enrollment failure lands: the same shell page, with the
 *  detail attached so the shell shows it in its red panel -- failures
 *  stay loud, just styled. detail is capped at 300 chars so a long
 *  provider error does not bloat the url. */
function enrollFailedRedirectUrl(cfg: EngineConfig, detail: string): string {
  const trimmed = detail.length > 300 ? `${detail.slice(0, 300)}...` : detail;
  return `${cfg.shellBaseUrl}/?enroll_error=${encodeURIComponent(trimmed)}`;
}

/** the sealed PKCE session cookie for the microsoft enroll round
 *  trip: the authorize redirect leaves the engine for microsoft and
 *  comes back at /oauth/ms/callback, and stateless render keeps no
 *  memory between the two -- so the state + code_verifier ride in
 *  this cookie, sealed with the engine's own token key (the same
 *  AES-256-GCM as the refresh tokens), httpOnly + lax + path-scoped
 *  to the callback, single-use (cleared on read) and 10 minutes to
 *  live. a missing, tampered, expired, or state-mismatched cookie
 *  fails the enrollment loudly and stores nothing. */
const MS_PKCE_COOKIE = 'ms_pkce';
const MS_PKCE_TTL_MS = 10 * 60_000;

interface MsPkceSession {
  state: string;
  verifier: string;
  exp: number;
}

function sealMsPkceSession(cfg: EngineConfig, session: MsPkceSession): string {
  // the seal is standard base64 (+ / =), so it rides in the cookie
  // percent-encoded and is decoded on the way back out.
  return encodeURIComponent(encryptToken(JSON.stringify(session), cfg.tokenEncryptionKey));
}

function openMsPkceSession(cfg: EngineConfig, sealed: string | undefined): MsPkceSession {
  if (!sealed) throw new Error('the microsoft sign-in session is missing -- start again from /enroll/microsoft.');
  let session: MsPkceSession;
  try {
    session = JSON.parse(decryptToken(decodeURIComponent(sealed), cfg.tokenEncryptionKey)) as MsPkceSession;
  } catch {
    throw new Error('the microsoft sign-in session failed to open (tampered or wrong key) -- start again.');
  }
  if (!session.state || !session.verifier || typeof session.exp !== 'number' || session.exp <= Date.now()) {
    throw new Error('the microsoft sign-in session expired -- start again.');
  }
  return session;
}

/** the one place a stored refresh token is decrypted: both provider
 *  clients resolve their grants through here. a proton row carries no
 *  oauth grant (refresh_token_enc is NULL by design -- migration
 *  0003), and neither does a yahoo row (its credential is an app
 *  password in yahoo_credentials, not an oauth token), so the null
 *  check runs BEFORE decryptToken: "a decrypt attempt on a proton or
 *  yahoo row must never happen" holds by construction here, not by
 *  every caller remembering to check the provider first. the column
 *  type is string | null, so a caller that forgets the check does
 *  not even compile. */
export async function loadAccountGrant(
  db: Db,
  key: Buffer,
  email: string,
): Promise<{ refreshToken: string; msClientId: string | null }> {
  const acct = await db.query.accounts.findFirst({ where: eq(accounts.email, email) });
  if (!acct) throw new Error(`no enrolled account ${email}`);
  if (acct.refreshTokenEnc === null) {
    const how =
      acct.provider === 'yahoo'
        ? 'yahoo accounts sync by IMAP with an app password, never by a provider call'
        : 'proton accounts sync by ingest, never by a provider call';
    throw new Error(
      `account ${email} (provider ${acct.provider}) has no oauth refresh token -- ${how}. refusing to decrypt a token that does not exist.`,
    );
  }
  return { refreshToken: decryptToken(acct.refreshTokenEnc, key), msClientId: acct.msClientId };
}

export function buildApp({ cfg, db, sync, graph, proton, yahoo, vaultStore, vaultLoginStore, verifyDeviceKey, instant }: EngineDeps): Hono {
  const app = new Hono();
  const vault = vaultStore ?? new DrizzleVaultUnlockStore(db);
  const vaultLogin = vaultLoginStore ?? new DrizzleVaultLoginStore(db);
  const verifyDevice = verifyDeviceKey ?? createDeviceKeyVerifier(db);

  app.get('/health', async (c) => {
    try {
      await db.execute(sql`select 1`);
    } catch (e) {
      return c.json(
        { ok: false, service: '@monitor/engine', error: `database unreachable: ${e instanceof Error ? e.message : String(e)}` },
        503,
      );
    }
    return c.json({ ok: true, service: '@monitor/engine', at: new Date().toISOString() });
  });

  app.get('/enroll', (c) => {
    return c.html(
      `<h1>enroll a mailbox</h1>` +
        `<p><a href="/enroll/google">enroll a google (gmail) account</a> -- consent runs on the engine's google client; the token is stored encrypted and the first sync starts immediately.</p>` +
        `<p><a href="/enroll/microsoft">enroll a microsoft (outlook) account</a> -- consent runs on the engine's azure app registration; the token is stored encrypted and the first sync starts immediately.</p>`,
    );
  });

  app.get('/enroll/google', (c) => {
    const state = randomBytes(16).toString('hex');
    return c.redirect(buildConsentUrl(cfg, state));
  });

  // Outlook enroll is a PUBLIC-client auth-code flow with PKCE
  // (2026-12-04): the engine's old confidential azure app was never
  // provisioned for personal accounts (AADSTS700016, 2026-11-09),
  // and the device-code flow against the microsoft-owned public
  // client died 2026-12-04 with AADSTS70002 (that client is not
  // marked 'mobile' and its registration cannot be changed). the
  // button works once a consumer-provisioned app of his own exists:
  // MS_CLIENT_ID + MS_REDIRECT_URI in the env (no secret -- a public
  // client), tenant consumers, PKCE S256, the state + verifier sealed
  // in the ms_pkce cookie for the round trip. until the env is set
  // the route serves the explainer below, never a 302 into a dead
  // app -- the 2026-11-18 repoint loss is the reason this branch
  // exists. a leftover MS_CLIENT_SECRET means the env still holds the
  // OLD confidential id, and the route stays on the explainer for
  // that too (msPublicMissing says so). the proof the app works is a
  // completed personal-account consent (his own login), still pending.
  app.get('/enroll/microsoft', (c) => {
    const missing = msPublicMissing(cfg);
    if (missing) {
      return c.html(
        `<h1>outlook browser sign-in is not ready yet</h1>` +
          `<p>${missing}</p>` +
          `<p>the working path today: sign in on your own pc with the mainframe microsoft helper -- the refresh token lands in the vault -- then ask muse to import it into the engine. the 13 outlook accounts already in the mirror all arrived this way.</p>` +
          `<p><a href="/enroll">back to enroll</a></p>`,
      );
    }
    const state = randomBytes(16).toString('hex');
    const { verifier, challenge } = createPkcePair();
    setCookie(c, MS_PKCE_COOKIE, sealMsPkceSession(cfg, { state, verifier, exp: Date.now() + MS_PKCE_TTL_MS }), {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'Lax',
      path: '/oauth/ms/callback',
      maxAge: MS_PKCE_TTL_MS / 1000,
    });
    return c.redirect(buildMsPublicConsentUrl(cfg, state, challenge));
  });

  app.get('/oauth/ms/callback', async (c) => {
    const err = c.req.query('error');
    if (err) {
      return c.redirect(enrollFailedRedirectUrl(cfg, `microsoft refused the enrollment (${err}). nothing was stored.`));
    }
    const code = c.req.query('code');
    if (!code)
      return c.redirect(
        enrollFailedRedirectUrl(cfg, 'the microsoft callback arrived without an authorization code. nothing was stored.'),
      );
    // single-use PKCE session: the clearing header goes on the
    // response up front (deleteCookie only touches the response --
    // the request cookie below still reads fine), then the sealed
    // state is verified before any token call.
    deleteCookie(c, MS_PKCE_COOKIE, { path: '/oauth/ms/callback' });
    let session: MsPkceSession;
    try {
      session = openMsPkceSession(cfg, getCookie(c, MS_PKCE_COOKIE));
    } catch (e) {
      return c.redirect(enrollFailedRedirectUrl(cfg, `${e instanceof Error ? e.message : String(e)} nothing was stored.`));
    }
    const state = c.req.query('state') ?? '';
    const stateBuf = Buffer.from(state);
    const expectedBuf = Buffer.from(session.state);
    if (stateBuf.length !== expectedBuf.length || !timingSafeEqual(stateBuf, expectedBuf)) {
      return c.redirect(
        enrollFailedRedirectUrl(cfg, 'the microsoft callback state does not match the sign-in session -- start again. nothing was stored.'),
      );
    }
    try {
      const { refreshToken, accessToken } = await exchangeMsCodePublic(cfg, code, session.verifier);
      const email = await graph.fetchProfileEmail(accessToken);
      await db
        .insert(accounts)
        .values({ email, provider: 'outlook', msClientId: cfg.msClientId as string, refreshTokenEnc: encryptToken(refreshToken, cfg.tokenEncryptionKey), historyId: null, deltaLink: null })
        .onConflictDoUpdate({
          target: accounts.email,
          set: { provider: 'outlook', msClientId: cfg.msClientId as string, refreshTokenEnc: encryptToken(refreshToken, cfg.tokenEncryptionKey), deltaLink: null, updatedAt: new Date() },
        });
      void sync.syncAccount(email, 'enroll');
      return c.redirect(enrolledRedirectUrl(cfg, email));
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      console.error(`[enroll] microsoft callback failed: ${detail}`);
      return c.redirect(enrollFailedRedirectUrl(cfg, `${detail} nothing was stored.`));
    }
  });

  app.get('/oauth/callback', async (c) => {
    const err = c.req.query('error');
    if (err) {
      return c.redirect(enrollFailedRedirectUrl(cfg, `google refused the enrollment (${err}). nothing was stored.`));
    }
    const code = c.req.query('code');
    if (!code)
      return c.redirect(
        enrollFailedRedirectUrl(cfg, 'the google callback arrived without an authorization code. nothing was stored.'),
      );
    try {
      const { refreshToken, accessToken } = await exchangeCode(cfg, code);
      const email = await fetchGoogleProfileEmail(accessToken);
      await db
        .insert(accounts)
        .values({ email, refreshTokenEnc: encryptToken(refreshToken, cfg.tokenEncryptionKey), historyId: null })
        .onConflictDoUpdate({
          target: accounts.email,
          set: { refreshTokenEnc: encryptToken(refreshToken, cfg.tokenEncryptionKey), updatedAt: new Date() },
        });
      // first sync + watch run in the background: enrollment answers as
      // soon as the grant is stored, the mirror fills in behind it.
      void sync.syncAccount(email, 'enroll');
      return c.redirect(enrolledRedirectUrl(cfg, email));
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      console.error(`[enroll] callback failed: ${detail}`);
      return c.redirect(enrollFailedRedirectUrl(cfg, `${detail} nothing was stored.`));
    }
  });

  app.post('/pubsub', async (c) => {
    const given = c.req.header('x-pubsub-token') ?? c.req.query('token') ?? '';
    const expected = Buffer.from(cfg.pubsubVerificationToken);
    const givenBuf = Buffer.from(given);
    if (givenBuf.length !== expected.length || !timingSafeEqual(givenBuf, expected)) {
      return c.json({ error: 'bad pub/sub verification token' }, 401);
    }
    let email = '';
    let historyId = '';
    try {
      const envelope = (await c.req.json()) as { message?: { data?: string } };
      const data = envelope.message?.data;
      if (!data) return c.json({ error: 'push envelope has no message.data' }, 400);
      const parsed = JSON.parse(Buffer.from(data, 'base64').toString('utf8')) as {
        emailAddress?: string;
        historyId?: string | number;
      };
      email = (parsed.emailAddress ?? '').toLowerCase();
      historyId = String(parsed.historyId ?? '');
    } catch (e) {
      return c.json({ error: `unparseable push envelope: ${e instanceof Error ? e.message : String(e)}` }, 400);
    }
    if (!email) return c.json({ error: 'push envelope has no emailAddress' }, 400);
    const known = await db.query.accounts.findFirst({ where: eq(accounts.email, email) });
    if (!known) {
      // ack anyway: retrying will never enroll this account, and a retry
      // storm helps nobody. the log line is the loud part.
      console.error(`[pubsub] push for unenrolled account ${email} (historyId ${historyId}) -- acked and ignored`);
      return c.json({ ok: true, ignored: 'unenrolled account' });
    }
    sync.notePush(email);
    void sync.syncAccount(email, 'push');
    return c.json({ ok: true });
  });

  // microsoft graph change notifications (src/instant.ts). public
  // like /pubsub -- graph cannot send our bearer; the clientState on
  // every notification is verified in the manager. the validation
  // handshake echoes the token as text/plain within graph's window.
  app.post('/outlook-webhook', async (c) => {
    const validationToken = c.req.query('validationToken');
    if (validationToken) return c.text(validationToken, 200, { 'content-type': 'text/plain' });
    if (!instant) {
      return c.json({ ok: false, error: 'instant mail is not configured in this engine build -- outlook notifications cannot sync' }, 503);
    }
    const body = await c.req.json().catch(() => null);
    const out = instant.outlook.handleNotification(body);
    return c.json({ ok: true, ...out }, 202);
  });

  const authed = new Hono();
  authed.use('*', requireAuth(cfg.sharedSecret));

  /** vault unlock approvals -- the DEVICE half. this sub-app is NOT
   *  behind requireAuth: devices authenticate with ONE shared API
   *  key (scope vault:request) -- every device uses the same key,
   *  there is no per-device key or device registry -- and the
   *  shared secret must never reach a device. mounted on the root
   *  app next to `authed`
   *  (see the bottom of buildApp). the raw key is never logged;
   *  only its hash reaches the database (see vault-approvals.ts).
   *
   *  the device gate is attached PER ROUTE, never with use('*'):
   *  the shell's approve route shares the /:sid/ciphertext path
   *  shape (POST vs the device's GET), and a sub-app-wide device
   *  middleware would 401 the operator's approve before the shell
   *  routes ever saw it. */
  const vaultDevice = new Hono<{ Variables: VaultDeviceVariables }>();
  const deviceAuth = requireDeviceVaultKey(verifyDevice);

  vaultDevice.post('/api/vault/unlock-requests', deviceAuth, async (c) => {
    const body = (await c.req.json().catch(() => null)) as unknown;
    const v = validateCreateVaultUnlockRequest(body);
    if (!v.ok) return c.json({ error: v.error, fix: v.fix }, 400);
    const created = await createVaultUnlockRequest(vault, v.input, c.var.deviceKey.keyId);
    if (created.status === 201) return c.json({ ok: true, request: created.value }, 201);
    return c.json({ error: created.error, fix: created.fix }, created.status);
  });

  /** the one-time ciphertext fetch: the first fetch returns the
   *  blob and completes the request in the same UPDATE; a second
   *  fetch finds status completed and answers 410. */
  vaultDevice.get('/api/vault/unlock-requests/:sid/ciphertext', deviceAuth, async (c) => {
    const fetched = await fetchVaultCiphertextOnce(vault, c.req.param('sid'));
    if (fetched.status !== 200) return c.json({ error: fetched.error, fix: fetched.fix }, fetched.status);
    return c.json({ ciphertext: fetched.ciphertext });
  });

  /** vault login approvals -- the DEVICE half, same gate and same
   *  shapes as unlock, plus the target email in the create body.
   *  the one-time fetch also pins the device to the request's
   *  email (see vault-login.ts) -- a later login request from this
   *  deviceId for a different email is refused at create. */
  vaultDevice.post('/api/vault/login-requests', deviceAuth, async (c) => {
    const body = (await c.req.json().catch(() => null)) as unknown;
    const v = validateCreateVaultLoginRequest(body);
    if (!v.ok) return c.json({ error: v.error, fix: v.fix }, 400);
    const created = await createVaultLoginRequest(vaultLogin, v.input, c.var.deviceKey.keyId);
    if (created.status === 201) return c.json({ ok: true, request: created.value }, 201);
    return c.json({ error: created.error, fix: created.fix }, created.status);
  });

  vaultDevice.get('/api/vault/login-requests/:sid/ciphertext', deviceAuth, async (c) => {
    const fetched = await fetchVaultLoginCiphertextOnce(vaultLogin, c.req.param('sid'));
    if (fetched.status !== 200) return c.json({ error: fetched.error, fix: fetched.fix }, fetched.status);
    return c.json({ ciphertext: fetched.ciphertext });
  });

  authed.get('/api/accounts', async (c) => {
    const rows = await db.query.accounts.findMany({ orderBy: (t, { asc }) => [asc(t.email)] });
    return c.json({
      accounts: rows.map((a) => ({
        key: a.email,
        email: a.email,
        provider: a.provider,
        historyId: a.historyId,
        watchExpiration: a.watchExpiration,
        lastSyncAt: a.lastSyncAt,
        lastSyncError: a.lastSyncError,
      })),
      scope: 'all',
    });
  });

  authed.get('/api/mail', async (c) => {
    const folderRaw = c.req.query('folder') ?? 'inbox';
    if (!(folderRaw in FOLDERS)) {
      return c.json({ ok: false, error: `unknown folder "${folderRaw}" - allowed: ${Object.keys(FOLDERS).join(', ')}` }, 400);
    }
    const label = FOLDERS[folderRaw] as string | null;
    const limitRaw = Number(c.req.query('limit') ?? 50);
    const limit = Number.isInteger(limitRaw) ? Math.min(200, Math.max(1, limitRaw)) : 50;
    const offsetRaw = Number(c.req.query('offset') ?? 0);
    const offset = Number.isInteger(offsetRaw) ? Math.max(0, offsetRaw) : 0;
    // provider + account filters (shell tabs / dropdown, 2026-11-16).
    // provider is a subquery on the accounts table -- messages carry
    // only the account email, never the provider. account is a plain
    // equality on account_email: an unknown address is an empty list,
    // not an error (the shell can offer an address the mirror has no
    // mail for yet). both survive search mode -- search drops the
    // folder label, never these two.
    const providerRaw = c.req.query('provider') || undefined;
    if (providerRaw && !(PROVIDERS as readonly string[]).includes(providerRaw)) {
      return c.json({ ok: false, error: `unknown provider "${providerRaw}" - allowed: ${PROVIDERS.join(', ')}` }, 400);
    }
    const account = c.req.query('account') || undefined;
    const extra: SQL[] = [];
    if (providerRaw) {
      extra.push(
        sql`${messages.accountEmail} IN (SELECT ${accounts.email} FROM ${accounts} WHERE ${accounts.provider} = ${providerRaw})`,
      );
    }
    if (account) extra.push(sql`${messages.accountEmail} = ${account}`);
    const extraWhere = extra.length > 0 ? sql.join(extra, sql` AND `) : undefined;
    let where = label ? sql`${messages.labelIds} @> ARRAY[${label}]::text[]` : undefined;
    if (extraWhere) where = where ? sql`${where} AND ${extraWhere}` : extraWhere;
    // search (user, 2026-11-10): ?q= turns this endpoint into a mirror
    // search. every word must hit at least one field (subject, sender
    // name/address, recipients, snippet, or the cached body text --
    // bodies exist only for messages already opened, which the shell
    // says out loud). folder is ignored in search mode: like gmail,
    // search spans all folders EXCEPT spam. trashed mail stays
    // searchable on purpose (2026-12-02: 758 of 759 rows from one
    // openai marketing sender sit in TRASH, so excluding it made a
    // sender search return 0 while the mirror held the mail -- the
    // user trashes marketing mail by the hundred and still needs to
    // find it). spam stays out: it is junk, not mail he deleted.
    // substring match
    // via strpos on lowered columns -- no LIKE pattern, so user input
    // needs no escaping.
    const query = (c.req.query('q') ?? '').trim();
    const words = query.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6);
    if (words.length > 0) {
      const perWord = words.map(
        (w) => sql`(strpos(lower(${messages.subject}), ${w}) > 0
          OR strpos(lower(${messages.fromName}), ${w}) > 0
          OR strpos(lower(${messages.fromAddr}), ${w}) > 0
          OR strpos(lower(${messages.toAddr}), ${w}) > 0
          OR strpos(lower(${messages.snippet}), ${w}) > 0
          OR strpos(lower(coalesce(${messages.bodyText}, '')), ${w}) > 0)`,
      );
      const match = perWord.length === 1 ? perWord[0] : sql.join(perWord, sql` AND `);
      const searchWhere = sql`(${match}) AND NOT (${messages.labelIds} @> ARRAY['SPAM']::text[])`;
      where = extraWhere ? sql`${searchWhere} AND ${extraWhere}` : searchWhere;
    }
    // stacks (gmail conversation view) need more rows than the page shows:
    // one stack can hold many messages. scan a bounded window, group it,
    // then hand back `limit` stacks; `merged` keeps its old flat meaning.
    // load-more paging (user, 2026-11-10): `offset` walks the stack list;
    // the scan window grows with the page depth -- 4 rows per stack of
    // headroom (the mirror measures ~1.2 messages per thread) -- capped
    // at 20000 rows so a deep page cannot make the free-tier box swallow
    // the whole table. stackTotal counts the groups inside the window.
    const scanLimit = Math.min(20000, Math.max(1000, (offset + limit) * 4));
    const scan = await db
      .select()
      .from(messages)
      .where(where)
      .orderBy(desc(messages.internalDate))
      .limit(scanLimit);
    const rows = scan.slice(offset, offset + limit);
    const rowShape = (r: (typeof scan)[number]) => ({
      id: r.gmailId,
      account: r.accountEmail,
      thread: r.threadId,
      subject: r.subject,
      from: [{ name: r.fromName, email: r.fromAddr }],
      date: r.internalDate > 0 ? new Date(r.internalDate).toISOString() : null,
      flags: flagsFromLabels(r.labelIds),
      hasAttachment: r.hasAttachment,
      snippet: r.snippet,
    });
    const groups = new Map<string, (typeof scan)[number][]>();
    for (const r of scan) {
      const key = `${r.accountEmail}:${r.threadId}`;
      const g = groups.get(key);
      if (g) g.push(r);
      else groups.set(key, [r]);
    }
    const stacks = [...groups.values()].slice(offset, offset + limit).map((g) => {
      const latest = g[0] as (typeof scan)[number];
      const seen = new Set<string>();
      const participants: { name: string | null; email: string }[] = [];
      for (const r of [...g].reverse()) {
        if (!seen.has(r.fromAddr)) {
          seen.add(r.fromAddr);
          participants.push({ name: r.fromName, email: r.fromAddr });
        }
      }
      return {
        thread: latest.threadId,
        account: latest.accountEmail,
        count: g.length,
        ids: g.map((r) => r.gmailId),
        subject: latest.subject,
        participants,
        unread: g.some((r) => r.labelIds.includes('UNREAD')),
        starred: g.some((r) => r.labelIds.includes('STARRED')),
        hasAttachment: g.some((r) => r.hasAttachment),
        date: latest.internalDate > 0 ? new Date(latest.internalDate).toISOString() : null,
        snippet: latest.snippet,
        latest: rowShape(latest),
      };
    });
    const accts = await db.query.accounts.findMany();
    const failures = accts
      .filter((a) => a.lastSyncError && !isNeverSeededError(a.lastSyncError))
      .map((a) => ({ account: a.email, error: a.lastSyncError as string }));
    return c.json({
      merged: rows.map(rowShape),
      stacks,
      stackTotal: groups.size,
      offset,
      hasMore: groups.size > offset + stacks.length,
      failures,
      total: rows.length,
      folder: folderRaw,
      provider: providerRaw ?? null,
      account: account ?? null,
      query: words.length > 0 ? query : null,
      accounts: accts.length,
      engines: { gmail: 'gmail-sync', outlook: 'graph-delta', proton: 'proton-ingest', yahoo: 'yahoo-imap' },
      scope: 'all',
    });
  });

  /** one conversation, gmail-style: every message of the thread in the
   *  mirror, oldest first, bodies included (db cache, fetch-on-miss per
   *  message -- the same path /api/message uses). */
  authed.get('/api/thread', async (c) => {
    const account = c.req.query('account');
    const thread = c.req.query('thread');
    if (!account || !thread) return c.json({ ok: false, error: 'account and thread are required' }, 400);
    const known = await db.query.accounts.findFirst({ where: eq(accounts.email, account) });
    if (!known) return c.json({ ok: false, error: `unknown account "${account}"` }, 400);
    const rows = await db
      .select()
      .from(messages)
      .where(sql`${messages.accountEmail} = ${account} AND ${messages.threadId} = ${thread}`)
      .orderBy(asc(messages.internalDate));
    if (rows.length === 0) return c.json({ ok: false, error: `no messages of thread ${thread} in the mirror` }, 404);
    try {
      const full = [];
      for (const r of rows) {
        const row = await sync.getMessageBody(account, r.gmailId);
        full.push({
          account: row.accountEmail,
          id: row.gmailId,
          thread: row.threadId,
          subject: row.subject,
          from: [{ name: row.fromName, email: row.fromAddr }],
          to: row.toAddr,
          date: row.internalDate > 0 ? new Date(row.internalDate).toISOString() : null,
          flags: flagsFromLabels(row.labelIds),
          labels: row.labelIds,
          snippet: row.snippet,
          hasAttachment: row.hasAttachment,
          text: row.bodyText,
          html: row.bodyHtml,
        });
      }
      return c.json({
        ok: true,
        account,
        thread,
        subject: rows[rows.length - 1]?.subject ?? null,
        count: full.length,
        messages: full,
      });
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      return c.json({ ok: false, error: detail }, 502);
    }
  });

  authed.get('/api/message', async (c) => {
    const account = c.req.query('account');
    const id = c.req.query('id');
    if (!account || !id) return c.json({ ok: false, error: 'account and id are required' }, 400);
    const known = await db.query.accounts.findFirst({ where: eq(accounts.email, account) });
    if (!known) {
      const all = await db.query.accounts.findMany();
      return c.json(
        { ok: false, error: `unknown account "${account}" (enrolled: ${all.map((a) => a.email).join(', ') || 'none'})` },
        400,
      );
    }
    try {
      const row = await sync.getMessageBody(account, id);
      return c.json({
        ok: true,
        account: row.accountEmail,
        id: row.gmailId,
        thread: row.threadId,
        subject: row.subject,
        from: [{ name: row.fromName, email: row.fromAddr }],
        to: row.toAddr,
        date: row.internalDate > 0 ? new Date(row.internalDate).toISOString() : null,
        flags: flagsFromLabels(row.labelIds),
        labels: row.labelIds,
        snippet: row.snippet,
        hasAttachment: row.hasAttachment,
        text: row.bodyText,
        html: row.bodyHtml,
      });
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      return c.json({ ok: false, error: detail }, 502);
    }
  });

  /** the write endpoints share two guards: the account must be enrolled
   *  (same answer /api/message gives), and a gmail failure surfaces as
   *  gmail's own status + message -- a write NEVER reports a quiet ok. */
  async function unknownAccount(c: Context, account: string) {
    const known = await db.query.accounts.findFirst({ where: eq(accounts.email, account) });
    if (known) return null;
    const all = await db.query.accounts.findMany();
    return c.json(
      { ok: false, error: `unknown account "${account}" (enrolled: ${all.map((a) => a.email).join(', ') || 'none'})` },
      400,
    );
  }

  function writeFailure(c: Context, e: unknown) {
    const detail = e instanceof Error ? e.message : String(e);
    if (e instanceof GmailApiError) {
      return c.json({ ok: false, error: detail, gmailStatus: e.status }, e.status as 400);
    }
    if (e instanceof GraphApiError) {
      return c.json({ ok: false, error: detail, graphStatus: e.status }, e.status as 400);
    }
    return c.json({ ok: false, error: detail }, 502);
  }

  function stringList(value: unknown): string[] | null {
    if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) return null;
    return value as string[];
  }

  authed.post('/api/send', async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      account?: unknown;
      to?: unknown;
      cc?: unknown;
      bcc?: unknown;
      subject?: unknown;
      body?: unknown;
      threadId?: unknown;
      inReplyToMessageId?: unknown;
    } | null;
    if (!body) return c.json({ ok: false, error: 'request body must be JSON' }, 400);
    const account = typeof body.account === 'string' ? body.account : '';
    const to = typeof body.to === 'string' ? body.to : '';
    const subject = typeof body.subject === 'string' ? body.subject : '';
    const text = typeof body.body === 'string' ? body.body : null;
    if (!account) return c.json({ ok: false, error: 'account is required' }, 400);
    if (!to.trim()) return c.json({ ok: false, error: 'to is required' }, 400);
    if (text === null) return c.json({ ok: false, error: 'body is required (a string, possibly empty)' }, 400);
    for (const [name, v] of [['cc', body.cc], ['bcc', body.bcc], ['threadId', body.threadId], ['inReplyToMessageId', body.inReplyToMessageId]] as const) {
      if (v !== undefined && typeof v !== 'string') return c.json({ ok: false, error: `${name} must be a string` }, 400);
    }
    const badAccount = await unknownAccount(c, account);
    if (badAccount) return badAccount;
    const acct = await db.query.accounts.findFirst({ where: eq(accounts.email, account) });
    if (acct?.provider === 'outlook') {
      try {
        await sync.sendOutlookMessage(account, {
          to,
          cc: body.cc as string | undefined,
          subject,
          body: text,
          inReplyToMessageId: body.inReplyToMessageId as string | undefined,
        });
        return c.json({ ok: true, account, id: null, threadId: (body.threadId as string | undefined) ?? null });
      } catch (e) {
        return writeFailure(c, e);
      }
    }
    let raw: string;
    try {
      raw = buildRawMessage({
        to,
        cc: body.cc as string | undefined,
        bcc: body.bcc as string | undefined,
        subject,
        body: text,
        inReplyToMessageId: body.inReplyToMessageId as string | undefined,
      });
    } catch (e) {
      return c.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 400);
    }
    try {
      const sent = await sync.sendMessage(account, raw, body.threadId as string | undefined);
      return c.json({ ok: true, account, id: sent.id, threadId: sent.threadId, labelIds: sent.labelIds });
    } catch (e) {
      return writeFailure(c, e);
    }
  });

  authed.post('/api/modify', async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      account?: unknown;
      ids?: unknown;
      addLabelIds?: unknown;
      removeLabelIds?: unknown;
    } | null;
    if (!body) return c.json({ ok: false, error: 'request body must be JSON' }, 400);
    const account = typeof body.account === 'string' ? body.account : '';
    if (!account) return c.json({ ok: false, error: 'account is required' }, 400);
    const ids = stringList(body.ids);
    if (!ids || ids.length === 0) return c.json({ ok: false, error: 'ids must be a non-empty array of gmail message ids' }, 400);
    const addLabelIds = body.addLabelIds === undefined ? [] : stringList(body.addLabelIds);
    const removeLabelIds = body.removeLabelIds === undefined ? [] : stringList(body.removeLabelIds);
    if (!addLabelIds || !removeLabelIds) {
      return c.json({ ok: false, error: 'addLabelIds / removeLabelIds must be arrays of label id strings' }, 400);
    }
    if (addLabelIds.length === 0 && removeLabelIds.length === 0) {
      return c.json({ ok: false, error: 'nothing to modify: give addLabelIds and/or removeLabelIds' }, 400);
    }
    const badAccount = await unknownAccount(c, account);
    if (badAccount) return badAccount;
    try {
      await sync.modifyMessages(account, ids, addLabelIds, removeLabelIds);
      return c.json({ ok: true, account, modified: ids.length, addLabelIds, removeLabelIds });
    } catch (e) {
      return writeFailure(c, e);
    }
  });

  authed.post('/api/trash', async (c) => {
    const body = (await c.req.json().catch(() => null)) as { account?: unknown; ids?: unknown } | null;
    if (!body) return c.json({ ok: false, error: 'request body must be JSON' }, 400);
    const account = typeof body.account === 'string' ? body.account : '';
    if (!account) return c.json({ ok: false, error: 'account is required' }, 400);
    const ids = stringList(body.ids);
    if (!ids || ids.length === 0) return c.json({ ok: false, error: 'ids must be a non-empty array of gmail message ids' }, 400);
    const badAccount = await unknownAccount(c, account);
    if (badAccount) return badAccount;
    try {
      const idMap = await sync.trashMessages(account, ids);
      return c.json({ ok: true, account, trashed: ids.length, idMap });
    } catch (e) {
      return writeFailure(c, e);
    }
  });

  authed.post('/api/untrash', async (c) => {
    const body = (await c.req.json().catch(() => null)) as { account?: unknown; ids?: unknown } | null;
    if (!body) return c.json({ ok: false, error: 'request body must be JSON' }, 400);
    const account = typeof body.account === 'string' ? body.account : '';
    if (!account) return c.json({ ok: false, error: 'account is required' }, 400);
    const ids = stringList(body.ids);
    if (!ids || ids.length === 0) return c.json({ ok: false, error: 'ids must be a non-empty array of gmail message ids' }, 400);
    const badAccount = await unknownAccount(c, account);
    if (badAccount) return badAccount;
    try {
      await sync.untrashMessages(account, ids);
      return c.json({ ok: true, account, untrashed: ids.length });
    } catch (e) {
      return writeFailure(c, e);
    }
  });

  /** unsubscribe one message from its sender's list. the dispatcher
   *  (src/unsubscribe.ts) tries, in order: the List-Unsubscribe
   *  one-click POST (RFC 8058, header fresh-fetched from gmail),
   *  a mailto: unsubscribe mail via the engine's send path, an
   *  unsubscribe link in the body, a per-sender ESP flow -- and when
   *  nothing works it answers 422 naming the sender and every step
   *  tried, never a quiet ok. gmail-only: outlook, proton and yahoo
   *  have no List-Unsubscribe flow in this build, and the route says
   *  so loudly instead of calling gmail for a foreign message id. */
  authed.post('/api/unsubscribe', async (c) => {
    const body = (await c.req.json().catch(() => null)) as { account?: unknown; id?: unknown } | null;
    if (!body) return c.json({ ok: false, error: 'request body must be JSON' }, 400);
    const account = typeof body.account === 'string' ? body.account : '';
    const id = typeof body.id === 'string' ? body.id : '';
    if (!account) return c.json({ ok: false, error: 'account is required' }, 400);
    if (!id) return c.json({ ok: false, error: 'id is required (a gmail message id)' }, 400);
    const badAccount = await unknownAccount(c, account);
    if (badAccount) return badAccount;
    const acct = await db.query.accounts.findFirst({ where: eq(accounts.email, account) });
    if (acct?.provider !== 'gmail') {
      return c.json(
        { ok: false, error: `unsubscribe works on gmail accounts only -- "${account}" is enrolled as ${acct?.provider ?? 'unknown'}; outlook, proton and yahoo have no List-Unsubscribe flow in this build` },
        400,
      );
    }
    try {
      const out = await unsubscribeMessage(
        {
          getMessageFull: (a, i) => sync.fetchMessageFull(a, i),
          send: (a, raw) => sync.sendMessage(a, raw),
        },
        account,
        id,
      );
      return c.json({ ok: true, account, id, sender: out.sender, method: out.method, detail: out.detail });
    } catch (e) {
      if (e instanceof UnsubscribeError) return c.json({ ok: false, error: e.message }, 422);
      return writeFailure(c, e);
    }
  });

  authed.post('/api/sync', async (c) => {
    let email: string | undefined;
    try {
      const body = (await c.req.json().catch(() => ({}))) as { email?: string };
      email = body.email;
    } catch {
      email = undefined;
    }
    if (email) {
      const known = await db.query.accounts.findFirst({ where: eq(accounts.email, email) });
      if (!known) return c.json({ ok: false, error: `unknown account "${email}"` }, 400);
      void sync.syncAccount(email, 'manual');
      return c.json({ ok: true, accepted: email }, 202);
    }
    void sync.sweep('manual');
    return c.json({ ok: true, accepted: 'all accounts' }, 202);
  });

  /** proton ingest: the laptop's proton-cli already decrypted these
   *  messages -- the engine only validates, maps and stores them.
   *  same bearer gate as every other /api/* route (the authed app),
   *  same loud-400 rule as the other POST routes: a malformed batch
   *  names its exact problem and stores nothing. */
  authed.post('/api/proton/ingest', async (c) => {
    const raw = (await c.req.json().catch(() => null)) as unknown;
    let parsed;
    try {
      parsed = validateProtonIngestBody(raw);
    } catch (e) {
      return c.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 400);
    }
    try {
      const out = await sync.ingestProton(parsed.account, parsed.messages.map(toProtonRow));
      return c.json({ ok: true, account: parsed.account, received: out.received, inserted: out.inserted, duplicates: out.duplicates });
    } catch (e) {
      if (e instanceof ProtonProviderConflictError) return c.json({ ok: false, error: e.message }, 400);
      const detail = e instanceof Error ? e.message : String(e);
      console.error(`[proton] ingest for ${parsed.account} failed: ${detail}`);
      return c.json({ ok: false, error: detail }, 502);
    }
  });

  /** proton seed: pre-create proton account + sync_state rows before
   *  the first ingest lands (ingest auto-creates them anyway -- this
   *  is the explicit, checkable step). idempotent: re-seeding an
   *  existing proton row reports it under `existing`, never errors. */
  authed.post('/api/proton/seed', async (c) => {
    const raw = (await c.req.json().catch(() => null)) as unknown;
    let emails: string[];
    try {
      emails = validateProtonSeedBody(raw);
    } catch (e) {
      return c.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 400);
    }
    try {
      const out = await sync.ensureProtonAccounts(emails);
      return c.json({ ok: true, seeded: out.created.length, existing: out.existing.length, created: out.created, existingAccounts: out.existing });
    } catch (e) {
      if (e instanceof ProtonProviderConflictError) return c.json({ ok: false, error: e.message }, 400);
      const detail = e instanceof Error ? e.message : String(e);
      console.error(`[proton] seed failed: ${detail}`);
      return c.json({ ok: false, error: detail }, 502);
    }
  });

  /** proton sidecar sync: run the proton reader now. 202 accepted,
   *  like POST /api/sync -- the run happens in the background and
   *  its outcome lands in sync_state + accounts.lastSyncError, which
   *  is what the shell's failing-accounts list reads. The 202 is
   *  load-bearing for the cron-job.org trigger: a sync that needs
   *  human verification must NOT read as an HTTP failure, or the job
   *  auto-disables after 26 failed runs. A bad request (unknown
   *  account, non-proton account, no sidecar) is still a loud 4xx,
   *  because that is a configuration error, not a sync outcome. */
  authed.post('/api/proton/sync', async (c) => {
    if (!proton) {
      return c.json(
        { ok: false, error: 'proton sidecar is not configured in this engine build -- no proton sync can run' },
        503,
      );
    }
    let email: string | undefined;
    try {
      const body = (await c.req.json().catch(() => ({}))) as { email?: unknown };
      email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : undefined;
    } catch {
      email = undefined;
    }
    if (email) {
      const known = await db.query.accounts.findFirst({ where: eq(accounts.email, email) });
      if (!known) return c.json({ ok: false, error: `unknown account "${email}"` }, 400);
      if (known.provider !== 'proton') {
        return c.json({ ok: false, error: `account "${email}" is enrolled as ${known.provider}, not proton -- use POST /api/sync for it` }, 400);
      }
      void proton.syncAccount(email).catch((e: unknown) => {
        console.error(`[proton] background sync for ${email} threw: ${e instanceof Error ? e.message : String(e)}`);
      });
      return c.json({ ok: true, accepted: email }, 202);
    }
    void proton.syncAll().catch((e: unknown) => {
      console.error(`[proton] background sync-all threw: ${e instanceof Error ? e.message : String(e)}`);
    });
    return c.json({ ok: true, accepted: 'all proton accounts' }, 202);
  });

  /** proton session store: save one account's proton-cli session JSON
   *  (encrypted at rest). The session comes from a working proton-cli
   *  login -- the laptop's session file, or a qr login -- and is the
   *  only credential the sidecar ever needs: no password is stored,
   *  anywhere, ever. Re-seeding replaces the stored session. */
  authed.post('/api/proton/sessions', async (c) => {
    if (!proton) {
      return c.json(
        { ok: false, error: 'proton sidecar is not configured in this engine build -- no session can be stored' },
        503,
      );
    }
    const raw = (await c.req.json().catch(() => null)) as unknown;
    let parsed;
    try {
      parsed = validateProtonSessionBody(raw);
    } catch (e) {
      return c.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 400);
    }
    try {
      await sync.ensureProtonAccounts([parsed.account]);
      await proton.saveSession(parsed.account, parsed.sessionJson);
      return c.json({ ok: true, account: parsed.account, stored: true });
    } catch (e) {
      if (e instanceof ProtonProviderConflictError) return c.json({ ok: false, error: e.message }, 400);
      const detail = e instanceof Error ? e.message : String(e);
      console.error(`[proton] session store for ${parsed.account} failed: ${detail}`);
      return c.json({ ok: false, error: detail }, 502);
    }
  });

  /** yahoo seed: pre-create yahoo account + sync_state rows before
   *  the app password lands (credentials refuse an unseeded account
   *  -- the seed is the explicit, checkable enrollment step).
   *  idempotent: re-seeding an existing yahoo row reports it under
   *  `existing`, never errors. */
  authed.post('/api/yahoo/seed', async (c) => {
    const raw = (await c.req.json().catch(() => null)) as unknown;
    let emails: string[];
    try {
      emails = validateYahooSeedBody(raw);
    } catch (e) {
      return c.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 400);
    }
    try {
      const out = await sync.ensureYahooAccounts(emails);
      return c.json({ ok: true, seeded: out.created.length, existing: out.existing.length, created: out.created, existingAccounts: out.existing });
    } catch (e) {
      if (e instanceof YahooProviderConflictError) return c.json({ ok: false, error: e.message }, 400);
      const detail = e instanceof Error ? e.message : String(e);
      console.error(`[yahoo] seed failed: ${detail}`);
      return c.json({ ok: false, error: detail }, 502);
    }
  });

  /** yahoo credentials store: save one account's yahoo app-specific
   *  password (encrypted at rest). The password is created at
   *  login.yahoo.com/account/security (2FA must be on) and is the
   *  only credential the IMAP reader ever needs. The account row
   *  must exist first (POST /api/yahoo/seed) -- unlike the proton
   *  session store, this route never auto-creates the account, so a
   *  typo'd address fails here instead of enrolling a phantom
   *  mailbox. Re-seeding replaces the stored password and keeps the
   *  sync cursor. */
  authed.post('/api/yahoo/credentials', async (c) => {
    if (!yahoo) {
      return c.json(
        { ok: false, error: 'yahoo reader is not configured in this engine build -- no credentials can be stored' },
        503,
      );
    }
    const raw = (await c.req.json().catch(() => null)) as unknown;
    let parsed;
    try {
      parsed = validateYahooCredentialsBody(raw);
    } catch (e) {
      return c.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 400);
    }
    try {
      const known = await db.query.accounts.findFirst({ where: eq(accounts.email, parsed.account) });
      if (!known) {
        return c.json(
          { ok: false, error: `account "${parsed.account}" is not enrolled -- seed it first with POST /api/yahoo/seed` },
          400,
        );
      }
      if (known.provider !== 'yahoo') {
        return c.json(
          { ok: false, error: `account "${parsed.account}" is enrolled as ${known.provider}, not yahoo -- yahoo credentials refuse to attach to a ${known.provider} mailbox` },
          400,
        );
      }
      await yahoo.saveCredentials(parsed.account, parsed.appPassword);
      return c.json({ ok: true, account: parsed.account, stored: true });
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      console.error(`[yahoo] credentials store for ${parsed.account} failed: ${detail}`);
      return c.json({ ok: false, error: detail }, 502);
    }
  });

  /** yahoo IMAP sync: run the yahoo reader now. 202 accepted, like
   *  POST /api/sync -- the run happens in the background and its
   *  outcome lands in sync_state + accounts.lastSyncError, which is
   *  what the shell's failing-accounts list reads. The 202 is
   *  load-bearing for the cron-job.org trigger: a sync that fails
   *  (dead app password, yahoo-side outage) must NOT read as an HTTP
   *  failure, or the job auto-disables after 26 failed runs. A bad
   *  request (unknown account, non-yahoo account, no reader) is
   *  still a loud 4xx, because that is a configuration error, not a
   *  sync outcome. */
  authed.post('/api/yahoo/sync', async (c) => {
    if (!yahoo) {
      return c.json(
        { ok: false, error: 'yahoo reader is not configured in this engine build -- no yahoo sync can run' },
        503,
      );
    }
    let email: string | undefined;
    try {
      const body = (await c.req.json().catch(() => ({}))) as { email?: unknown };
      email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : undefined;
    } catch {
      email = undefined;
    }
    if (email) {
      const known = await db.query.accounts.findFirst({ where: eq(accounts.email, email) });
      if (!known) return c.json({ ok: false, error: `unknown account "${email}"` }, 400);
      if (known.provider !== 'yahoo') {
        return c.json({ ok: false, error: `account "${email}" is enrolled as ${known.provider}, not yahoo -- use POST /api/sync for it` }, 400);
      }
      void yahoo.syncAccount(email).catch((e: unknown) => {
        console.error(`[yahoo] background sync for ${email} threw: ${e instanceof Error ? e.message : String(e)}`);
      });
      return c.json({ ok: true, accepted: email }, 202);
    }
    void yahoo.syncAll().catch((e: unknown) => {
      console.error(`[yahoo] background sync-all threw: ${e instanceof Error ? e.message : String(e)}`);
    });
    return c.json({ ok: true, accepted: 'all yahoo accounts' }, 202);
  });

  /** outlook import (device-code flow, 2026-12-03): the browser flow
   *  cannot consent against the engine's azure app (never provisioned
   *  for personal accounts -- AADSTS700016), so the shell runs a
   *  device-code flow against the microsoft-owned public client and
   *  hands the minted refresh token here. same bearer gate as every
   *  other /api/* route; the token is encrypted at rest exactly like
   *  the /oauth/ms/callback grant, msClientId is stored so refresh
   *  keeps answering to the client that minted the token, and the
   *  first sync starts in the background. idempotent: re-importing
   *  an enrolled address replaces its grant, never errors. */
  authed.post('/api/outlook/import', async (c) => {
    const body = (await c.req.json().catch(() => null)) as { email?: unknown; refreshToken?: unknown; msClientId?: unknown } | null;
    if (!body) return c.json({ ok: false, error: 'request body must be JSON' }, 400);
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const refreshToken = typeof body.refreshToken === 'string' ? body.refreshToken : '';
    const msClientId = typeof body.msClientId === 'string' ? body.msClientId.trim() : '';
    if (!email || !email.includes('@')) return c.json({ ok: false, error: 'email is required (a mailbox address)' }, 400);
    if (!refreshToken) return c.json({ ok: false, error: 'refreshToken is required' }, 400);
    if (!msClientId) return c.json({ ok: false, error: 'msClientId is required (the public client that minted the token)' }, 400);
    try {
      await db
        .insert(accounts)
        .values({ email, provider: 'outlook', msClientId, refreshTokenEnc: encryptToken(refreshToken, cfg.tokenEncryptionKey), historyId: null, deltaLink: null })
        .onConflictDoUpdate({
          target: accounts.email,
          set: { provider: 'outlook', msClientId, refreshTokenEnc: encryptToken(refreshToken, cfg.tokenEncryptionKey), deltaLink: null, updatedAt: new Date() },
        });
      void sync.syncAccount(email, 'import');
      return c.json({ ok: true, email });
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      console.error(`[outlook] import for ${email} failed: ${detail}`);
      return c.json({ ok: false, error: detail }, 502);
    }
  });

  authed.get('/api/instant/status', (c) => {
    if (!instant) return c.json({ ok: false, error: 'instant mail is not configured in this engine build' }, 503);
    return c.json({ ok: true, instant: instant.status() });
  });

  authed.get('/metrics', (c) => {
    return c.text(renderMetrics(), 200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' });
  });

  /**
   * agent API keys (migration 0006). these live under the same bearer
   * gate as every other /api/* route -- only the shell (shared secret)
   * calls them; the shell's /api/v1/* routes are the public face, and
   * the dashboard's /api/admin/apikeys routes are the management
   * face. the raw secret is returned once by POST and never stored or
   * logged; verify takes a SHA-256 hash, so the raw key never reaches
   * the engine at all.
   */
  authed.post('/api/apikeys/verify', async (c) => {
    const body = (await c.req.json().catch(() => null)) as { keyHash?: unknown; path?: unknown; method?: unknown } | null;
    if (!body || typeof body.keyHash !== 'string' || !/^[0-9a-f]{64}$/.test(body.keyHash)) {
      return c.json({ ok: false, error: 'keyHash must be a sha256 hex string' }, 400);
    }
    const path = typeof body.path === 'string' ? body.path : '';
    const method = typeof body.method === 'string' ? body.method : '';
    const v = await verifyApiKeyHash(db, body.keyHash, path, method);
    if (!v.ok) {
      return c.json(
        { ok: false, error: v.error },
        v.status,
        v.retryAfterSec ? { 'retry-after': String(v.retryAfterSec) } : undefined,
      );
    }
    return c.json({ ok: true, keyId: v.key.keyId, scopes: v.key.scopes });
  });

  authed.post('/api/apikeys', async (c) => {
    const body = (await c.req.json().catch(() => null)) as { name?: unknown; scopes?: unknown; expiresAt?: unknown; createdBy?: unknown } | null;
    if (!body) return c.json({ ok: false, error: 'request body must be JSON' }, 400);
    const name = typeof body.name === 'string' ? body.name : '';
    const createdBy = typeof body.createdBy === 'string' ? body.createdBy : '';
    let expiresAt: Date | null = null;
    if (body.expiresAt !== undefined && body.expiresAt !== null) {
      if (typeof body.expiresAt !== 'string') {
        return c.json({ ok: false, error: 'expiresAt must be an ISO date string or null' }, 400);
      }
      const d = new Date(body.expiresAt);
      if (Number.isNaN(d.getTime())) return c.json({ ok: false, error: 'expiresAt is not a valid date' }, 400);
      if (d.getTime() <= Date.now()) return c.json({ ok: false, error: 'expiresAt must be in the future' }, 400);
      expiresAt = d;
    }
    try {
      const created = await createApiKey(db, { name, scopes: body.scopes, expiresAt, createdBy });
      return c.json(
        { ok: true, keyId: created.keyId, key: created.raw, scopes: created.scopes, expiresAt: created.expiresAt?.toISOString() ?? null },
        201,
      );
    } catch (e) {
      return c.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 400);
    }
  });

  authed.get('/api/apikeys', async (c) => {
    const rows = await db.query.apiKeys.findMany({ orderBy: (t, { desc }) => [desc(t.createdAt)] });
    return c.json({
      keys: rows.map((r) => ({
        keyId: r.keyId,
        name: r.name,
        scopes: r.scopes,
        createdBy: r.createdBy,
        createdAt: r.createdAt.toISOString(),
        expiresAt: r.expiresAt?.toISOString() ?? null,
        lastUsedAt: r.lastUsedAt?.toISOString() ?? null,
        revokedAt: r.revokedAt?.toISOString() ?? null,
      })),
    });
  });

  authed.post('/api/apikeys/:keyId/revoke', async (c) => {
    const keyId = c.req.param('keyId');
    const now = new Date();
    const rows = await db
      .update(apiKeys)
      .set({ revokedAt: now })
      .where(eq(apiKeys.keyId, keyId))
      .returning({ keyId: apiKeys.keyId });
    if (rows.length === 0) return c.json({ ok: false, error: `unknown key "${keyId}"` }, 404);
    return c.json({ ok: true, keyId, revokedAt: now.toISOString() });
  });

  /** vault unlock approvals -- the SHELL half, behind requireAuth
   *  (the shell proxies these for the signed-in operator). no
   *  response here ever carries ciphertext: list/get return the
   *  public view, and approve returns the public view of the
   *  approved request -- the blob itself only ever leaves through
   *  the device's one-time fetch. */
  authed.get('/api/vault/unlock-requests', async (c) => {
    const requests = await listVaultUnlockRequests(vault);
    return c.json({ ok: true, requests });
  });

  authed.get('/api/vault/unlock-requests/:sid', async (c) => {
    const got = await getVaultUnlockRequest(vault, c.req.param('sid'));
    if (got.status === 200) return c.json({ ok: true, request: got.value });
    return c.json({ error: got.error, fix: got.fix }, got.status);
  });

  /** approve: stores the operator's ciphertext (master password
   *  RSA-OAEP-encrypted in-browser to the request's public key)
   *  and flips pending -> approved. approvedBy is the signed-in
   *  shell user's email, passed by the proxying shell, and is
   *  required so the audit row names who approved. */
  authed.post('/api/vault/unlock-requests/:sid/ciphertext', async (c) => {
    const body = (await c.req.json().catch(() => null)) as unknown;
    const v = validateCiphertextBody(body);
    if (!v.ok) return c.json({ error: v.error, fix: v.fix }, 400);
    const approved = await approveVaultUnlockRequest(vault, c.req.param('sid'), v.ciphertext, v.approvedBy);
    if (approved.status === 200) return c.json({ ok: true, request: approved.value });
    return c.json({ error: approved.error, fix: approved.fix }, approved.status);
  });

  authed.post('/api/vault/unlock-requests/:sid/deny', async (c) => {
    // the shell relay sends { approvedBy } (the signed-in operator's
    // email); the route reads it so the row records who denied, like
    // approve does. a missing body still denies (older callers sent
    // none) -- the row just records approvedBy null.
    const body = (await c.req.json().catch(() => null)) as unknown;
    const v = validateDenyBody(body);
    if (!v.ok) return c.json({ error: v.error, fix: v.fix }, 400);
    const denied = await denyVaultUnlockRequest(vault, c.req.param('sid'), v.approvedBy);
    if (denied.status === 200) return c.json({ ok: true, request: denied.value });
    return c.json({ error: denied.error, fix: denied.fix }, denied.status);
  });

  authed.get('/api/vault/status', async (c) => {
    const counts = await vaultUnlockStatusCounts(vault);
    return c.json(counts);
  });

  /** vault login approvals -- the SHELL half, behind requireAuth,
   *  same shapes as unlock: no response here ever carries
   *  ciphertext (approve returns the public view of the approved
   *  request); the blob only ever leaves through the device's
   *  one-time fetch. the list rows carry the target email, which
   *  the shell shows with a LOGIN badge. */
  authed.get('/api/vault/login-requests', async (c) => {
    const requests = await listVaultLoginRequests(vaultLogin);
    return c.json({ ok: true, requests });
  });

  authed.get('/api/vault/login-requests/:sid', async (c) => {
    const got = await getVaultLoginRequest(vaultLogin, c.req.param('sid'));
    if (got.status === 200) return c.json({ ok: true, request: got.value });
    return c.json({ error: got.error, fix: got.fix }, got.status);
  });

  /** approve: stores the operator's ciphertext ({"pw", "totp"}
   *  RSA-OAEP-encrypted in-browser to the request's public key)
   *  and flips pending -> approved. approvedBy is the signed-in
   *  shell user's email, passed by the proxying shell, and is
   *  required so the audit row names who approved. */
  authed.post('/api/vault/login-requests/:sid/ciphertext', async (c) => {
    const body = (await c.req.json().catch(() => null)) as unknown;
    const v = validateCiphertextBody(body);
    if (!v.ok) return c.json({ error: v.error, fix: v.fix }, 400);
    const approved = await approveVaultLoginRequest(vaultLogin, c.req.param('sid'), v.ciphertext, v.approvedBy);
    if (approved.status === 200) return c.json({ ok: true, request: approved.value });
    return c.json({ error: approved.error, fix: approved.fix }, approved.status);
  });

  authed.post('/api/vault/login-requests/:sid/deny', async (c) => {
    // same shape as the unlock deny: the shell relay sends
    // { approvedBy }; a missing body still denies, the row just
    // records approvedBy null.
    const body = (await c.req.json().catch(() => null)) as unknown;
    const v = validateDenyBody(body);
    if (!v.ok) return c.json({ error: v.error, fix: v.fix }, 400);
    const denied = await denyVaultLoginRequest(vaultLogin, c.req.param('sid'), v.approvedBy);
    if (denied.status === 200) return c.json({ ok: true, request: denied.value });
    return c.json({ error: denied.error, fix: denied.fix }, denied.status);
  });

  authed.get('/api/vault/login-status', async (c) => {
    const counts = await vaultLoginStatusCounts(vaultLogin);
    return c.json(counts);
  });

  app.route('/', vaultDevice);
  app.route('/', authed);

  app.notFound((c) =>
    c.json(
      {
        error: 'no such route',
        routes: ['GET /health', 'GET /enroll', 'GET /oauth/callback', 'POST /pubsub', 'POST /outlook-webhook', 'GET /api/accounts', 'GET /api/instant/status', 'GET /api/mail', 'GET /api/message', 'GET /api/thread', 'GET /enroll/microsoft', 'GET /oauth/ms/callback', 'POST /api/send', 'POST /api/modify', 'POST /api/trash', 'POST /api/untrash', 'POST /api/unsubscribe', 'POST /api/sync', 'POST /api/proton/ingest', 'POST /api/proton/seed', 'POST /api/proton/sync', 'POST /api/proton/sessions', 'POST /api/yahoo/seed', 'POST /api/yahoo/credentials', 'POST /api/yahoo/sync', 'POST /api/outlook/import', 'GET /metrics', 'POST /api/apikeys/verify', 'POST /api/apikeys', 'GET /api/apikeys', 'POST /api/apikeys/:keyId/revoke', 'POST /api/vault/unlock-requests', 'GET /api/vault/unlock-requests', 'GET /api/vault/unlock-requests/:sid', 'POST /api/vault/unlock-requests/:sid/ciphertext', 'GET /api/vault/unlock-requests/:sid/ciphertext', 'POST /api/vault/unlock-requests/:sid/deny', 'GET /api/vault/status', 'POST /api/vault/login-requests', 'GET /api/vault/login-requests', 'GET /api/vault/login-requests/:sid', 'POST /api/vault/login-requests/:sid/ciphertext', 'GET /api/vault/login-requests/:sid/ciphertext', 'POST /api/vault/login-requests/:sid/deny', 'GET /api/vault/login-status'],
      },
      404,
    ),
  );

  return app;
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  const { db, pool } = createDb(cfg.databaseUrl);
  try {
    await db.execute(sql`select 1`);
  } catch (e) {
    throw new Error(
      `engine boot: DATABASE_URL does not answer (${e instanceof Error ? e.message : String(e)}). ` +
        'check the url and that the migrations in apps/engine/drizzle have been applied.',
    );
  }
  const gmail = new GmailClient(cfg, async (email) => (await loadAccountGrant(db, cfg.tokenEncryptionKey, email)).refreshToken);
  const graph = new GraphClient(
    cfg,
    async (email) => loadAccountGrant(db, cfg.tokenEncryptionKey, email),
    // microsoft rotates refresh tokens: persist the replacement the
    // moment it arrives or the stored grant dies at the next refresh.
    async (email, refreshToken) => {
      await db
        .update(accounts)
        .set({ refreshTokenEnc: encryptToken(refreshToken, cfg.tokenEncryptionKey), updatedAt: new Date() })
        .where(eq(accounts.email, email));
    },
  );
  const sync = new SyncEngine(cfg, db, gmail, graph);
  const proton = new ProtonSidecar({ cfg, db, sync });
  const yahoo = new YahooImap({ cfg, db, sync });
  const vaultStore = new DrizzleVaultUnlockStore(db);
  const vaultLoginStore = new DrizzleVaultLoginStore(db);
  const instant = createInstantManager({ cfg, db, sync, graph, proton, yahoo });
  const app = buildApp({ cfg, db, sync, graph, proton, yahoo, vaultStore, vaultLoginStore, instant });

  serve({ fetch: app.fetch, port: cfg.port }, (info) => {
    console.log(`[engine] listening on :${info.port} -- enroll accounts at /enroll`);
  });

  // catch-up sweep: heals pushes missed while the host slept (the render
  // free tier spins down) and renews watches before they lapse. the first
  // run is immediate so a cold start converges the mirror right away.
  instant.start();
  void sync.sweep('boot');
  const timer = setInterval(() => void sync.sweep('catchup'), cfg.catchupIntervalMs);
  timer.unref();

  // vault unlock + login sweep: flips pending requests past
  // expires_at to expired, so a request nobody polls still leaves
  // the pending state on its own. belt-and-braces next to the lazy
  // expiry every vault read/write already does (see
  // vault-approvals.ts / vault-login.ts) -- the tab's counts stay
  // honest either way. failures log and retry on the next tick; a
  // dead sweep must never kill the engine.
  const vaultTimer = setInterval(() => {
    void vaultStore.expirePending(new Date()).catch((e: unknown) => {
      console.error(`[vault] expiry sweep failed: ${e instanceof Error ? e.message : String(e)}`);
    });
    void vaultLoginStore.expirePending(new Date()).catch((e: unknown) => {
      console.error(`[vault-login] expiry sweep failed: ${e instanceof Error ? e.message : String(e)}`);
    });
  }, 60_000);
  vaultTimer.unref();

  const shutdown = () => {
    instant.stop();
    clearInterval(timer);
    clearInterval(vaultTimer);
    void pool.end().finally(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

// boot only when this file IS the entry point (node dist/server.js, or
// tsx src/server.ts in dev). importing buildApp from a test must not boot
// the engine, bind the port, or demand a live database.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(`[engine] fatal: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  });
}
