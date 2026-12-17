/**
 * A thin Gmail REST client, handwritten over fetch instead of a generated
 * SDK: the surface used here is a dozen endpoints (reads, the sync calls,
 * and the gmail.modify writes), and a direct client makes the quota
 * accounting (units per call, spent through the per-account queue) exact
 * instead of estimated.
 *
 * Access tokens are minted from the stored refresh token and cached in
 * memory until shortly before they expire. Refresh tokens never leave
 * this module except inside the token-exchange request to Google.
 */

import type { EngineConfig } from './config.js';
import type { GmailMessage } from './envelope.js';
import { quotaUnitsSpent } from './metrics.js';
import { QUOTA_COST, QuotaError, getQueue, isQuotaError } from './quota.js';

const BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

const TRANSIENT = /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|EPIPE|socket hang up|fetch failed|TLS/i;
const RETRYABLE_STATUS = new Set([500, 502, 503, 504]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class GmailApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'GmailApiError';
  }
}

interface HistoryRecord {
  id?: string;
  messagesAdded?: { message?: { id?: string; threadId?: string } }[];
  messagesDeleted?: { message?: { id?: string } }[];
  labelsAdded?: { message?: { id?: string }; labelIds?: string[] }[];
  labelsRemoved?: { message?: { id?: string }; labelIds?: string[] }[];
}

export interface HistoryPage {
  history?: HistoryRecord[];
  nextPageToken?: string;
  historyId?: string;
}

export class GmailClient {
  private tokenCache = new Map<string, { token: string; exp: number }>();

  constructor(
    private readonly cfg: EngineConfig,
    private readonly refreshTokenFor: (email: string) => Promise<string>,
  ) {}

