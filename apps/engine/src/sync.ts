/**
 * The sync engine proper. Two shapes of work:
 *
 * - initial sync (once per account): profile -> current historyId ->
 *   messages.list (5 units per 500 ids) + one metadata get per message.
 *   after that the account is on the delta path forever.
 * - incremental sync (every push, plus the periodic catch-up sweep):
 *   history.list from the stored cursor (2 units a page) returns only
 *   what changed; added messages get a metadata fetch, deleted ones are
 *   dropped, label changes are applied from the record itself.
 *
 * that asymmetry is the whole design: the polling inbox this replaces
 * re-fetched 100 threads.get (40 units each) per refresh per account
 * against a 6000 units/min per-user ceiling. here, a quiet account costs
 * single-digit units per sweep and reading the UI costs none at all,
 * because the shell reads this database, not Gmail.
 *
 * an expired historyId (Google keeps ~a week of history) is not silent:
 * the run is recorded as a resync and the initial path re-runs, loudly,
 * in sync_state and the logs.
 */

import { and, eq, inArray, sql } from 'drizzle-orm';
import type { EngineConfig } from './config.js';
import type { Db } from './db/client.js';
import { accounts, messages, syncState } from './db/schema.js';
import { toRow, type MessageRow } from './envelope.js';
import { GmailApiError, GmailClient } from './gmail.js';
import { folderDeltaStartUrl, type GraphClient } from './microsoft.js';
import { FOLDER_LABELS, planMsModify, shouldDropRemoved, toMsRow } from './ms-envelope.js';
import { pushEventsTotal, syncErrorsTotal, syncLagSeconds, syncRunsTotal, watchExpirySeconds } from './metrics.js';

/** thrown when proton ingest/seed meets an account enrolled under a
 *  different provider: the same address must never be both an oauth
 *  mailbox and an ingest mailbox. the route turns this into a 400. */
export class ProtonProviderConflictError extends Error {}

/** thrown when yahoo seed/credentials meet an account enrolled under
 *  a different provider: the same address must never be both an
 *  oauth mailbox and an imap mailbox. the route turns this into a
 *  400. */
export class YahooProviderConflictError extends Error {}

/** accounts.delta_link for outlook rows: a JSON map of well-known
 *  folder name -> that folder's @odata.deltaLink. anything else in
 *  the column is a shape this engine never wrote -- refuse loudly
 *  rather than guess a cursor. */
function parseDeltaCursors(raw: string | null): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, string>;
    }
  } catch {
    /* fall through to the loud refusal */
  }
  throw new Error(`accounts.delta_link is not the folder-cursor JSON map this engine writes (starts: ${raw.slice(0, 60)}) -- refusing to guess a cursor`);
}

/** the account columns a sync run actually reads. the sweep loads
 *  these once for every account and hands the row down, instead of
 *  each stage (provider check, delta, watch, gauges) re-selecting
 *  the full row -- on render every one of those round trips is
 *  billed egress to the external database. */
export interface AccountSyncRow {
  email: string;
  provider: string;
  historyId: string | null;
  deltaLink: string | null;
  watchExpiration: number | null;
}

export interface SyncAccountOptions {
  /** the row the sweep already loaded; absent = load it here. */
  acct?: AccountSyncRow;
  /** outlook only: walk every folder, or just the inbox (the sweep
   *  walks the rest on the slower full cadence). */
  outlookFolders?: 'all' | 'inbox';
}

export class SyncEngine {
  private running = new Set<string>();
  /** last catch-up sync per gmail account / last full-folder walk per
   *  outlook account (ms epoch). in-memory on purpose: a restart
   *  re-syncs everything once, which is the boot sweep's job anyway. */
  private lastGmailCatchup = new Map<string, number>();
  private lastOutlookFull = new Map<string, number>();
  /** accounts whose gauges have been primed from the db once; a
   *  zero-change sync after that skips the gauge queries. */
  private gaugesPrimed = new Set<string>();

  constructor(
    private readonly cfg: EngineConfig,
    private readonly db: Db,
    private readonly gmail: GmailClient,
    private readonly graph: GraphClient,
  ) {}

