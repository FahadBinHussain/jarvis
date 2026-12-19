/**
 * Instant mail, per provider -- the push half that used to be poll-only.
 *
 * - outlook: microsoft graph change-notification subscriptions on
 *   me/messages. graph POSTs /outlook-webhook (public through the api
 *   passthrough; the clientState on every notification is verified
 *   here, derived from the shared secret so no new env var is needed)
 *   and the notification triggers the same delta sync the sweep runs.
 *   subscriptions live <7 days, so a renew loop re-checks every 6h and
 *   renews anything expiring within a day. the 5-minute catch-up sweep
 *   stays as the LABELED fallback: it heals notifications missed while
 *   the host slept, it is not the primary path anymore.
 * - yahoo: a persistent IMAP IDLE connection per seeded account.
 *   imapflow's auto-idle emits 'exists' when new mail lands; that
 *   triggers the normal yahoo sync (its own short-lived connection).
 *   the idle connection is recycled every 25 minutes (IDLE must be
 *   re-issued before the 29-minute RFC limit) and reconnects with
 *   backoff on drops, loudly. the 10-minute cron stays as the LABELED
 *   fallback. accounts with no stored app password are dark by
 *   decision: logged once, no loop, no retry storm.
 * - proton: no push exists (no public api, bridge is local + paid),
 *   so the honest best is a fast poll loop in-engine instead of the
 *   10-minute cron. a tick that finds the previous run still going is
 *   skipped and logged; failures log loudly and the next tick retries.
 *   the 10-minute cron stays as the LABELED backup.
 *
 * every loop is started from main() only, never from buildApp, so
 * tests import this file without opening connections.
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import type { ImapFlow } from 'imapflow';
import type { EngineConfig } from './config.js';
import type { Db } from './db/client.js';
import { accounts, yahooCredentials } from './db/schema.js';
import { eq } from 'drizzle-orm';
import type { GraphClient } from './microsoft.js';
import type { ProtonSidecar } from './proton-sidecar.js';
import type { SyncEngine } from './sync.js';
import type { YahooImap } from './yahoo-imap.js';

const DAY_MS = 24 * 3_600_000;
/** graph caps message subscriptions at 10080 minutes; stay a day under. */
export const OUTLOOK_SUBSCRIPTION_TTL_MS = 6 * DAY_MS;
export const OUTLOOK_RENEW_CHECK_MS = 6 * 3_600_000;
export const YAHOO_IDLE_RECYCLE_MS = 25 * 60_000;
export const PROTON_FAST_POLL_DEFAULT_MS = 20_000;

export function outlookWebhookUrl(cfg: EngineConfig): string {
  return (cfg.outlookWebhookUrl ?? '').trim() || 'https://wopr.onrender.com/outlook-webhook';
}

/** the clientState graph echoes back on every notification. derived
 *  from the shared secret: unguessable without it, stable across
 *  restarts, and no new env var for the operator to set. */