  private async accessToken(email: string): Promise<string> {
    const hit = this.tokenCache.get(email);
    if (hit && Date.now() < hit.exp) return hit.token;
    const refreshToken = await this.refreshTokenFor(email);
    const res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: this.cfg.googleClientId,
        client_secret: this.cfg.googleClientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      }),
    });
    const body = await res.text();
    if (!res.ok) {
      throw new GmailApiError(
        res.status,
        `token refresh for ${email} failed (${res.status}): ${body.replace(/\s+/g, ' ').slice(0, 300)}. ` +
          'the stored grant is likely revoked -- re-enroll the account from /enroll.',
      );
    }
    const parsed = JSON.parse(body) as { access_token?: string; expires_in?: number };
    if (!parsed.access_token) throw new Error(`token refresh for ${email} returned no access_token`);
    this.tokenCache.set(email, {
      token: parsed.access_token,
      exp: Date.now() + Math.max(30, (parsed.expires_in ?? 3600) - 60) * 1000,
    });
    return parsed.access_token;
  }

  /** one Gmail call: paced by the account queue, quota-metered, quota and
   *  transient failures handled the way the local inbox learned to.
   *  passing `jsonBody` makes it a POST with that JSON body (the write
   *  endpoints); without one it stays the GET every read path uses. */
  private async call<T>(email: string, methodClass: string, cost: number, path: string, jsonBody?: unknown): Promise<T> {
    const queue = getQueue(email);
    return queue.enqueue(async () => {
      const token = await this.accessToken(email);
      let lastError: Error | null = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt > 0) await sleep(200 * 2 ** (attempt - 1));
        let res: Response;
        let body: string;
        try {
          res = await fetch(
            `${BASE}${path}`,
            jsonBody === undefined
              ? { headers: { authorization: `Bearer ${token}` } }
              : {
                  method: 'POST',
                  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
                  body: JSON.stringify(jsonBody),
                },
          );
          body = await res.text();
        } catch (e) {
          const detail = e instanceof Error ? e.message : String(e);
          lastError = new Error(`gmail transport for ${email}: ${detail}`);
          if (!TRANSIENT.test(detail)) throw lastError;
          continue;
        }
        quotaUnitsSpent.inc({ account: email, method: methodClass }, cost);
        if (!res.ok) {
          const trimmed = body.replace(/\s+/g, ' ').slice(0, 300);
          if (isQuotaError(res.status, body)) {
            const err = new QuotaError(`gmail quota for ${email} (${res.status}): ${trimmed}`);
            const retryAfter = res.headers.get('retry-after');
            if (retryAfter && !Number.isNaN(Number(retryAfter))) err.retryAfterSec = Number(retryAfter);
            throw err;
          }
          const apiErr = new GmailApiError(res.status, `gmail api ${res.status} for ${email}: ${trimmed}`);
          if (!RETRYABLE_STATUS.has(res.status)) throw apiErr;
          lastError = apiErr;
          continue;
        }
        return (body ? JSON.parse(body) : {}) as T;
      }
      throw lastError ?? new Error(`gmail call for ${email} failed without an error object`);
    }, cost);
  }

  async getProfile(email: string): Promise<{ emailAddress: string; historyId: string; messagesTotal: number }> {
    const p = await this.call<{ emailAddress?: string; historyId?: string; messagesTotal?: number }>(
      email,
      'profile',
      QUOTA_COST.profile,
      '/profile',
    );
    if (!p.emailAddress || !p.historyId) {
      throw new Error(`gmail profile for ${email} came back without emailAddress/historyId`);
    }
    return { emailAddress: p.emailAddress, historyId: p.historyId, messagesTotal: p.messagesTotal ?? 0 };
  }

  async watch(email: string): Promise<{ historyId: string; expiration: number }> {
    const queue = getQueue(email);
    return queue.enqueue(async () => {
      const token = await this.accessToken(email);
      const res = await fetch(`${BASE}/watch`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ topicName: this.cfg.pubsubTopic, labelIds: ['INBOX'] }),
      });
      const body = await res.text();
      quotaUnitsSpent.inc({ account: email, method: 'watch' }, QUOTA_COST.watch);
      if (!res.ok) {
        if (isQuotaError(res.status, body)) throw new QuotaError(`gmail watch quota for ${email}: ${body.slice(0, 200)}`);
        throw new GmailApiError(res.status, `gmail watch for ${email} failed (${res.status}): ${body.replace(/\s+/g, ' ').slice(0, 300)}`);
      }
      const parsed = JSON.parse(body) as { historyId?: string; expiration?: string };
      if (!parsed.historyId || !parsed.expiration) {
        throw new Error(`gmail watch for ${email} returned no historyId/expiration`);
      }
      return { historyId: parsed.historyId, expiration: Number(parsed.expiration) };
    }, QUOTA_COST.watch);
  }

  async listHistory(email: string, startHistoryId: string, pageToken?: string): Promise<HistoryPage> {
    const qs = new URLSearchParams({ startHistoryId });
    // gmail wants historyTypes as REPEATED params; one comma-joined value is
    // rejected 400 as a single invalid enum (hit live 2026-11-09: every
    // incremental sync failed, which also starved watch registration).
    for (const t of ['messageAdded', 'messageDeleted', 'labelAdded', 'labelRemoved']) qs.append('historyTypes', t);
    if (pageToken) qs.set('pageToken', pageToken);
    return this.call<HistoryPage>(email, 'history.list', QUOTA_COST.historyList, `/history?${qs.toString()}`);
  }

  async listMessageIds(email: string, maxResults: number, pageToken?: string): Promise<{ ids: string[]; nextPageToken?: string }> {
    const qs = new URLSearchParams({ maxResults: String(maxResults) });
    if (pageToken) qs.set('pageToken', pageToken);
    const page = await this.call<{ messages?: { id: string }[]; nextPageToken?: string }>(
      email,
      'messages.list',
      QUOTA_COST.messagesList,
      `/messages?${qs.toString()}`,
    );
    return { ids: (page.messages ?? []).map((m) => m.id), nextPageToken: page.nextPageToken };
  }

  async getMessageMetadata(email: string, id: string): Promise<GmailMessage> {
    const qs = new URLSearchParams({
      format: 'metadata',
      metadataHeaders: 'Subject',
    });
    qs.append('metadataHeaders', 'From');
    qs.append('metadataHeaders', 'To');
    qs.append('metadataHeaders', 'Date');
    return this.call<GmailMessage>(
      email,
      'messages.get.metadata',
      QUOTA_COST.messagesGetMetadata,
      `/messages/${encodeURIComponent(id)}?${qs.toString()}`,
    );
  }

  async getMessageFull(email: string, id: string): Promise<GmailMessage> {
    return this.call<GmailMessage>(email, 'messages.get.full', QUOTA_COST.messagesGetFull, `/messages/${encodeURIComponent(id)}?format=full`);
  }

  /** send a composed message (raw = base64url RFC 822, see compose.ts).
   *  threadId joins an existing thread; gmail stamps From itself. */
  async sendMessage(email: string, raw: string, threadId?: string): Promise<{ id: string; threadId: string; labelIds: string[] }> {
    const sent = await this.call<{ id?: string; threadId?: string; labelIds?: string[] }>(
      email,
      'messages.send',
      QUOTA_COST.messagesSend,
      '/messages/send',
      threadId ? { raw, threadId } : { raw },
    );
    if (!sent.id) throw new Error(`gmail send for ${email} returned no message id`);
    return { id: sent.id, threadId: sent.threadId ?? threadId ?? '', labelIds: sent.labelIds ?? [] };
  }

  /** one batchModify for the whole id list: archive (remove INBOX),
   *  star/unstar (STARRED), read/unread (UNREAD), label apply/remove all
   *  ride this. gmail answers 204 -- success is the absence of an error. */
  async batchModify(email: string, ids: string[], addLabelIds: string[], removeLabelIds: string[]): Promise<void> {
    await this.call<Record<string, never>>(
      email,
      'messages.batchModify',
      QUOTA_COST.messagesBatchModify,
      '/messages/batchModify',
      { ids, addLabelIds, removeLabelIds },
    );
  }

  /** move one message to trash. NEVER messages.delete: permanent delete
   *  needs the full mail.google.com scope, which this app deliberately
   *  does not hold (see AGENTS.md, the cloud edition). */
  async trashMessage(email: string, id: string): Promise<void> {
    await this.call<Record<string, never>>(
      email,
      'messages.trash',
      QUOTA_COST.messagesTrash,
      `/messages/${encodeURIComponent(id)}/trash`,
      {},
    );
  }

  /** move one message back out of trash, to the inbox. the undo half
   *  of trashMessage -- the shell's undo toast calls it through
   *  POST /api/untrash. */
  async untrashMessage(email: string, id: string): Promise<void> {
    await this.call<Record<string, never>>(
      email,
      'messages.untrash',
      QUOTA_COST.messagesUntrash,
      `/messages/${encodeURIComponent(id)}/untrash`,
      {},
    );
  }
}

