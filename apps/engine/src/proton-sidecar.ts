/**
 * The proton sidecar: the engine's own proton reader.
 *
 * Proton has no OAuth grant to store -- a proton account row carries
 * refresh_token_enc NULL by design -- so the engine cannot sync it
 * the way it syncs gmail/outlook. Instead it shells out to proton-cli
 * (roman-16/proton-cli, pinned v5.5.0 in scripts/render-build.sh), the same
 * tool the laptop sync used, with the session JSON stored encrypted
 * in proton_sessions and restored into a throwaway profile dir for
 * each run. The trigger is POST /api/proton/sync, fired every 10
 * minutes by a cron-job.org job -- NOT by the engine's own sweep
 * (syncAccount still skips proton rows) and NOT by a vercel cron.
 *
 * One run per account:
 *   1. load the session from proton_sessions, decrypt it, write it
 *      (0600) to <tmp>/.config/proton-cli/sessions/engine.json, and
 *      point HOME + XDG_CONFIG_HOME at the temp dir, so proton-cli
 *      reads and writes ONLY that session.
 *   2. `proton mail messages list --folder inbox --limit 25 --output
 *      json`, then fetch bodies (text, then html) for the ids the
 *      mirror does not have yet. A body that fails 3 times in-run
 *      goes up headers-only, loudly -- the backfill pass retries
 *      recent headers-only rows on later runs.
 *   3. ingest through SyncEngine.ingestProton -- the same upsert the
 *      laptop's POST /api/proton/ingest used, so a re-ingested
 *      message refreshes metadata and never erases a cached body.
 *   4. read the session file back: proton-cli rotates its tokens on
 *      refresh, and a run that does not re-save strands the next run
 *      on a dead token. Save only when the bytes changed.
 *   5. delete the temp dir, session file and all, in a finally.
 *
 * Loud failures, no silent fallback (standing rule):
 * - no session stored -> ProtonSessionMissingError naming the seed
 *   endpoint. The session is seeded once per account, from a working
 *   proton-cli login (the laptop's session files, or a QR login).
 * - proton-cli exit 2 (auth failed) -> the session is dead; a human
 *   re-login + re-seed is the only fix. No retry loop.
 * - stderr/stdout carrying a verify.proton.me URL -> human
 *   verification struck (it can strike at token refresh, not only at
 *   login). ProtonHumanVerificationError carries the URL; the run
 *   stops for that account and the URL lands in lastSyncError, so the
 *   shell's failing-accounts list shows it. Solving the page does not
 *   auto-resume this runner -- re-run the sync after solving, and
 *   re-seed if the session still fails.
 * - exit 5 / any other non-zero -> transient, recorded as an error
 *   outcome; the next cron run retries. One account's failure never
 *   stops the others.
 *
 * Rate: 500ms between message fetches, 2s between accounts -- the
 * laptop script's polite human rate, kept here on purpose (proton's
 * ToS permits automation indistinguishable from standard client
 * behavior; a burst is distinguishable).
 *
 * One runner per session, ever: proton-cli serializes session writes
 * with a lock file, but two runners on the same session (this engine
 * + a laptop sync) would still fight over token rotation. The laptop
 * sync is retired -- this sidecar is the only reader.
 */

import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { and, desc, eq, inArray } from 'drizzle-orm';
import type { EngineConfig } from './config.js';
import { decryptToken, encryptToken } from './crypto.js';
import type { Db } from './db/client.js';
import { accounts, messages, protonSessions } from './db/schema.js';
import type { MessageRow } from './envelope.js';
import { toProtonRow, type ProtonIngestMessage } from './proton-envelope.js';
import type { SyncEngine } from './sync.js';

/** the profile name inside the temp dir. One profile per run, one run
 *  per temp dir -- the name never collides with anything. */
export const PROTON_SIDECAR_PROFILE = 'engine';

/** list cap per account per run. The mirror is the cursor: ids already
 *  stored are skipped, so a run that lists 25 converges on the rest
 *  next run. Matches the laptop script's limit. */
export const PROTON_LIST_LIMIT = 25;

/** body fetch attempts inside one run before the message goes up
 *  headers-only. The laptop script spread these across runs with a
 *  state file; the sidecar has no disk state, so they run back to
 *  back with the polite delay between them. */
export const PROTON_BODY_ATTEMPTS = 3;

/** backfill: rows this fresh with no body get their bodies retried.
 *  Older headers-only rows are left alone -- after two days of failed
 *  fetches the headers-only state is the honest answer, not a retry
 *  waiting to happen. */