  /** outlook delta pass: consumer accounts reject change tracking on
   *  /me/messages as a whole (see microsoft.ts), so the pass walks
   *  EACH well-known folder from its own cursor -- accounts.delta_link
   *  holds a JSON map folder name -> deltaLink -- upserting changes
   *  and dropping removals folder by folder, then storing the new
   *  cursors. graph has no watch in this engine -- the sweep IS the
   *  outlook push path. */
  private async outlookSync(
    email: string,
    known?: AccountSyncRow,
    walk: 'all' | 'inbox' = 'all',
  ): Promise<{ changed: number; resynced: boolean }> {
    const acct = known ?? (await this.db.query.accounts.findFirst({ where: eq(accounts.email, email) }));
    if (!acct) throw new Error(`outlook sync for unknown account ${email}`);
    const folders = await this.graph.folderIds(email);
    const folderNameById = new Map([...folders].map(([name, id]) => [id, name]));
    const cursors = parseDeltaCursors(acct.deltaLink);
    const resynced = Object.keys(cursors).length === 0;
    // a first pass (no cursors yet) always walks every folder: an
    // inbox-only pass would leave the other folders cursorless and
    // the next full walk would enumerate them from scratch anyway.
    const toWalk = walk === 'inbox' && !resynced ? [...folders].filter(([name]) => name === 'inbox') : [...folders];
    let changed = 0;
    for (const [name, folderId] of toWalk) {
      const label = FOLDER_LABELS[name];
      if (!label) throw new Error(`outlook sync for ${email}: folder "${name}" has no label mapping`);
      const start = cursors[name] ?? folderDeltaStartUrl(folderId);
      const { deltaLink } = await this.graph.deltaWalk(email, start, async (msgs, removedIds) => {
        for (const m of msgs) {
          await this.upsertRow(email, toMsRow(m, folderNameById, false));
          changed++;
        }
        for (const id of removedIds) {
          const row = await this.db.query.messages.findFirst({
            where: and(eq(messages.accountEmail, email), eq(messages.gmailId, id)),
          });
          if (row && shouldDropRemoved(row.labelIds, label)) {
            await this.db.delete(messages).where(and(eq(messages.accountEmail, email), eq(messages.gmailId, id)));
            changed++;
          }
        }
      });
      cursors[name] = deltaLink;
    }
    await this.db
      .update(accounts)
      .set({ deltaLink: JSON.stringify(cursors), updatedAt: new Date() })
      .where(eq(accounts.email, email));
    return { changed, resynced };
  }

  private async providerOf(email: string): Promise<string> {
    const acct = await this.db.query.accounts.findFirst({ where: eq(accounts.email, email) });
    return acct?.provider ?? 'gmail';
  }

  private async upsertRow(email: string, row: MessageRow): Promise<void> {
    await this.db
      .insert(messages)
      .values({
        accountEmail: email,
        gmailId: row.gmailId,
        threadId: row.threadId,
        internalDate: row.internalDate,
        fromAddr: row.fromAddr,
        fromName: row.fromName,
        toAddr: row.toAddr,
        subject: row.subject,
        snippet: row.snippet,
        labelIds: row.labelIds,
        hasAttachment: row.hasAttachment,
        bodyText: row.bodyText,
        bodyHtml: row.bodyHtml,
        bodyFetchedAt: row.bodyText !== null || row.bodyHtml !== null ? new Date() : null,
      })
      .onConflictDoUpdate({
        target: [messages.accountEmail, messages.gmailId],
        set: {
          threadId: row.threadId,
          internalDate: row.internalDate,
          fromAddr: row.fromAddr,
          fromName: row.fromName,
          toAddr: row.toAddr,
          subject: row.subject,
          snippet: row.snippet,
          labelIds: row.labelIds,
          hasAttachment: row.hasAttachment,
          // a metadata refresh must never erase a cached body.
          ...(row.bodyText !== null || row.bodyHtml !== null
            ? { bodyText: row.bodyText, bodyHtml: row.bodyHtml, bodyFetchedAt: new Date() }
            : {}),
          updatedAt: new Date(),
        },
      });
  }

  private async recordOutcome(email: string, outcome: string, error: string | null): Promise<void> {
    await this.db
      .insert(syncState)
      .values({
        accountEmail: email,
        lastOutcome: outcome,
        lastError: error,
        consecutiveFailures: error ? 1 : 0,
        totalSyncs: 1,
      })
      .onConflictDoUpdate({
        target: syncState.accountEmail,
        set: {
          lastOutcome: outcome,
          lastError: error,
          consecutiveFailures: error ? sql`${syncState.consecutiveFailures} + 1` : 0,
          totalSyncs: sql`${syncState.totalSyncs} + 1`,
          updatedAt: new Date(),
        },
      });
    await this.db
      .update(accounts)
      .set({ lastSyncAt: new Date(), lastSyncError: error, updatedAt: new Date() })
      .where(eq(accounts.email, email));
  }

