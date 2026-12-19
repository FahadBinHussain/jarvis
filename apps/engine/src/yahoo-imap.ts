/**
 * The yahoo reader: the engine's own Yahoo Mail sync over IMAP.
 *
 * Yahoo has no OAuth mail scopes for a self-hosted reader (they need
 * a signed Commercial Access Agreement) and its REST mail API is
 * retired, so the engine logs into imap.mail.yahoo.com with a
 * per-account app-specific password (16 chars, created at
 * login.yahoo.com/account/security -- which needs 2FA on) and reads
 * the INBOX with ImapFlow. No sidecar, no developer app, no OAuth.
 * The trigger is POST /api/yahoo/sync, fired every 10 minutes by a
 * cron-job.org job -- NOT by the engine's own sweep (syncAccount
 * still skips yahoo rows) and NOT by a vercel cron.
 *
 * One run per account:
 *   1. load the app password + cursor (last_uid, uid_validity) from
 *      yahoo_credentials, decrypting the password.
 *   2. connect, open INBOX, read UIDVALIDITY + UIDNEXT. A UIDVALIDITY
 *      change means yahoo reassigned the UIDs: loud error, cursor
 *      reset, re-list from UID 1 (the upsert on (account, gmail_id)
 *      dedupes -- note the old-validity rows stay in the mirror under
 *      their old ids, they are not deleted).
 *   3. fetch the UIDs above the cursor (cap 25/run, like the proton
 *      list limit): envelope + flags + bodyStructure in one fetch,
 *      then download the text/plain + text/html parts ImapFlow
 *      already decoded to UTF-8. A body that fails to download goes
 *      up headers-only, loudly.
 *   4. ingest through SyncEngine.ingestYahoo -- the same upsert the
 *      proton path uses, so a re-ingested message refreshes metadata
 *      and never erases a cached body. The cursor advances only after
 *      the ingest lands, so a failed run re-fetches next time.
 *   5. logout in a finally.
 *
 * Loud failures, no silent fallback (standing rule):
 * - no credentials stored -> YahooCredentialsMissingError naming the
 *   credentials endpoint. The password is seeded once per account
 *   with POST /api/yahoo/credentials.
 * - auth failure (bad app password / 2FA off / password revoked) ->
 *   loud error naming re-creation at
 *   login.yahoo.com/account/security. No retry loop.
 * - any other failure -> loud error outcome; the next cron run
 *   retries. One account's failure never stops the others.
 *
 * Rate: 500ms between message fetches, 2s between accounts -- the
 * polite human rate, kept on purpose. Yahoo caps concurrent IMAP
 * connections per IP (~5) and all accounts share one Render egress
 * IP, so syncAll is STRICTLY SEQUENTIAL: one connection at a time,
 * opened and closed per account, never pooled.
 */

import { eq } from 'drizzle-orm';
import { AuthenticationFailure, ImapFlow } from 'imapflow';
import type { EngineConfig } from './config.js';
import { decryptToken, encryptToken } from './crypto.js';
import type { Db } from './db/client.js';
import { yahooCredentials } from './db/schema.js';
import { pickTextParts, toYahooRow, type YahooFetchedMessage } from './yahoo-envelope.js';
import type { SyncEngine } from './sync.js';

export const YAHOO_IMAP_HOST = 'imap.mail.yahoo.com';
export const YAHOO_IMAP_PORT = 993;

/** fetch cap per account per run. The UID cursor converges on the
 *  rest next run. Matches the proton list limit. */
export const YAHOO_LIST_LIMIT = 25;

const BETWEEN_MESSAGES_MS = 500;
const BETWEEN_ACCOUNTS_MS = 2_000;

export interface YahooSyncResult {
  account: string;
  skipped: boolean;
  listed: number;
  inserted: number;
  duplicates: number;
  headersOnly: string[];
  /** the mailbox's UIDVALIDITY changed since the last run: the
   *  cursor was reset and the sync re-listed from UID 1. */
  validityChanged: boolean;
  /** set when the run died: the loud reason, also recorded as the
   *  account's lastSyncError. */
  error?: string;
}

/** no app password stored for this account: seed one before syncing. */
export class YahooCredentialsMissingError extends Error {
  constructor(account: string) {
    super(
      `no yahoo app password stored for ${account} -- seed one first with POST /api/yahoo/credentials ` +
        '(the 16-character app password from login.yahoo.com/account/security). refusing to sync without credentials.',
    );
    this.name = 'YahooCredentialsMissingError';
  }
}