export const PROTON_BACKFILL_MAX_AGE_MS = 48 * 3_600_000;
export const PROTON_BACKFILL_PER_RUN = 5;

const BETWEEN_MESSAGES_MS = 500;
const BETWEEN_ACCOUNTS_MS = 2_000;

export interface ProtonCliResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type ProtonCliRunner = (
  args: string[],
  env: Record<string, string>,
) => Promise<ProtonCliResult>;

export interface ProtonSyncResult {
  account: string;
  skipped: boolean;
  listed: number;
  inserted: number;
  duplicates: number;
  headersOnly: string[];
  backfilled: number;
  /** set when the run died: the loud reason, also recorded as the
   *  account's lastSyncError. */
  error?: string;
  /** set when human verification struck: the page a human must solve. */
  verifyUrl?: string;
}

/** human verification struck mid-run. The URL is the fix: a human
 *  solves verify.proton.me, then the sync is re-run (and the session
 *  re-seeded if it still fails). */
export class ProtonHumanVerificationError extends Error {
  readonly verifyUrl: string;
  constructor(account: string, verifyUrl: string) {
    super(
      `proton human verification required for ${account}: solve ${verifyUrl} in a browser, then re-run the sync. ` +
        'solving the page does not auto-resume this runner.',
    );
    this.name = 'ProtonHumanVerificationError';
    this.verifyUrl = verifyUrl;
  }
}

/** no session stored for this account: seed one before syncing. */
export class ProtonSessionMissingError extends Error {
  constructor(account: string) {
    super(
      `no proton session stored for ${account} -- seed one first with POST /api/proton/sessions ` +
        '(from a working proton-cli login: the laptop session file, or a qr login). refusing to sync without a session.',
    );
    this.name = 'ProtonSessionMissingError';
  }
}

/** the proton-cli binary is not where config says it is. */
export class ProtonCliMissingError extends Error {
  constructor(bin: string, detail: string) {
    super(`proton-cli not found at "${bin}" (${detail}) -- the docker image pins it; a build without it cannot sync proton.`);
    this.name = 'ProtonCliMissingError';
  }
}

function defaultRunner(bin: string): ProtonCliRunner {
  return (args, env) =>
    new Promise((resolve, reject) => {
      execFile(bin, args, { env: { ...process.env, ...env }, timeout: 120_000, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
          reject(new ProtonCliMissingError(bin, (err as Error).message));
          return;
        }
        resolve({ code: err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0, stdout, stderr });
      });
    });
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** a verify.proton.me URL anywhere in proton-cli's output means human
 *  verification struck -- it can strike at token refresh, not only at
 *  login, so the check runs on every non-zero run, whatever the exit
 *  code. Returns the first URL found, or null. */
export function findVerifyUrl(text: string): string | null {
  const m = text.match(/https?:\/\/verify\.proton\.me[^\s"'<>]*/);
  return m ? m[0] : null;
}

function firstField(obj: Record<string, unknown>, names: string[]): unknown {
  for (const name of names) {
    const v = obj[name];
    if (v !== null && v !== undefined && v !== '') return v;
  }
  return null;
}

/** a list item's date -> ms epoch. proton-cli timestamps are unix
 *  seconds under a <verb>_time key; accept the candidates, plus an
 *  RFC 3339 string, and return null (loud skip) when none resolves.
 *  Never guess a date. Ported from the laptop sync script. */
export function messageDateMs(item: Record<string, unknown>): number | null {
  const raw = firstField(item, ['time', 'received_time', 'sent_time', 'date', 'timestamp', 'created_time']);
  if (raw === null) return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  const text = String(raw).trim();
  if (/^-?\d+$/.test(text)) {
    const n = Number(text);
    return n < 1e12 ? n * 1000 : n;
  }
  const parsed = Date.parse(text);
  return Number.isNaN(parsed) ? null : parsed;
}

function formatAddress(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const parts = value.map(formatAddress).filter((p): p is string => !!p);
    return parts.length > 0 ? parts.join('; ') : null;
  }
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    const addr = firstField(rec, ['address', 'email']);
    const name = firstField(rec, ['name', 'display_name']);
    if (addr && name) return `${name} <${addr}>`;
    if (addr) return String(addr);
    if (name) return String(name);
  }
  return String(value);
}