  private async refreshGauges(email: string, known?: AccountSyncRow, changed = 1): Promise<void> {
    // a zero-change sync cannot move the lag gauge (the newest
    // message is the same one) and the watch gauge comes from the
    // row the caller already holds -- re-querying both every sweep
    // was two billed round trips per account per tick for numbers
    // that did not move. prime once, then only on change.
    if (changed === 0 && this.gaugesPrimed.has(email)) {
      if (known) watchExpirySeconds.set({ account: email }, known.watchExpiration ?? 0);
      return;
    }
    const acct = known ?? (await this.db.query.accounts.findFirst({ where: eq(accounts.email, email) }));
    const newest = await this.db
      .select({ max: sql<number | null>`max(${messages.internalDate})` })
      .from(messages)
      .where(eq(messages.accountEmail, email));
    const maxInternal = newest[0]?.max ?? null;
    syncLagSeconds.set({ account: email }, maxInternal ? Math.max(0, (Date.now() - Number(maxInternal)) / 1000) : 0);
    watchExpirySeconds.set({ account: email }, acct?.watchExpiration ?? 0);
    this.gaugesPrimed.add(email);
  }

  /** full first pass. also the recovery path for an expired historyId. */
  async initialSync(email: string): Promise<{ fetched: number }> {
    const profile = await this.gmail.getProfile(email);
    const limit = this.cfg.initialSyncLimit;
    const ids: string[] = [];
    let pageToken: string | undefined;
    while (ids.length < limit) {
      const page = await this.gmail.listMessageIds(email, Math.min(500, limit - ids.length), pageToken);
      ids.push(...page.ids);
      pageToken = page.nextPageToken;
      if (!pageToken) break;
    }
    let fetched = 0;
    for (const id of ids) {
      try {
        const msg = await this.gmail.getMessageMetadata(email, id);
        await this.upsertRow(email, toRow(msg, false));
        fetched++;
      } catch (e) {
        // same vanish race as incrementalSync: listed a moment ago,
        // gone now. skip the ghost; the sync must still complete.
        if (e instanceof GmailApiError && e.status === 404) {
          console.log(`[sync] ${email}: message ${id} vanished during initial sync (404) -- skipping`);
          continue;
        }
        throw e;
      }
    }
    await this.db
      .update(accounts)
      .set({ historyId: profile.historyId, updatedAt: new Date() })
      .where(eq(accounts.email, email));
    return { fetched };
  }

  /** delta pass from the stored cursor. returns how many messages changed. */
  async incrementalSync(email: string, known?: AccountSyncRow): Promise<{ changed: number; resynced: boolean }> {
    const acct = known ?? (await this.db.query.accounts.findFirst({ where: eq(accounts.email, email) }));
    if (!acct) throw new Error(`incremental sync for unknown account ${email}`);
    if (!acct.historyId) {
      const { fetched } = await this.initialSync(email);
      return { changed: fetched, resynced: true };
    }
    const startHistoryId = acct.historyId;
    let latestHistoryId = startHistoryId;
    const added = new Set<string>();
    const deleted = new Set<string>();
    const labelTouched = new Set<string>();
    let pageToken: string | undefined;
    try {
      do {
        const page = await this.gmail.listHistory(email, startHistoryId, pageToken);
        if (page.historyId) latestHistoryId = page.historyId;
        for (const rec of page.history ?? []) {
          for (const a of rec.messagesAdded ?? []) if (a.message?.id) added.add(a.message.id);
          for (const d of rec.messagesDeleted ?? []) if (d.message?.id) deleted.add(d.message.id);
          for (const l of rec.labelsAdded ?? []) if (l.message?.id) labelTouched.add(l.message.id);
          for (const l of rec.labelsRemoved ?? []) if (l.message?.id) labelTouched.add(l.message.id);
        }
        pageToken = page.nextPageToken;
      } while (pageToken);
    } catch (e) {
      // google expires history ids after roughly a week of silence. that
      // is a protocol fact, not a degraded mode: say so in the outcome and
      // rebuild from the initial path.
      if (e instanceof GmailApiError && e.status === 404) {
        console.log(`[sync] ${email}: historyId ${startHistoryId} expired (404) -- running a full resync`);
        const { fetched } = await this.initialSync(email);
        return { changed: fetched, resynced: true };
      }
      throw e;
    }

    for (const id of deleted) {
      await this.db.delete(messages).where(and(eq(messages.accountEmail, email), eq(messages.gmailId, id)));
    }
    const toFetch = new Set<string>([...added, ...[...labelTouched].filter((id) => !deleted.has(id))]);
    for (const id of toFetch) {
      try {
        const msg = await this.gmail.getMessageMetadata(email, id);
        await this.upsertRow(email, toRow(msg, false));
      } catch (e) {
        // a message can vanish between its history record and this
        // fetch (deleted / expunged in between -- measured live
        // 2026-11-10: ibrahimsince99's window referenced a message
        // that 404s on metadata). drop any mirror row and move on:
        // one ghost id must not fail the whole sync, because the
        // history cursor only advances when the sync completes --
        // without this catch the account retries the same poisoned
        // window on every sweep, forever.
        if (e instanceof GmailApiError && e.status === 404) {
          console.log(`[sync] ${email}: message ${id} vanished before fetch (404) -- dropping any mirror row, continuing`);
          await this.db.delete(messages).where(and(eq(messages.accountEmail, email), eq(messages.gmailId, id)));
          continue;
        }
        throw e;
      }
    }
    if (latestHistoryId !== startHistoryId) {
      await this.db
        .update(accounts)
        .set({ historyId: latestHistoryId, updatedAt: new Date() })
        .where(eq(accounts.email, email));
    }
    return { changed: toFetch.size + deleted.size, resynced: false };
  }