function defaultCreateClient(email: string, appPassword: string, idle = false): ImapFlow {
  return new ImapFlow({
    host: YAHOO_IMAP_HOST,
    port: YAHOO_IMAP_PORT,
    secure: true,
    auth: { user: email, pass: appPassword },
    logger: false,
    // a short-lived sync run never idles. the instant path
    // (src/instant.ts) passes idle=true: auto-idle stays on and the
    // 'exists' event is the new-mail push.
    disableAutoIdle: !idle,
  });
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** an auth failure, whatever form it arrives in: ImapFlow throws
 *  AuthenticationFailure on a rejected LOGIN, and stamps
 *  authenticationFailed on the errors it raises for auth. Both are
 *  checked -- the flag is what a mock client sets in tests. */
function isAuthFailure(e: unknown): boolean {
  return (
    e instanceof AuthenticationFailure ||
    (typeof e === 'object' && e !== null && (e as { authenticationFailed?: unknown }).authenticationFailed === true)
  );
}

async function streamToString(stream: AsyncIterable<Buffer | string>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export interface YahooImapDeps {
  cfg: EngineConfig;
  db: Db;
  sync: SyncEngine;
  /** injected in tests: the stub records calls and answers scripted
   *  mailboxes. Production builds a real ImapFlow client. */
  createClient?: (email: string, appPassword: string) => ImapFlow;
  /** injected in tests: skip the polite delays. */
  sleep?: (ms: number) => Promise<void>;
}

export interface YahooStoredCredentials {
  appPassword: string;
  lastUid: number | null;
  uidValidity: number | null;
}

export class YahooImap {
  private readonly cfg: EngineConfig;
  private readonly db: Db;
  private readonly sync: SyncEngine;
  private readonly createClient: (email: string, appPassword: string) => ImapFlow;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly running = new Set<string>();

  constructor(deps: YahooImapDeps) {
    this.cfg = deps.cfg;
    this.db = deps.db;
    this.sync = deps.sync;
    this.createClient = deps.createClient ?? defaultCreateClient;
    this.sleep = deps.sleep ?? defaultSleep;
  }

  /** store (or replace) one account's app password, encrypted. The
   *  caller (POST /api/yahoo/credentials) ensures the yahoo account
   *  row exists first; this method only writes the password. A
   *  re-seed keeps the cursor (last_uid + uid_validity): rotating a
   *  password must not re-list the mailbox. */
  async saveCredentials(email: string, appPassword: string): Promise<void> {
    if (!appPassword || appPassword.trim() === '') {
      throw new Error(`refusing to store an empty yahoo app password for ${email}`);
    }
    const enc = encryptToken(appPassword, this.cfg.tokenEncryptionKey);
    await this.db
      .insert(yahooCredentials)
      .values({ accountEmail: email, passwordEnc: enc })
      .onConflictDoUpdate({
        target: yahooCredentials.accountEmail,
        set: { passwordEnc: enc, updatedAt: new Date() },
      });
  }

  /** a persistent IDLE client for the instant path (src/instant.ts).
   *  separate from the sync run's short-lived client on purpose: the
   *  sync connection opens and closes per run, this one stays open
   *  and only listens. */
  createIdleClient(email: string, appPassword: string): ImapFlow {
    return defaultCreateClient(email, appPassword, true);
  }

  /** load one account's stored credentials, password decrypted. Null
   *  when nothing is stored -- the caller decides whether that is an
   *  error. A decrypt failure throws (the caller turns it into the
   *  loud re-seed message). */
  async loadCredentials(email: string): Promise<YahooStoredCredentials | null> {
    const row = await this.db.query.yahooCredentials.findFirst({
      where: eq(yahooCredentials.accountEmail, email),
    });
    if (!row) return null;
    return {
      appPassword: decryptToken(row.passwordEnc, this.cfg.tokenEncryptionKey),
      lastUid: row.lastUid,
      uidValidity: row.uidValidity,
    };
  }

  /** advance the sync cursor after a successful ingest. The row
   *  exists by construction (the run loaded credentials from it). */
  private async saveCursor(email: string, lastUid: number | null, uidValidity: number): Promise<void> {
    await this.db
      .update(yahooCredentials)
      .set({ lastUid, uidValidity, updatedAt: new Date() })
      .where(eq(yahooCredentials.accountEmail, email));
  }

  /** one account, one run. Never throws for a per-account failure:
   *  the outcome (ok or the loud error) is recorded in sync_state +
   *  accounts.lastSyncError and returned, so the cron trigger stays
   *  a 202 and the failure surfaces where the shell shows it. */
  async syncAccount(email: string): Promise<YahooSyncResult> {
    if (this.running.has(email)) {
      return {
        account: email,
        skipped: true,
        listed: 0,
        inserted: 0,
        duplicates: 0,
        headersOnly: [],
        validityChanged: false,
      };
    }
    this.running.add(email);
    try {
      return await this.runAccount(email);
    } finally {
      this.running.delete(email);
    }
  }

  /** every yahoo account row. Accounts without stored credentials
   *  are reported (and recorded as errors) rather than silently
   *  skipped -- an enrolled account with no app password is a setup
   *  gap, not a quiet nothing. STRICTLY SEQUENTIAL with 2s between
   *  accounts: yahoo caps concurrent IMAP connections per IP and
   *  every account here shares one Render egress IP. One account's
   *  failure never stops the others. */
  async syncAll(): Promise<YahooSyncResult[]> {
    const all = await this.db.query.accounts.findMany();
    const yahoo = all.filter((a) => a.provider === 'yahoo').map((a) => a.email);
    const results: YahooSyncResult[] = [];
    for (const email of yahoo) {
      results.push(await this.syncAccount(email));
      await this.sleep(BETWEEN_ACCOUNTS_MS);
    }
    return results;
  }

  private async runAccount(email: string): Promise<YahooSyncResult> {
    const fail = async (error: Error): Promise<YahooSyncResult> => {
      const detail = error.message;
      console.error(`[yahoo] ${email}: FAILED -- ${detail}`);
      await this.sync.recordYahooOutcome(email, 'error', detail).catch(() => undefined);
      return {
        account: email,
        skipped: false,
        listed: 0,
        inserted: 0,
        duplicates: 0,
        headersOnly: [],
        validityChanged: false,
        error: detail,
      };
    };

    let stored: YahooStoredCredentials | null;
    try {
      stored = await this.loadCredentials(email);
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      return fail(
        new Error(
          `stored yahoo app password for ${email} will not decrypt (${detail}) -- re-seed it with POST /api/yahoo/credentials`,
        ),
      );
    }
    if (stored === null) return fail(new YahooCredentialsMissingError(email));

    const client = this.createClient(email, stored.appPassword);
    let connected = false;
    try {
      try {
        await client.connect();
        connected = true;
      } catch (e) {
        if (isAuthFailure(e)) {
          return fail(
            new Error(
              `yahoo auth failed for ${email}: the app password was rejected (wrong password, revoked, or 2FA is off -- ` +
                `app passwords only exist with 2FA on)${e instanceof Error && e.message ? ` -- yahoo said: ${e.message.slice(0, 200)}` : ''}. ` +
                'create a fresh app password at login.yahoo.com/account/security and re-seed it with POST /api/yahoo/credentials. no retry loop.',
            ),
          );
        }
        const detail = e instanceof Error ? e.message : String(e);
        return fail(new Error(`yahoo connect failed for ${email}: ${detail} (transient -- network or yahoo-side). next run retries.`));
      }

      const mailbox = await client.mailboxOpen('INBOX');
      // UIDVALIDITY is a 32-bit IMAP value: Number() is exact.
      const uidValidity = Number(mailbox.uidValidity);
      const uidNext = mailbox.uidNext;

      // the validity guard: a changed UIDVALIDITY means yahoo
      // reassigned the UIDs, so the stored cursor points at
      // different mail (or nothing). Reset to UID 1 and re-list --
      // the upsert dedupes on the new ids.
      let validityChanged = false;
      let startUid: number | null = stored.lastUid;
      if (stored.uidValidity !== null && stored.uidValidity !== uidValidity) {
        validityChanged = true;
        startUid = 0;
        console.error(
          `[yahoo] ${email}: UIDVALIDITY changed ${stored.uidValidity} -> ${uidValidity} -- uids were reassigned, ` +
            're-listing from UID 1. rows stored under the old validity stay in the mirror under their old ids.',
        );
      }

      // pick the UIDs to fetch: first run takes the newest 25 (the
      // initial-sync window, like INITIAL_SYNC_LIMIT); every later
      // run takes the UIDs above the cursor (or from 1 after a
      // validity reset), capped at 25 -- the cursor converges on
      // the rest next run.
      let messages: YahooFetchedMessage[];
      if (startUid === null) {
        if (mailbox.exists === 0) {
          messages = [];
        } else {
          const from = Math.max(1, uidNext - YAHOO_LIST_LIMIT);
          messages = await client.fetchAll(
            `${from}:*`,
            { uid: true, flags: true, envelope: true, bodyStructure: true, internalDate: true },
            { uid: true },
          );
        }
      } else {
        const uids = await client.search({ uid: `${startUid + 1}:*` }, { uid: true });
        if (uids === false || uids === undefined) {
          return fail(
            new Error(
              `yahoo search for ${email} was rejected by the server (UID ${startUid + 1}:*) -- refusing to guess which mail is new. next run retries.`,
            ),
          );
        }
        const wanted = uids.slice(0, YAHOO_LIST_LIMIT);
        messages =
          wanted.length === 0
            ? []
            : await client.fetchAll(
                wanted,
                { uid: true, flags: true, envelope: true, bodyStructure: true, internalDate: true },
                { uid: true },
              );
      }
      // fetch answers in UID order, but sort anyway: the cursor
      // advance below takes the max, and the ingest order is the
      // order the rows land in.
      messages.sort((a, b) => a.uid - b.uid);
      console.log(`[yahoo] ${email}: listed ${messages.length} messages (validity ${uidValidity})`);

      const rows: ReturnType<typeof toYahooRow>[] = [];
      const headersOnly: string[] = [];
      for (const msg of messages) {
        const gmailId = `yahoo:${uidValidity}:${msg.uid}`;
        const parts = pickTextParts(msg.bodyStructure);
        const text = parts.textPart === null ? null : await this.downloadPart(email, client, msg.uid, parts.textPart);
        const html = parts.htmlPart === null ? null : await this.downloadPart(email, client, msg.uid, parts.htmlPart);
        if (text === null && html === null) {
          console.error(
            `[yahoo] ${email}: no readable body for ${gmailId} (text part ${parts.textPart ?? 'none'}, html part ${parts.htmlPart ?? 'none'}) -- sending HEADERS ONLY.`,
          );
          headersOnly.push(gmailId);
        }
        rows.push(toYahooRow(msg, uidValidity, { text, html }));
        await this.sleep(BETWEEN_MESSAGES_MS);
      }

      let inserted = 0;
      let duplicates = 0;
      if (rows.length > 0) {
        const out = await this.sync.ingestYahoo(email, rows);
        inserted = out.inserted;
        duplicates = out.duplicates;
      } else {
        // no new mail: still record the run, so lastSyncAt advances
        // and the account reads as synced, not stale.
        await this.sync.recordYahooOutcome(email, 'ok', null);
      }

      // the cursor advances only now, after the ingest landed: a
      // failed ingest leaves the cursor where it was, so the next
      // run re-fetches the same mail instead of skipping it.
      const maxUid = messages.length > 0 ? Math.max(...messages.map((m) => m.uid)) : null;
      await this.saveCursor(email, maxUid ?? stored.lastUid, uidValidity);
      console.log(
        `[yahoo] ${email}: done -- listed ${messages.length}, inserted ${inserted}, duplicates ${duplicates}, headers-only ${headersOnly.length}, cursor -> ${maxUid ?? stored.lastUid ?? 'none'} (validity ${uidValidity})`,
      );
      return {
        account: email,
        skipped: false,
        listed: messages.length,
        inserted,
        duplicates,
        headersOnly,
        validityChanged,
      };
    } catch (e) {
      if (isAuthFailure(e)) {
        return fail(
          new Error(
            `yahoo auth failed for ${email} mid-run: the session was rejected${e instanceof Error && e.message ? ` -- yahoo said: ${e.message.slice(0, 200)}` : ''}. ` +
              'create a fresh app password at login.yahoo.com/account/security and re-seed it with POST /api/yahoo/credentials. no retry loop.',
          ),
        );
      }
      const detail = e instanceof Error ? e.message : String(e);
      return fail(new Error(`yahoo sync for ${email} failed unexpectedly: ${detail}`));
    } finally {
      // one connection per run, closed always -- a leaked connection
      // counts against yahoo's per-IP cap for the next account.
      if (connected) {
        await client.logout().catch((e: unknown) => {
          console.error(`[yahoo] ${email}: logout failed (${e instanceof Error ? e.message : String(e)}) -- the connection is dropped anyway.`);
        });
      }
    }
  }

  /** download one body part, decoded to UTF-8 by ImapFlow. Returns
   *  null (loudly) when the part is missing or the download fails --
   *  the caller sends the message headers-only rather than failing
   *  the run for one body. */
  private async downloadPart(email: string, client: ImapFlow, uid: number, part: string): Promise<string | null> {
    try {
      const res = await client.download(uid, part, { uid: true });
      if (!res.content) {
        console.error(`[yahoo] ${email}: part ${part} of UID ${uid} came back empty -- no content to store.`);
        return null;
      }
      return await streamToString(res.content);
    } catch (e) {
      console.error(
        `[yahoo] ${email}: download of part ${part} of UID ${uid} failed (${e instanceof Error ? e.message : String(e)}) -- headers only for this message.`,
      );
      return null;
    }
  }
}