function toIngestMessage(item: Record<string, unknown>, account: string): ProtonIngestMessage | null {
  const id = typeof item['id'] === 'string' ? item['id'] : null;
  if (!id) return null;
  const dateMs = messageDateMs(item);
  if (dateMs === null) return null;
  const fromAddr = firstField(item, ['from_address', 'from', 'sender']);
  const fromName = firstField(item, ['from_name', 'sender_name']);
  let from = formatAddress(fromAddr);
  // proton-cli lists the sender as two keys (from_name + from_address):
  // join them into "Name <email>" so the envelope keeps the name. The
  // laptop script sent the bare address and lost the name on all 38
  // rows -- this is the fix, not a deviation. An address that already
  // carries a name ("<" present) is left alone.
  if (typeof fromAddr === 'string' && typeof fromName === 'string' && fromName.trim() !== '' && !fromAddr.includes('<')) {
    from = `${fromName.trim()} <${fromAddr.trim()}>`;
  }
  if (!from) return null;
  const to = formatAddress(firstField(item, ['to_address', 'to', 'recipients'])) ?? account;
  const labelsRaw = firstField(item, ['labels', 'label_ids', 'label_names']);
  const labels: string[] = [];
  if (Array.isArray(labelsRaw)) {
    for (const l of labelsRaw) {
      if (typeof l === 'string') labels.push(l);
      else if (l && typeof l === 'object') {
        const n = firstField(l as Record<string, unknown>, ['name']);
        if (typeof n === 'string') labels.push(n);
      }
    }
  } else if (typeof labelsRaw === 'string') labels.push(labelsRaw);
  let hasAttachment: boolean | undefined;
  const ha = firstField(item, ['has_attachments', 'has_attachment']);
  if (typeof ha === 'boolean') hasAttachment = ha;
  else {
    const count = firstField(item, ['attachment_count', 'num_attachments']);
    if (typeof count === 'number') hasAttachment = count > 0;
    else {
      const atts = firstField(item, ['attachments']);
      if (Array.isArray(atts)) hasAttachment = atts.length > 0;
    }
  }
  const conv = firstField(item, ['conversation_id', 'conversationId']);
  const snip = firstField(item, ['snippet', 'preview', 'body_preview']);
  return {
    id,
    conversationId: typeof conv === 'string' ? conv : undefined,
    date: dateMs,
    from,
    to,
    subject: typeof item['subject'] === 'string' ? item['subject'] : '',
    snippet: typeof snip === 'string' ? snip : undefined,
    labels: labels.length > 0 ? labels : undefined,
    hasAttachment,
  };
}

export interface ProtonSidecarDeps {
  cfg: EngineConfig;
  db: Db;
  sync: SyncEngine;
  /** injected in tests: the stub records calls and answers scripted output. */
  runCli?: ProtonCliRunner;
  /** injected in tests: skip the polite delays. */
  sleep?: (ms: number) => Promise<void>;
}

export class ProtonSidecar {
  private readonly cfg: EngineConfig;
  private readonly db: Db;
  private readonly sync: SyncEngine;
  private readonly runCli: ProtonCliRunner;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly running = new Set<string>();

  constructor(deps: ProtonSidecarDeps) {
    this.cfg = deps.cfg;
    this.db = deps.db;
    this.sync = deps.sync;
    this.runCli = deps.runCli ?? defaultRunner(deps.cfg.protonBin);
    this.sleep = deps.sleep ?? defaultSleep;
  }