  /** register or renew the push watch when it is missing or inside the
   *  renewal window. returns true when a watch call was made. */
  async ensureWatch(email: string, known?: AccountSyncRow): Promise<boolean> {
    const acct = known ?? (await this.db.query.accounts.findFirst({ where: eq(accounts.email, email) }));
    if (!acct) throw new Error(`watch for unknown account ${email}`);
    const expiresAt = acct.watchExpiration ?? 0;
    if (expiresAt - Date.now() > this.cfg.watchRenewWindowMs) return false;
    const w = await this.gmail.watch(email);
    await this.db
      .update(accounts)
      .set({ watchExpiration: w.expiration, watchHistoryId: w.historyId, updatedAt: new Date() })
      .where(eq(accounts.email, email));
    watchExpirySeconds.set({ account: email }, w.expiration);
    console.log(`[sync] ${email}: watch registered, expires ${new Date(w.expiration).toISOString()}`);
    return true;
  }

  /** -- the proton side (ingest, no provider) -------------------------
   *  proton mail arrives over POST /api/proton/ingest, already
   *  decrypted on the laptop by proton-cli. the engine holds no proton
   *  credentials and makes no proton calls, so a proton account row
   *  carries refresh_token_enc NULL by design (migration 0003). */

  /** ensure the account + sync_state rows for a proton mailbox exist.
   *  idempotent: an existing proton row is left alone (its sync_state
   *  row is still ensured, in case it was created by an older path);
   *  an existing row under another provider is a loud conflict, never
   *  a quiet overwrite. */
  async ensureProtonAccount(email: string): Promise<{ created: boolean }> {
    const acct = await this.db.query.accounts.findFirst({ where: eq(accounts.email, email) });
    if (acct) {
      if (acct.provider !== 'proton') {
        throw new ProtonProviderConflictError(
          `account ${email} is enrolled as ${acct.provider}, not proton -- proton ingest refuses to write into a ${acct.provider} mailbox`,
        );
      }
      await this.db.insert(syncState).values({ accountEmail: email }).onConflictDoNothing();
      return { created: false };
    }
    await this.db
      .insert(accounts)
      .values({ email, provider: 'proton', refreshTokenEnc: null })
      .onConflictDoNothing();
    await this.db.insert(syncState).values({ accountEmail: email }).onConflictDoNothing();
    return { created: true };
  }

  async ensureProtonAccounts(emails: string[]): Promise<{ created: string[]; existing: string[] }> {
    const created: string[] = [];
    const existing: string[] = [];
    for (const email of emails) {
      const out = await this.ensureProtonAccount(email);
      (out.created ? created : existing).push(email);
    }
    return { created, existing };
  }

  /** land one ingest batch in the mirror. upsert dedupes on
   *  (account_email, gmail_id) through the same upsertRow the provider
   *  syncs use, so a re-ingested message refreshes its metadata, a
   *  metadata-only re-ingest never erases a cached body, and a batch
   *  that carries bodies stamps body_fetched_at -- which is what stops
   *  the shell ever trying a provider fetch-on-miss for the row.
   *  counts come from one pre-check, not from guessing at upsert time. */
  async ingestProton(email: string, rows: MessageRow[]): Promise<{ received: number; inserted: number; duplicates: number }> {
    await this.ensureProtonAccount(email);
    const existing = new Set<string>();
    if (rows.length > 0) {
      const found = await this.db
        .select({ gmailId: messages.gmailId })
        .from(messages)
        .where(and(eq(messages.accountEmail, email), inArray(messages.gmailId, rows.map((r) => r.gmailId))));
      for (const f of found) existing.add(f.gmailId);
    }
    let inserted = 0;
    for (const row of rows) {
      await this.upsertRow(email, row);
      if (!existing.has(row.gmailId)) inserted++;
    }
    await this.recordOutcome(email, 'ingest', null);
    return { received: rows.length, inserted, duplicates: rows.length - inserted };
  }