/** the oauth consent + code exchange half: builds the enroll URL and
 *  trades the callback code for the refresh token. */
export function buildConsentUrl(cfg: EngineConfig, state: string): string {
  const qs = new URLSearchParams({
    client_id: cfg.googleClientId,
    redirect_uri: cfg.googleRedirectUri,
    response_type: 'code',
    scope: 'https://www.googleapis.com/auth/gmail.modify',
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
    state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${qs.toString()}`;
}

export async function exchangeCode(cfg: EngineConfig, code: string): Promise<{ refreshToken: string; accessToken: string }> {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: cfg.googleClientId,
      client_secret: cfg.googleClientSecret,
      code,
      grant_type: 'authorization_code',
      redirect_uri: cfg.googleRedirectUri,
    }),
  });
  const body = await res.text();
  if (!res.ok) {
    throw new Error(`oauth code exchange failed (${res.status}): ${body.replace(/\s+/g, ' ').slice(0, 300)}`);
  }
  const parsed = JSON.parse(body) as { refresh_token?: string; access_token?: string };
  if (!parsed.refresh_token) {
    throw new Error(
      'oauth code exchange returned no refresh_token. google only issues one on the first consent ' +
        'or when prompt=consent forces a fresh grant -- revoke the app in the account security page and enroll again.',
    );
  }
  if (!parsed.access_token) throw new Error('oauth code exchange returned no access_token');
  return { refreshToken: parsed.refresh_token, accessToken: parsed.access_token };
}

export async function fetchGoogleProfileEmail(accessToken: string): Promise<string> {
  const res = await fetch(`${BASE}/profile`, { headers: { authorization: `Bearer ${accessToken}` } });
  const body = await res.text();
  if (!res.ok) throw new Error(`gmail profile after enroll failed (${res.status}): ${body.slice(0, 200)}`);
  const parsed = JSON.parse(body) as { emailAddress?: string };
  if (!parsed.emailAddress) throw new Error('gmail profile after enroll returned no emailAddress');
  return parsed.emailAddress.toLowerCase();
}