  /** store (or replace) one account's session JSON, encrypted. The
   *  caller (POST /api/proton/sessions) ensures the proton account row
   *  exists first; this method only writes the session. */
  async saveSession(email: string, sessionJson: string): Promise<void> {
    if (!sessionJson || sessionJson.trim() === '') {
      throw new Error(`refusing to store an empty proton session for ${email}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(sessionJson);
    } catch {
      throw new Error(`the session for ${email} is not valid JSON -- refusing to store it`);
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`the session for ${email} is not a JSON object -- refusing to store it`);
    }
    const enc = encryptToken(sessionJson, this.cfg.tokenEncryptionKey);
    await this.db
      .insert(protonSessions)
      .values({ accountEmail: email, sessionEnc: enc })
      .onConflictDoUpdate({
        target: protonSessions.accountEmail,
        set: { sessionEnc: enc, updatedAt: new Date() },
      });
  }

  /** load one account's session JSON, decrypted. Null when nothing is
   *  stored -- the caller decides whether that is an error. */
  async loadSession(email: string): Promise<string | null> {
    const row = await this.db.query.protonSessions.findFirst({
      where: eq(protonSessions.accountEmail, email),
    });
    if (!row) return null;
    return decryptToken(row.sessionEnc, this.cfg.tokenEncryptionKey);
  }

  /** one account, one run. Never throws for a per-account failure: the
   *  outcome (ok or the loud error) is recorded in sync_state +
   *  accounts.lastSyncError and returned, so the cron trigger stays a
   *  202 and the failure surfaces where the shell shows it. */
  async syncAccount(email: string): Promise<ProtonSyncResult> {
    if (this.running.has(email)) {
      return { account: email, skipped: true, listed: 0, inserted: 0, duplicates: 0, headersOnly: [], backfilled: 0 };
    }
    this.running.add(email);
    try {
      return await this.runAccount(email);
    } finally {
      this.running.delete(email);
    }
  }

  /** every proton account that has a session stored. Accounts without
   *  one are reported (and recorded as errors) rather than silently
   *  skipped -- an enrolled account with no session is a setup gap,
   *  not a quiet nothing. One account's failure never stops the
   *  others. */
  async syncAll(): Promise<ProtonSyncResult[]> {
    const all = await this.db.query.accounts.findMany();
    const proton = all.filter((a) => a.provider === 'proton').map((a) => a.email);
    const results: ProtonSyncResult[] = [];
    for (const email of proton) {
      results.push(await this.syncAccount(email));
      await this.sleep(BETWEEN_ACCOUNTS_MS);
    }
    return results;
  }

  private async runAccount(email: string): Promise<ProtonSyncResult> {
    const fail = async (error: Error, verifyUrl?: string): Promise<ProtonSyncResult> => {
      const detail = error.message;
      console.error(`[proton] ${email}: FAILED -- ${detail}`);
      await this.sync.recordProtonOutcome(email, 'error', detail).catch(() => undefined);
      return {
        account: email,
        skipped: false,
        listed: 0,
        inserted: 0,
        duplicates: 0,
        headersOnly: [],
        backfilled: 0,
        error: detail,
        verifyUrl,
      };
    };

    let sessionJson: string | null;
    try {
      sessionJson = await this.loadSession(email);
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      return fail(
        new Error(
          `stored proton session for ${email} will not decrypt (${detail}) -- re-seed it with POST /api/proton/sessions`,
        ),
      );
    }
    if (sessionJson === null) return fail(new ProtonSessionMissingError(email));

    // the temp profile dir: proton-cli reads its config from
    // $XDG_CONFIG_HOME or $HOME/.config, so both point at the same
    // temp tree and the session file is the only thing in it. The
    // dir (session file included) is deleted in the finally below.
    const tmp = await mkdtemp(join(tmpdir(), 'proton-sidecar-'));
    const configHome = join(tmp, '.config');
    const sessionPath = join(configHome, 'proton-cli', 'sessions', `${PROTON_SIDECAR_PROFILE}.json`);
    try {
      await mkdir(join(configHome, 'proton-cli', 'sessions'), { recursive: true });
      await writeFile(sessionPath, sessionJson, { mode: 0o600 });
      await chmod(sessionPath, 0o600);
      const env: Record<string, string> = {
        HOME: tmp,
        XDG_CONFIG_HOME: configHome,
        // proton-cli must never wait on a prompt or phone home for an
        // update in this job: a run that cannot ask fails loudly
        // instead of hanging.
        PROTON_NO_INPUT: '1',
        PROTON_NO_UPDATE_CHECK: '1',
      };
      const run = (args: string[]) => this.runCli(args, env);

      const list = await run([
        '--profile', PROTON_SIDECAR_PROFILE,
        'mail', 'messages', 'list',
        '--folder', 'inbox',
        '--limit', String(PROTON_LIST_LIMIT),
        '--output', 'json',
      ]);
      const verifyUrl = findVerifyUrl(`${list.stdout}\n${list.stderr}`);
      if (verifyUrl) return fail(new ProtonHumanVerificationError(email, verifyUrl), verifyUrl);
      if (list.code === 2) {
        return fail(
          new Error(
            `proton session dead for ${email}: proton-cli exit 2 (auth failed)${list.stderr ? ` -- proton said: ${list.stderr.slice(0, 300)}` : ''}. ` +
              're-login with proton-cli and re-seed the session with POST /api/proton/sessions. no retry loop.',
          ),
        );
      }
      if (list.code !== 0) {
        return fail(
          new Error(
            `proton list failed for ${email}: exit ${list.code} (transient -- network or rate limit)${list.stderr ? ` -- proton said: ${list.stderr.slice(0, 300)}` : ''}. next run retries.`,
          ),
        );
      }
      let envelope: unknown;
      try {
        envelope = JSON.parse(list.stdout);
      } catch {
        return fail(
          new Error(
            `proton list for ${email} returned non-JSON output (head: ${list.stdout.slice(0, 200)}). the cli's output shape changed -- fix the parser, do not guess.`,
          ),
        );
      }
      const items = (envelope as { messages?: unknown }).messages;
      if (!Array.isArray(items)) {
        return fail(new Error(`proton list for ${email} returned JSON without a messages array (keys: ${Object.keys((envelope as Record<string, unknown>) ?? {}).join(', ')}). fix the parser, do not guess.`));
      }
      console.log(`[proton] ${email}: listed ${items.length} messages`);