  /** record a proton sidecar run's outcome in sync_state + the
   *  account row -- the same recordOutcome the provider syncs use.
   *  Public because the sidecar (proton-sidecar.ts) owns proton runs
   *  and this engine owns the bookkeeping; the sidecar must not
   *  duplicate the upsert. */
  async recordProtonOutcome(email: string, outcome: string, error: string | null): Promise<void> {
    await this.recordOutcome(email, outcome, error);
  }

  /** -- the yahoo side (imap, no provider) ---------------------------
   *  yahoo mail arrives over IMAP, read in-process by the engine's
   *  own reader (yahoo-imap.ts) with a per-account app-specific
   *  password. the engine holds no yahoo oauth grant, so a yahoo
   *  account row carries refresh_token_enc NULL by design (migration
   *  0003) -- the password lives encrypted in yahoo_credentials
   *  (migration 0005) instead. */

  /** ensure the account + sync_state rows for a yahoo mailbox exist.
   *  idempotent: an existing yahoo row is left alone (its sync_state
   *  row is still ensured, in case it was created by an older path);
   *  an existing row under another provider is a loud conflict, never
   *  a quiet overwrite. */
  async ensureYahooAccount(email: string): Promise<{ created: boolean }> {
    const acct = await this.db.query.accounts.findFirst({ where: eq(accounts.email, email) });
    if (acct) {
      if (acct.provider !== 'yahoo') {
        throw new YahooProviderConflictError(
          `account ${email} is enrolled as ${acct.provider}, not yahoo -- yahoo sync refuses to write into a ${acct.provider} mailbox`,
        );
      }
      await this.db.insert(syncState).values({ accountEmail: email }).onConflictDoNothing();
      return { created: false };
    }
    await this.db
      .insert(accounts)
      .values({ email, provider: 'yahoo', refreshTokenEnc: null })
      .onConflictDoNothing();
    await this.db.insert(syncState).values({ accountEmail: email }).onConflictDoNothing();
    return { created: true };
  }

  async ensureYahooAccounts(emails: string[]): Promise<{ created: string[]; existing: string[] }> {
    const created: string[] = [];
    const existing: string[] = [];
    for (const email of emails) {
      const out = await this.ensureYahooAccount(email);
      (out.created ? created : existing).push(email);
    }
    return { created, existing };
  }

  /** land one imap batch in the mirror. upsert dedupes on
   *  (account_email, gmail_id) through the same upsertRow the provider
   *  syncs use, so a re-ingested message refreshes its metadata, a
   *  metadata-only re-ingest never erases a cached body, and a batch
   *  that carries bodies stamps body_fetched_at -- which is what stops
   *  the shell ever trying a provider fetch-on-miss for the row.
   *  counts come from one pre-check, not from guessing at upsert time. */
  async ingestYahoo(email: string, rows: MessageRow[]): Promise<{ received: number; inserted: number; duplicates: number }> {
    await this.ensureYahooAccount(email);
    const existing = new Set<string>();
    if (rows.length > 0) {
      const found = await this.db
        .select({ gmailId: messages.gmailId })
        .from(messages)
        .where(and(eq(messages.accountEmail, email), inArray(messages.gmailId, rows.map((r) => r.gmailId))));
      for (const f of found) existing.add(f.gmailId);
    }
    let inserted = 0;
    for (const row of rows) {
      await this.upsertRow(email, row);
      if (!existing.has(row.gmailId)) inserted++;
    }
    await this.recordOutcome(email, 'ingest', null);
    return { received: rows.length, inserted, duplicates: rows.length - inserted };
  }

  /** record a yahoo reader run's outcome in sync_state + the account
   *  row -- the same recordOutcome the provider syncs use. Public
   *  because the reader (yahoo-imap.ts) owns yahoo runs and this
   *  engine owns the bookkeeping; the reader must not duplicate the
   *  upsert. */
  async recordYahooOutcome(email: string, outcome: string, error: string | null): Promise<void> {
    await this.recordOutcome(email, outcome, error);
  }