export function outlookClientState(cfg: EngineConfig): string {
  return createHash('sha256').update(`${cfg.sharedSecret}:outlook-webhook`).digest('hex');
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

export interface OutlookSubscriptionState {
  id: string | null;
  expiration: string | null;
  lastNotificationAt: string | null;
  lastError: string | null;
}

interface GraphSubscription {
  id: string;
  resource?: string;
  notificationUrl?: string;
  expirationDateTime?: string;
}

export interface OutlookDeps {
  cfg: EngineConfig;
  listOutlookAccounts: () => Promise<string[]>;
  graphCall: <T>(email: string, method: string, path: string, body?: unknown) => Promise<T>;
  syncAccount: (email: string, reason: string) => Promise<void>;
  now?: () => number;
}

export class OutlookSubscriptions {
  private readonly state = new Map<string, OutlookSubscriptionState>();
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly deps: OutlookDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  status(): Record<string, OutlookSubscriptionState> {
    return Object.fromEntries(this.state);
  }

  /** create or renew one account's subscription. never throws: the
   *  outcome lands in state + the log, and the sweep fallback keeps
   *  mail flowing either way (labeled, see header). */
  async ensureAccount(email: string): Promise<void> {
    const url = outlookWebhookUrl(this.deps.cfg);
    const expiry = new Date(this.now() + OUTLOOK_SUBSCRIPTION_TTL_MS).toISOString();
    const entry: OutlookSubscriptionState =
      this.state.get(email) ?? { id: null, expiration: null, lastNotificationAt: null, lastError: null };
    this.state.set(email, entry);
    try {
      const existing = await this.deps.graphCall<{ value?: GraphSubscription[] }>(
        email,
        'GET',
        '/subscriptions',
      );
      const mine = (existing.value ?? []).find(
        (s) => s.notificationUrl === url && (s.resource ?? '').toLowerCase().includes('messages'),
      );
      if (mine) {
        entry.id = mine.id;
        entry.expiration = mine.expirationDateTime ?? null;
        const expMs = mine.expirationDateTime ? Date.parse(mine.expirationDateTime) : 0;
        if (expMs - this.now() > DAY_MS) {
          entry.lastError = null;
          return;
        }
        const renewed = await this.deps.graphCall<GraphSubscription>(
          email,
          'PATCH',
          `/subscriptions/${mine.id}`,
          { expirationDateTime: expiry },
        );
        entry.expiration = renewed.expirationDateTime ?? expiry;
        entry.lastError = null;
        console.log(`[outlook-webhook] ${email}: subscription renewed until ${entry.expiration}`);
        return;
      }
      const created = await this.deps.graphCall<GraphSubscription>(email, 'POST', '/subscriptions', {
        changeType: 'created,updated,deleted',
        notificationUrl: url,
        resource: 'me/messages',
        expirationDateTime: expiry,
        clientState: outlookClientState(this.deps.cfg),
      });
      entry.id = created.id;
      entry.expiration = created.expirationDateTime ?? expiry;
      entry.lastError = null;
      console.log(`[outlook-webhook] ${email}: subscription created until ${entry.expiration}`);
    } catch (e) {
      entry.lastError = e instanceof Error ? e.message : String(e);
      console.error(
        `[outlook-webhook] ${email}: subscription ensure FAILED -- ${entry.lastError} ` +
          '(the 5-minute sweep fallback still syncs this account; instant is off until this succeeds)',
      );
    }
  }

  async ensureAll(): Promise<void> {
    let emails: string[];
    try {
      emails = await this.deps.listOutlookAccounts();
    } catch (e) {
      console.error(`[outlook-webhook] listing outlook accounts FAILED -- ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    for (const email of emails) await this.ensureAccount(email);
    const ok = [...this.state.values()].filter((s) => s.id && !s.lastError).length;
    console.log(`[outlook-webhook] subscriptions: ${ok}/${emails.length} outlook accounts instant`);
  }

  /** one graph notification POST. returns how many notifications were
   *  accepted; a bad clientState is refused loudly, never synced. */
  handleNotification(body: unknown): { accepted: number; refused: number } {
    const value = (body as { value?: unknown[] } | null)?.value;
    if (!Array.isArray(value)) return { accepted: 0, refused: 0 };
    const expected = outlookClientState(this.deps.cfg);
    let accepted = 0;
    let refused = 0;
    for (const raw of value) {
      const n = raw as {
        subscriptionId?: string;
        clientState?: string;
        lifecycleEvent?: string;
      };
      if (!n.clientState || !safeEqual(n.clientState, expected)) {
        refused++;
        console.error('[outlook-webhook] notification with bad clientState refused');
        continue;
      }
      const email = [...this.state.entries()].find(([, s]) => s.id === n.subscriptionId)?.[0];
      if (n.lifecycleEvent) {
        console.error(`[outlook-webhook] lifecycle ${n.lifecycleEvent} for ${email ?? 'unknown account'} -- re-ensuring subscriptions`);
        void this.ensureAll();
        accepted++;
        continue;
      }
      if (!email) {
        refused++;
        console.error(`[outlook-webhook] notification for unknown subscription ${n.subscriptionId ?? '?'} -- re-ensuring`);
        void this.ensureAll();
        continue;
      }
      const entry = this.state.get(email);
      if (entry) entry.lastNotificationAt = new Date(this.now()).toISOString();
      accepted++;
      void this.deps.syncAccount(email, 'outlook-webhook').catch((e: unknown) => {
        console.error(`[outlook-webhook] sync for ${email} threw: ${e instanceof Error ? e.message : String(e)}`);
      });
    }
    return { accepted, refused };
  }

  start(): void {
    void this.ensureAll();
    this.timer = setInterval(() => void this.ensureAll(), OUTLOOK_RENEW_CHECK_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

// ---- yahoo idle -----------------------------------------------------------

export interface YahooIdleState {
  connected: boolean;
  lastEventAt: string | null;
  lastError: string | null;
  reconnects: number;
}

export interface YahooIdleDeps {
  listSeededAccounts: () => Promise<string[]>;
  loadPassword: (email: string) => Promise<string | null>;
  createIdleClient: (email: string, appPassword: string) => ImapFlow;
  syncAccount: (email: string) => Promise<unknown>;
  sleep?: (ms: number) => Promise<void>;
  recycleMs?: number;
}

export class YahooIdle {
  private readonly state = new Map<string, YahooIdleState>();
  private stopped = false;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly deps: YahooIdleDeps) {
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  status(): Record<string, YahooIdleState> {
    return Object.fromEntries(this.state);
  }

  async start(): Promise<void> {
    let emails: string[];
    try {
      emails = await this.deps.listSeededAccounts();
    } catch (e) {
      console.error(`[yahoo-idle] listing seeded accounts FAILED -- ${e instanceof Error ? e.message : String(e)} (the 10-minute cron fallback still syncs yahoo)`);
      return;
    }
    console.log(`[yahoo-idle] starting IDLE for ${emails.length} seeded yahoo account(s)`);
    for (const email of emails) void this.loop(email);
  }

  stop(): void {
    this.stopped = true;
  }

  private async loop(email: string): Promise<void> {
    const entry: YahooIdleState = { connected: false, lastEventAt: null, lastError: null, reconnects: 0 };
    this.state.set(email, entry);
    let backoffMs = 30_000;
    while (!this.stopped) {
      let client: ImapFlow | null = null;
      try {
        const password = await this.deps.loadPassword(email);
        if (password === null) {
          entry.lastError = 'no app password stored -- dark by decision, IDLE not started';
          console.log(`[yahoo-idle] ${email}: ${entry.lastError}`);
          return;
        }
        client = this.deps.createIdleClient(email, password);
        const closed = new Promise<void>((resolve) => {
          client?.once('close', () => resolve());
          client?.once('error', (e: unknown) => {
            entry.lastError = e instanceof Error ? e.message : String(e);
            resolve();
          });
        });
        client.on('exists', () => {
          entry.lastEventAt = new Date().toISOString();
          console.log(`[yahoo-idle] ${email}: new mail event -- syncing now`);
          void this.deps.syncAccount(email).catch((e: unknown) => {
            console.error(`[yahoo-idle] sync for ${email} threw: ${e instanceof Error ? e.message : String(e)}`);
          });
        });
        await client.connect();
        await client.mailboxOpen('INBOX');
        entry.connected = true;
        entry.lastError = null;
        backoffMs = 30_000;
        console.log(`[yahoo-idle] ${email}: IDLE connected`);
        // recycle before the 29-minute IDLE limit, or when the
        // connection drops -- whichever comes first.
        await Promise.race([closed, this.sleep(this.deps.recycleMs ?? YAHOO_IDLE_RECYCLE_MS)]);
        entry.connected = false;
        await client.logout().catch(() => undefined);
        if (!this.stopped) entry.reconnects++;
      } catch (e) {
        entry.connected = false;
        entry.lastError = e instanceof Error ? e.message : String(e);
        const authFailed =
          typeof e === 'object' && e !== null && (e as { authenticationFailed?: unknown }).authenticationFailed === true;
        console.error(
          `[yahoo-idle] ${email}: ${authFailed ? 'auth rejected -- not retrying, re-seed the app password' : `connection failed -- ${entry.lastError}; reconnecting in ${Math.round(backoffMs / 1000)}s (the 10-minute cron fallback still syncs)`}`,
        );
        if (authFailed) return;
        await client?.logout().catch(() => undefined);
        if (!this.stopped) {
          entry.reconnects++;
          await this.sleep(backoffMs);
          backoffMs = Math.min(backoffMs * 2, 5 * 60_000);
        }
      }
    }
  }
}

// ---- proton fast poll -----------------------------------------------------

export interface ProtonPollState {
  intervalMs: number;
  lastTickAt: string | null;
  lastError: string | null;
  skippedTicks: number;
}

export class ProtonFastPoll {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  readonly state: ProtonPollState;

  constructor(
    private readonly syncAll: () => Promise<unknown>,
    intervalMs: number = PROTON_FAST_POLL_DEFAULT_MS,
  ) {
    this.state = { intervalMs, lastTickAt: null, lastError: null, skippedTicks: 0 };
  }

  async tick(): Promise<void> {
    if (this.running) {
      this.state.skippedTicks++;
      return;
    }
    this.running = true;
    this.state.lastTickAt = new Date().toISOString();
    try {
      await this.syncAll();
      this.state.lastError = null;
    } catch (e) {
      this.state.lastError = e instanceof Error ? e.message : String(e);
      console.error(`[proton-poll] fast poll FAILED -- ${this.state.lastError} (next tick retries; the 10-minute cron is the labeled backup)`);
    } finally {
      this.running = false;
    }
  }

  start(): void {
    if (this.state.intervalMs <= 0) {
      console.log('[proton-poll] disabled by config (PROTON_FAST_POLL_MS=0) -- cron poll only');
      return;
    }
    console.log(`[proton-poll] fast poll every ${this.state.intervalMs / 1000}s (proton has no push; this is the near-instant path)`);
    this.timer = setInterval(() => void this.tick(), this.state.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

// ---- wiring ---------------------------------------------------------------

export interface InstantManager {
  outlook: OutlookSubscriptions;
  yahooIdle: YahooIdle;
  protonPoll: ProtonFastPoll;
  start: () => void;
  stop: () => void;
  status: () => unknown;
}

export function createInstantManager(deps: {
  cfg: EngineConfig;
  db: Db;
  sync: SyncEngine;
  graph: GraphClient;
  proton: ProtonSidecar;
  yahoo: YahooImap;
}): InstantManager {
  const { cfg, db, sync, graph, proton, yahoo } = deps;
  const outlook = new OutlookSubscriptions({
    cfg,
    listOutlookAccounts: async () => {
      const rows = await db.query.accounts.findMany({
        where: eq(accounts.provider, 'outlook'),
        columns: { email: true },
      });
      return rows.map((r) => r.email);
    },
    graphCall: (email, method, path, body) => graph.call(email, 'graph.subscriptions', method, path, body),
    // all folders, not just inbox: a notification fires for junk
    // arrivals too, and an inbox-only delta would leave that mail
    // waiting for the 30-minute full sweep -- measured live
    // 2026-12-19, test mail junked and invisible until then.
    syncAccount: (email, reason) => sync.syncAccount(email, reason, { outlookFolders: 'all' }),
  });
  const yahooIdle = new YahooIdle({
    listSeededAccounts: async () => {
      const rows = await db
        .select({ email: yahooCredentials.accountEmail })
        .from(yahooCredentials)
        .innerJoin(accounts, eq(accounts.email, yahooCredentials.accountEmail))
        .where(eq(accounts.provider, 'yahoo'));
      return rows.map((r) => r.email);
    },
    loadPassword: async (email) => (await yahoo.loadCredentials(email))?.appPassword ?? null,
    createIdleClient: (email, password) => yahoo.createIdleClient(email, password),
    syncAccount: (email) => yahoo.syncAccount(email),
  });
  const protonPoll = new ProtonFastPoll(
    () => proton.syncAll(),
    cfg.protonFastPollMs ?? PROTON_FAST_POLL_DEFAULT_MS,
  );
  return {
    outlook,
    yahooIdle,
    protonPoll,
    start: () => {
      outlook.start();
      if (cfg.yahooIdleEnabled !== false) void yahooIdle.start();
      else console.log('[yahoo-idle] disabled by config (YAHOO_IDLE=0) -- cron poll only');
      protonPoll.start();
    },
    stop: () => {
      outlook.stop();
      yahooIdle.stop();
      protonPoll.stop();
    },
    status: () => ({
      outlook: outlook.status(),
      yahooIdle: yahooIdle.status(),
      protonPoll: protonPoll.state,
      fallbacks: {
        outlook: '5-minute catch-up sweep (labeled fallback)',
        yahoo: '10-minute cron (labeled fallback)',
        proton: '10-minute cron (labeled backup)',
      },
    }),
  };
}