      // the mirror is the cursor: only ids not already stored need a
      // body fetch. Unknown ids are fetched even when the list item
      // lacks a usable date -- the ingest mapping refuses those
      // loudly below, per message, instead of failing the run.
      const ids = items
        .map((m) => (m && typeof m === 'object' ? (m as Record<string, unknown>)['id'] : null))
        .filter((id): id is string => typeof id === 'string');
      const known = new Set<string>();
      if (ids.length > 0) {
        const found = await this.db
          .select({ gmailId: messages.gmailId })
          .from(messages)
          .where(and(eq(messages.accountEmail, email), inArray(messages.gmailId, ids)));
        for (const f of found) known.add(f.gmailId);
      }
      const fresh = items.filter(
        (m): m is Record<string, unknown> =>
          !!m && typeof m === 'object' && typeof (m as Record<string, unknown>)['id'] === 'string' && !known.has((m as Record<string, unknown>)['id'] as string),
      );
      console.log(`[proton] ${email}: ${fresh.length} new, ${items.length - fresh.length} already in the mirror`);

      const rows: MessageRow[] = [];
      const headersOnly: string[] = [];
      for (const item of fresh) {
        const id = item['id'] as string;
        const base = toIngestMessage(item, email);
        if (!base) {
          console.error(
            `[proton] ${email}: message ${id} has no usable date or sender field, skipped (keys: ${Object.keys(item).join(', ')}). fix the mapping, do not guess.`,
          );
          continue;
        }
        const body = await this.fetchBody(email, run, id);
        if (body.dead) {
          return fail(
            new Error(
              `proton session dead for ${email} while fetching a body: proton-cli exit 2. re-login with proton-cli and re-seed the session with POST /api/proton/sessions. no retry loop.`,
            ),
          );
        }
        if (body.verifyUrl) return fail(new ProtonHumanVerificationError(email, body.verifyUrl), body.verifyUrl);
        if (body.text === null) {
          console.error(`[proton] ${email}: text body failed for ${id} ${PROTON_BODY_ATTEMPTS} times, sending HEADERS ONLY (no body).`);
          headersOnly.push(id);
        }
        rows.push(toProtonRow({ ...base, bodyText: body.text, bodyHtml: body.html }));
        await this.sleep(BETWEEN_MESSAGES_MS);
      }

      // backfill: recent headers-only rows get their bodies retried,
      // whether or not this run found new mail.
      const backfilled = await this.backfillBodies(email, run);

      let inserted = 0;
      let duplicates = 0;
      if (rows.length > 0) {
        const out = await this.sync.ingestProton(email, rows);
        inserted = out.inserted;
        duplicates = out.duplicates;
      } else {
        // no new mail: still record the run, so lastSyncAt advances
        // and the account reads as synced, not stale.
        await this.sync.recordProtonOutcome(email, 'ok', null);
      }
      console.log(
        `[proton] ${email}: done -- listed ${items.length}, inserted ${inserted}, duplicates ${duplicates}, headers-only ${headersOnly.length}, backfilled ${backfilled}`,
      );