  /** one account, one run: sync + watch, outcome recorded either way.
   *  concurrent runs for the same account collapse onto the first. */
  async syncAccount(email: string, reason: string, opts: SyncAccountOptions = {}): Promise<void> {
    if (this.running.has(email)) return;
    this.running.add(email);
    const started = Date.now();
    let changed = 1;
    try {
      const provider = opts.acct?.provider ?? (await this.providerOf(email));
      if (provider === 'proton') {
        // proton mail arrives over POST /api/proton/ingest -- the sweep
        // has nothing to fetch, no watch to renew and no token to
        // refresh. skipping here (not falling through to the gmail
        // path) is what keeps a provider call -- and a decrypt attempt
        // on a token this row does not have -- from ever happening.
        // no outcome is recorded: ingest owns lastSyncAt for these rows.
        console.log(`[sync] ${email} (${reason}): proton account -- ingest only, no provider sync to run`);
        return;
      }
      if (provider === 'yahoo') {
        // yahoo mail arrives over the IMAP reader (yahoo-imap.ts),
        // fired by POST /api/yahoo/sync -- the sweep has nothing to
        // fetch, no watch to renew and no token to refresh. skipping
        // here (not falling through to the gmail path) is what keeps
        // a provider call -- and a decrypt attempt on a token this
        // row does not have -- from ever happening. no outcome is
        // recorded: the reader owns lastSyncAt for these rows.
        console.log(`[sync] ${email} (${reason}): yahoo account -- imap only, no provider sync to run`);
        return;
      }
      if (provider === 'outlook') {
        const res = await this.outlookSync(email, opts.acct, opts.outlookFolders ?? 'all');
        changed = res.changed;
        const { resynced } = res;
        await this.recordOutcome(email, resynced ? 'resync' : 'ok', null);
        syncRunsTotal.inc({ account: email, outcome: resynced ? 'resync' : 'ok' });
        console.log(`[sync] ${email} (${reason}): ${changed} change(s) in ${Date.now() - started}ms`);
        return;
      }
      const res = await this.incrementalSync(email, opts.acct);
      changed = res.changed;
      const { resynced } = res;
      await this.ensureWatch(email, opts.acct);
      await this.recordOutcome(email, resynced ? 'resync' : 'ok', null);
      syncRunsTotal.inc({ account: email, outcome: resynced ? 'resync' : 'ok' });
      console.log(`[sync] ${email} (${reason}): ${changed} change(s) in ${Date.now() - started}ms`);
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      await this.recordOutcome(email, 'error', detail).catch(() => undefined);
      syncRunsTotal.inc({ account: email, outcome: 'error' });
      syncErrorsTotal.inc({ account: email, kind: e instanceof Error ? e.name : 'unknown' });
      console.error(`[sync] ${email} (${reason}): FAILED -- ${detail}`);
    } finally {
      this.running.delete(email);
      await this.refreshGauges(email, opts.acct, changed).catch(() => undefined);
    }
  }

  /** the catch-up sweep: every enrolled account, delta sync + watch
   *  renewal. this is what heals pushes missed while the host slept.
   *
   *  cadence is per provider, because render bills service-initiated
   *  egress and this sweep was the idle bandwidth floor (measured
   *  2026-12-17: ~6.5 MB/h with nobody using the monitor, 78
   *  accounts every 5 minutes, almost always zero changes):
   *  - gmail is push-driven, so its catch-up runs on
   *    gmailCatchupIntervalMs (30m) -- healing + watch renewal only.
   *  - outlook has no push, so its INBOX walks every tick and the
   *    other five folders on outlookFullIntervalMs (30m).
   *  - proton/yahoo are not swept at all: their sync is ingest/imap
   *    driven, and the old sweep spent db round trips per account
   *    per tick to log that there was nothing to do.
   *  a non-catchup sweep (boot) syncs everything in full. */
  async sweep(reason: string): Promise<void> {
    const all = await this.db.query.accounts.findMany({
      columns: { email: true, provider: true, historyId: true, deltaLink: true, watchExpiration: true },
    });
    const now = Date.now();
    let gmailDue = 0;
    let outlookDue = 0;
    let skipped = 0;
    for (const acct of all) {
      if (acct.provider === 'proton' || acct.provider === 'yahoo') {
        skipped++;
        continue;
      }
      if (acct.provider === 'outlook') {
        const fullDue =
          reason !== 'catchup' || now - (this.lastOutlookFull.get(acct.email) ?? 0) >= this.cfg.outlookFullIntervalMs;
        if (fullDue) this.lastOutlookFull.set(acct.email, now);
        outlookDue++;
        await this.syncAccount(acct.email, reason, { acct, outlookFolders: fullDue ? 'all' : 'inbox' });
        continue;
      }
      const due =
        reason !== 'catchup' || now - (this.lastGmailCatchup.get(acct.email) ?? 0) >= this.cfg.gmailCatchupIntervalMs;
      if (!due) {
        skipped++;
        continue;
      }
      this.lastGmailCatchup.set(acct.email, now);
      gmailDue++;
      await this.syncAccount(acct.email, reason, { acct });
    }
    console.log(
      `[sync] sweep (${reason}): ${gmailDue} gmail, ${outlookDue} outlook, ${skipped} skipped (cadence/ingest) of ${all.length} accounts`,
    );
  }

  notePush(email: string): void {
    pushEventsTotal.inc({ account: email });
  }

  /** -- the write side --------------------------------------------------
   *  every write goes to the provider first and lets any provider
   *  error propagate to the caller untouched: a write that failed must
   *  read as failed. only on success does the account's delta sync
   *  kick, so the mirror converges on what the provider actually holds
   *  (the sent copy, the new labels, the trash move) instead of the UI
   *  guessing locally. proton and yahoo are the exceptions on the
   *  WRITE side only: their writes are mirror-only label rewrites
   *  (updateMirrorLabels) -- the provider mailbox itself is untouched,
   *  and the next sync re-asserts the provider labels.
   *  (proton READS do reach the provider, through the proton-cli
   *  sidecar -- see proton-sidecar.ts -- but no write path shells
   *  out to it. yahoo READS reach the provider through the IMAP
   *  reader -- see yahoo-imap.ts -- but no write path opens an IMAP
   *  connection.) */

  /** rewrite the mirrored labels of proton/yahoo rows, one id at a
   *  time. fail-fast like the provider paths: a missing row throws
   *  with the same message getMessageBody uses, so a trash of a mail
   *  that is not in the mirror reads as failed instead of silently
   *  dropping the id. */
  private async updateMirrorLabels(
    email: string,
    ids: string[],
    transform: (labels: string[]) => string[],
  ): Promise<void> {
    for (const id of ids) {
      const rows = await this.db
        .select()
        .from(messages)
        .where(and(eq(messages.accountEmail, email), eq(messages.gmailId, id)))
        .limit(1);
      const row = rows[0];
      if (!row) {
        throw new Error(
          `message ${id} is not in the synced mirror for ${email} -- it may predate the initial sync window`,
        );
      }
      await this.db
        .update(messages)
        .set({ labelIds: transform(row.labelIds), updatedAt: new Date() })
        .where(and(eq(messages.accountEmail, email), eq(messages.gmailId, id)));
    }
  }

  async sendMessage(email: string, raw: string, threadId?: string): Promise<{ id: string; threadId: string; labelIds: string[] }> {
    const sent = await this.gmail.sendMessage(email, raw, threadId);
    void this.syncAccount(email, 'send');
    return sent;
  }

  /** fresh full fetch for the unsubscribe dispatcher: the
   *  List-Unsubscribe header must come from gmail, never the stored
   *  mirror copy -- the mirror keeps no unsubscribe headers at all. */
  async fetchMessageFull(email: string, gmailId: string) {
    return this.gmail.getMessageFull(email, gmailId);
  }

  /** outlook send: a reply rides graph's /reply (it threads server-
   *  side and needs no subject plumbing); anything else is sendMail.
   *  graph answers 202 with no id -- the mirror picks the sent copy up
   *  on the delta the call kicks, like every other write here. */
  async sendOutlookMessage(
    email: string,
    input: { to: string; cc?: string; subject: string; body: string; inReplyToMessageId?: string },
  ): Promise<void> {
    if (input.inReplyToMessageId) {
      await this.graph.reply(email, input.inReplyToMessageId, input.body);
    } else {
      await this.graph.sendMail(email, input);
    }
    void this.syncAccount(email, 'send');
  }

  async modifyMessages(email: string, ids: string[], addLabelIds: string[], removeLabelIds: string[]): Promise<void> {
    const provider = await this.providerOf(email);
    if (provider === 'outlook') {
      const ops = planMsModify(addLabelIds, removeLabelIds);
      for (const id of ids) {
        for (const op of ops) {
          if (op.kind === 'patch') await this.graph.patchMessage(email, id, op.patch);
          else await this.graph.moveMessage(email, id, op.destinationId);
        }
      }
      void this.syncAccount(email, 'modify');
      return;
    }
    if (provider === 'proton' || provider === 'yahoo') {
      // mirror-only: no proton/yahoo provider call exists (see the
      // write-side header). add/remove apply to the stored label
      // array, uppercased like every label the envelope writes.
      const add = addLabelIds.map((l) => l.toUpperCase());
      const remove = new Set(removeLabelIds.map((l) => l.toUpperCase()));
      await this.updateMirrorLabels(email, ids, (labels) => [
        ...new Set([...labels.filter((l) => !remove.has(l)), ...add]),
      ]);
      void this.syncAccount(email, 'modify');
      return;
    }
    await this.gmail.batchModify(email, ids, addLabelIds, removeLabelIds);
    void this.syncAccount(email, 'modify');
  }