      // the session may have rotated (token refresh): read it back and
      // re-save ONLY when the bytes changed, so a run that did not
      // touch the session leaves the stored row alone.
      const after = await readFile(sessionPath, 'utf8').catch(() => null);
      if (after !== null && after !== sessionJson) {
        await this.saveSession(email, after);
        console.log(`[proton] ${email}: session rotated, saved back to proton_sessions`);
      }
      return {
        account: email,
        skipped: false,
        listed: items.length,
        inserted,
        duplicates,
        headersOnly,
        backfilled,
      };
    } catch (e) {
      if (e instanceof ProtonCliMissingError) return fail(e);
      if (e instanceof ProtonHumanVerificationError) return fail(e, e.verifyUrl);
      const detail = e instanceof Error ? e.message : String(e);
      return fail(new Error(`proton sync for ${email} failed unexpectedly: ${detail}`));
    } finally {
      // the temp dir holds the live session file: remove it always,
      // even when the run failed halfway.
      await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /** fetch one message's bodies: text first, html second. Returns the
   *  bodies, or null text when every attempt failed (headers-only).
   *  A dead session or HV mid-fetch is flagged, never retried. */
  private async fetchBody(
    email: string,
    run: (args: string[]) => Promise<ProtonCliResult>,
    id: string,
  ): Promise<{ text: string | null; html: string | null; dead: boolean; verifyUrl: string | null }> {
    let text: string | null = null;
    let lastCode = 0;
    for (let attempt = 1; attempt <= PROTON_BODY_ATTEMPTS; attempt++) {
      const res = await run(['--profile', PROTON_SIDECAR_PROFILE, 'mail', 'messages', 'get', id, '--body-only']);
      const verifyUrl = findVerifyUrl(`${res.stdout}\n${res.stderr}`);
      if (verifyUrl) return { text: null, html: null, dead: false, verifyUrl };
      if (res.code === 2) return { text: null, html: null, dead: true, verifyUrl: null };
      if (res.code === 0) {
        text = res.stdout;
        break;
      }
      lastCode = res.code;
      if (attempt < PROTON_BODY_ATTEMPTS) await this.sleep(BETWEEN_MESSAGES_MS);
    }
    if (text === null) {
      console.error(`[proton] ${email}: text body failed for ${id} (last exit ${lastCode}), attempt ${PROTON_BODY_ATTEMPTS}/${PROTON_BODY_ATTEMPTS}.`);
      return { text: null, html: null, dead: false, verifyUrl: null };
    }
    let html: string | null = null;
    const htmlRes = await run(['--profile', PROTON_SIDECAR_PROFILE, 'mail', 'messages', 'get', id, '--body-only', '--render', 'html']);
    const verifyUrl = findVerifyUrl(`${htmlRes.stdout}\n${htmlRes.stderr}`);
    if (verifyUrl) return { text, html: null, dead: false, verifyUrl };
    if (htmlRes.code === 2) return { text, html: null, dead: true, verifyUrl: null };
    if (htmlRes.code === 0) html = htmlRes.stdout;
    else console.error(`[proton] ${email}: html body failed for ${id} (exit ${htmlRes.code}), sending text only.`);
    return { text, html, dead: false, verifyUrl: null };
  }

  /** retry bodies for recent headers-only rows of this account.
   *  Returns how many rows got a body. A row whose fetch fails stays
   *  headers-only for the next run; rows older than the window are
   *  never retried. */
  private async backfillBodies(
    email: string,
    run: (args: string[]) => Promise<ProtonCliResult>,
  ): Promise<number> {
    const cutoff = Date.now() - PROTON_BACKFILL_MAX_AGE_MS;
    const rows = await this.db
      .select()
      .from(messages)
      .where(eq(messages.accountEmail, email))
      .orderBy(desc(messages.internalDate))
      .limit(50);
    const candidates = rows.filter(
      (r) => r.bodyFetchedAt === null && r.createdAt !== null && r.createdAt.getTime() >= cutoff,
    ).slice(0, PROTON_BACKFILL_PER_RUN);
    let backfilled = 0;
    for (const row of candidates) {
      const body = await this.fetchBody(email, run, row.gmailId);
      if (body.dead || body.verifyUrl || body.text === null) {
        // a dead session or HV here must not fail the whole run: the
        // new-mail pass already ingested. Log it and stop backfilling.
        if (body.dead) console.error(`[proton] ${email}: session died during backfill -- stopping backfill for this run.`);
        if (body.verifyUrl) console.error(`[proton] ${email}: human verification struck during backfill -- stopping backfill for this run.`);
        break;
      }
      await this.db
        .update(messages)
        .set({ bodyText: body.text, bodyHtml: body.html, bodyFetchedAt: new Date(), updatedAt: new Date() })
        .where(and(eq(messages.accountEmail, email), eq(messages.gmailId, row.gmailId)));
      backfilled++;
      await this.sleep(BETWEEN_MESSAGES_MS);
    }
    return backfilled;
  }
}