  /** trash, answering the id map for ids graph re-issued on the move
   *  (outlook only -- gmail, proton and yahoo ids never change, so
   *  their map is empty). the shell's undo toast untrashes by the
   *  mapped ids; the old outlook ids 404 after the move. */
  async trashMessages(email: string, ids: string[]): Promise<Record<string, string>> {
    const provider = await this.providerOf(email);
    if (provider === 'outlook') {
      // outlook's recoverable verb is the move to deleteditems -- the
      // same 30-day semantics as gmail's trash, not a permanent delete.
      const idMap: Record<string, string> = {};
      for (const id of ids) {
        const movedId = await this.graph.moveMessage(email, id, 'deleteditems');
        if (movedId !== id) idMap[id] = movedId;
      }
      void this.syncAccount(email, 'trash');
      return idMap;
    }
    if (provider === 'proton' || provider === 'yahoo') {
      // mirror-only: INBOX out, TRASH in, the rest (UNREAD, STARRED)
      // untouched -- the gmail trash shape, without a provider call.
      await this.updateMirrorLabels(email, ids, (labels) => [
        ...new Set([...labels.filter((l) => l !== 'INBOX'), 'TRASH']),
      ]);
      void this.syncAccount(email, 'trash');
      return {};
    }
    for (const id of ids) {
      await this.gmail.trashMessage(email, id);
    }
    void this.syncAccount(email, 'trash');
    return {};
  }

  /** the undo half of trashMessages: gmail untrashes back to the inbox,
   *  outlook moves back from deleteditems to the inbox. the sync after
   *  is what puts the rows back in the mirror. */
  async untrashMessages(email: string, ids: string[]): Promise<void> {
    const provider = await this.providerOf(email);
    if (provider === 'outlook') {
      for (const id of ids) {
        await this.graph.moveMessage(email, id, 'inbox');
      }
      void this.syncAccount(email, 'untrash');
      return;
    }
    if (provider === 'proton' || provider === 'yahoo') {
      // mirror-only: TRASH out, INBOX back in.
      await this.updateMirrorLabels(email, ids, (labels) => [
        ...new Set([...labels.filter((l) => l !== 'TRASH'), 'INBOX']),
      ]);
      void this.syncAccount(email, 'untrash');
      return;
    }
    for (const id of ids) {
      await this.gmail.untrashMessage(email, id);
    }
    void this.syncAccount(email, 'untrash');
  }

  /** message body for the read API: database first; on a miss (or a row
   *  whose body was never fetched) one full get, cached forever after. */
  async getMessageBody(email: string, gmailId: string) {
    const rows = await this.db
      .select()
      .from(messages)
      .where(and(eq(messages.accountEmail, email), eq(messages.gmailId, gmailId)))
      .limit(1);
    const row = rows[0];
    if (!row) {
      throw new GmailApiError(404, `message ${gmailId} is not in the synced mirror for ${email} -- it may predate the initial sync window`);
    }
    if (row.bodyFetchedAt) return row;
    const provider = await this.providerOf(email);
    if (provider === 'proton') {
      // proton bodies arrive with the ingest batch -- there is no
      // provider api to fetch one from, and this row was ingested
      // without it. say so plainly instead of calling gmail for a
      // proton message id (which would 404 and burn a decrypt attempt
      // on a token the row does not have).
      throw new Error(
        `message ${gmailId} for proton account ${email} has no stored body -- it was ingested without one, and proton has no fetch-on-miss api. re-ingest the message with its body to read it here.`,
      );
    }
    if (provider === 'yahoo') {
      // yahoo bodies arrive with the imap sync -- there is no
      // fetch-on-miss yet (the reader holds the app password, so one
      // could re-open IMAP for a single UID, but it does not exist
      // in this build). say so plainly instead of calling gmail for
      // a yahoo message id (which would 404 and burn a decrypt
      // attempt on a token the row does not have).
      throw new Error(
        `message ${gmailId} for yahoo account ${email} has no stored body -- its body download failed during the imap sync, and yahoo has no fetch-on-miss yet. the headers are all the mirror holds.`,
      );
    }
    if (provider === 'outlook') {
      const folders = await this.graph.folderIds(email);
      const folderNameById = new Map([...folders].map(([name, id]) => [id, name]));
      const full = await this.graph.getMessageFull(email, gmailId);
      await this.upsertRow(email, toMsRow(full, folderNameById, true));
    } else {
      const full = await this.gmail.getMessageFull(email, gmailId);
      await this.upsertRow(email, toRow(full, true));
    }
    const after = await this.db
      .select()
      .from(messages)
      .where(and(eq(messages.accountEmail, email), inArray(messages.gmailId, [gmailId])))
      .limit(1);
    return after[0] ?? row;
  }
}
