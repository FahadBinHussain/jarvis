/**
 * A thin Microsoft Graph client, handwritten over fetch the same way
 * gmail.ts is: the surface is a dozen endpoints and a direct client
 * keeps the pacing (the per-account queue) and the error text exact.
 *
 * Differences from the Gmail side that shape this module:
 * - OAuth enroll is a PUBLIC client (id only, no secret) on the
 *   `consumers` tenant, auth-code flow with PKCE S256 -- the app
 *   registration is the user's own (azure portal, personal
 *   microsoft accounts only). the engine's old CONFIDENTIAL app
 *   was never provisioned for personal accounts (AADSTS700016,
 *   2026-11-09) and its consent url is retired, not deleted: the
 *   builders below stay for the record, nothing routes to them.
 *   until MS_CLIENT_ID / MS_REDIRECT_URI exist in the env,
 *   msPublicMissing() names what is absent and the enroll route
 *   serves its explainer instead of a redirect -- gmail is
 *   unaffected.
 * - Refresh tokens ROTATE: every refresh answer may carry a new
 *   refresh_token, and the old one dies. The rotate callback persists
 *   it (re-encrypted) the moment it arrives; skipping that would
 *   strand the account at the next refresh.
 * - IMPORTED accounts ride a second client kind: their refresh tokens
 *   were minted by the mainframe microsoft helper, which signs in
 *   through a microsoft-owned PUBLIC client with a loopback redirect
 *   on the user's own machine (that is why the local inbox never
 *   needed an app registration of his). those rows carry
 *   accounts.ms_client_id; refreshing them posts to the consumers
 *   endpoint with that client id ONLY -- a public client has no
 *   secret. see buildMsRefreshRequest.
 * - Sync is delta queries, not push: each folder's messages/delta
 *   enumerates once, then the stored @odata.deltaLink returns only
 *   changes. PER FOLDER is forced, not chosen: consumer accounts
 *   reject change tracking on /me/messages as a whole (400 "Change
 *   tracking is not supported against 'microsoft.graph.message'",
 *   probed live 2026-11-09) while every folder's own delta answers.
 *   Graph subscriptions (the push analog) expire in ~3 days and are
 *   deliberately NOT used; the catch-up sweep's delta is the design,
 *   so outlook mail lands within one sweep interval.
 */

import { createHash, randomBytes } from 'node:crypto';
import type { EngineConfig } from './config.js';
import { quotaUnitsSpent } from './metrics.js';
import { getQueue } from './quota.js';

const GRAPH = 'https://graph.microsoft.com/v1.0';

/** the first-pass delta url for ONE folder (see the header: consumer
 *  accounts take change tracking per folder, never on /me/messages). */
export function folderDeltaStartUrl(folderId: string): string {
  return `${GRAPH}/me/mailFolders/${encodeURIComponent(folderId)}/messages/delta?$select=${MESSAGE_SELECT}&$top=200`;
}
export const MS_SCOPES = 'offline_access User.Read Mail.ReadWrite Mail.Send';
/** the microsoft-owned public client the mainframe microsoft helper
 *  signs in through (a public client id is an identifier, not a
 *  secret). imported outlook rows store it in accounts.ms_client_id
 *  so refresh can tell the two client kinds apart per account. */
export const MS_PUBLIC_CLIENT_ID = '5ad1993c-36a4-4608-93bc-b2f2a84614e6';
export const MESSAGE_SELECT =
  'id,conversationId,subject,bodyPreview,isRead,flag,importance,hasAttachments,receivedDateTime,parentFolderId,from,toRecipients';

const TRANSIENT = /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|EPIPE|socket hang up|fetch failed|TLS/i;
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class GraphApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'GraphApiError';
  }
}

/** null when the microsoft provider is fully configured; otherwise a
 *  sentence naming every missing piece (used verbatim in route 503s). */
export function msMissing(cfg: EngineConfig): string | null {
  const missing: string[] = [];
  if (!cfg.msClientId) missing.push('MS_CLIENT_ID');
  if (!cfg.msClientSecret) missing.push('MS_CLIENT_SECRET');
  if (!cfg.msRedirectUri) missing.push('MS_REDIRECT_URI');
  if (missing.length === 0) return null;
  return (
    `the microsoft provider is not configured: ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not set in the engine env. ` +
    'create the azure app registration (personal microsoft accounts, web platform, redirect = the engine /oauth/ms/callback), ' +
    'put its client id + secret in the env as MS_CLIENT_ID / MS_CLIENT_SECRET / MS_REDIRECT_URI, and restart the engine. ' +
    'gmail accounts are unaffected.'
  );
}

function tokenUrl(tenant: string): string {
  return `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`;
}

export function buildMsConsentUrl(cfg: EngineConfig, state: string): string {
  const missing = msMissing(cfg);
  if (missing) throw new Error(missing);
  const qs = new URLSearchParams({
    client_id: cfg.msClientId as string,
    response_type: 'code',
    redirect_uri: cfg.msRedirectUri as string,
    response_mode: 'query',
    scope: MS_SCOPES,
    state,
  });
  return `https://login.microsoftonline.com/${cfg.msTenant}/oauth2/v2.0/authorize?${qs.toString()}`;
}

/** the tenant the public-client enroll flow authorizes against:
 *  the new azure app supports personal microsoft accounts only. */
export const MS_PUBLIC_TENANT = 'consumers';

/** null when the public-client enroll flow is configured; otherwise
 *  a sentence naming every missing piece. the public client needs
 *  NO secret -- only its id and the engine callback it redirects
 *  back to. a secret still set means the env holds the OLD
 *  confidential client (its id is the dead app microsoft never
 *  provisioned for personal accounts), so the flow refuses to fire
 *  on that id -- the redirect it would send lands on microsoft's
 *  AADSTS700016 page, which is exactly the failure the 2026-11-18
 *  guard was written against. */
export function msPublicMissing(cfg: EngineConfig): string | null {
  const missing: string[] = [];
  if (!cfg.msClientId) missing.push('MS_CLIENT_ID');
  if (!cfg.msRedirectUri) missing.push('MS_REDIRECT_URI');
  if (missing.length > 0) {
    return (
      `the microsoft browser enroll is not configured: ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not set in the engine env. ` +
      'create the azure app registration (personal microsoft accounts, web platform, redirect = the engine /oauth/ms/callback, no client secret -- a public client), ' +
      'put its client id in the env as MS_CLIENT_ID and the callback as MS_REDIRECT_URI, and restart the engine. ' +
      'gmail accounts are unaffected.'
    );
  }
  if (cfg.msClientSecret) {
    return (
      'the microsoft browser enroll is not configured: the engine env still holds the OLD confidential client -- MS_CLIENT_SECRET is set, and the MS_CLIENT_ID beside it is the dead app microsoft never provisioned for personal accounts (AADSTS700016). ' +
      'put the NEW azure app registration client id in the env as MS_CLIENT_ID, remove MS_CLIENT_SECRET (a public client has no secret), and restart the engine. ' +
      'gmail accounts are unaffected.'
    );
  }
  return null;
}

export interface PkcePair {
  verifier: string;
  challenge: string;
}

/** PKCE pair (RFC 7636): a high-entropy verifier the server keeps,
 *  and its S256 challenge, which is all the authorize endpoint ever
 *  sees. both base64url, so both ride in urls and cookies as-is. */
export function createPkcePair(): PkcePair {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier, 'ascii').digest('base64url');
  return { verifier, challenge };
}

/** the authorize url for the PUBLIC-client enroll flow: tenant
 *  consumers, the engine callback as redirect, PKCE S256 -- no
 *  secret anywhere in the flow. */
export function buildMsPublicConsentUrl(cfg: EngineConfig, state: string, challenge: string): string {
  const missing = msPublicMissing(cfg);
  if (missing) throw new Error(missing);
  const qs = new URLSearchParams({
    client_id: cfg.msClientId as string,
    response_type: 'code',
    redirect_uri: cfg.msRedirectUri as string,
    response_mode: 'query',
    scope: MS_SCOPES,
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  return `https://login.microsoftonline.com/${MS_PUBLIC_TENANT}/oauth2/v2.0/authorize?${qs.toString()}`;
}

/** exchange an authorization code minted by the public-client flow:
 *  the SAME consumers token endpoint the helper's refresh uses, the
 *  PKCE verifier instead of a secret. */
export async function exchangeMsCodePublic(
  cfg: EngineConfig,
  code: string,
  verifier: string,
): Promise<{ refreshToken: string; accessToken: string }> {
  const missing = msPublicMissing(cfg);
  if (missing) throw new Error(missing);
  const parsed = await postToken(
    cfg,
    new URLSearchParams({
      client_id: cfg.msClientId as string,
      code,
      redirect_uri: cfg.msRedirectUri as string,
      grant_type: 'authorization_code',
      code_verifier: verifier,
    }),
    MS_PUBLIC_TENANT,
  );
  if (!parsed.access_token || !parsed.refresh_token) {
    throw new Error('microsoft code exchange returned no refresh token -- the offline_access scope grant is missing; re-enroll.');
  }
  return { refreshToken: parsed.refresh_token, accessToken: parsed.access_token };
}

interface MsTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

async function postToken(cfg: EngineConfig, params: URLSearchParams, tenant: string = cfg.msTenant): Promise<MsTokenResponse> {
  const res = await fetch(tokenUrl(tenant), {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: params,
  });
  const parsed = (await res.json().catch(() => ({}))) as MsTokenResponse;
  if (!res.ok) {
    throw new GraphApiError(
      res.status,
      `microsoft token call failed (${res.status}): ${parsed.error ?? ''} ${(parsed.error_description ?? '').replace(/\s+/g, ' ').slice(0, 300)}`,
    );
  }
  return parsed;
}

export async function exchangeMsCode(
  cfg: EngineConfig,
  code: string,
): Promise<{ refreshToken: string; accessToken: string }> {
  const missing = msMissing(cfg);
  if (missing) throw new Error(missing);
  const parsed = await postToken(
    cfg,
    new URLSearchParams({
      client_id: cfg.msClientId as string,
      client_secret: cfg.msClientSecret as string,
      code,
      redirect_uri: cfg.msRedirectUri as string,
      grant_type: 'authorization_code',
      scope: MS_SCOPES,
    }),
  );
  if (!parsed.access_token || !parsed.refresh_token) {
    throw new Error('microsoft code exchange returned no refresh token -- the offline_access scope grant is missing; re-enroll.');
  }
  return { refreshToken: parsed.refresh_token, accessToken: parsed.access_token };
}

export interface MsRefreshRequest {
  tenant: string;
  params: URLSearchParams;
}

/** the refresh call for one account, shaped by which client minted
 *  its token: imported rows (msClientId set) refresh against the
 *  consumers endpoint with the public client id and NO secret -- the
 *  token only answers to the client that minted it; the engine's own
 *  enrollments refresh against the configured tenant with id +
 *  secret, exactly as before. */
export function buildMsRefreshRequest(
  cfg: EngineConfig,
  msClientId: string | null,
  refreshToken: string,
): MsRefreshRequest {
  if (msClientId) {
    return {
      tenant: 'consumers',
      params: new URLSearchParams({
        client_id: msClientId,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
        scope: MS_SCOPES,
      }),
    };
  }
  return {
    tenant: cfg.msTenant,
    params: new URLSearchParams({
      client_id: cfg.msClientId as string,
      client_secret: cfg.msClientSecret as string,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
      scope: MS_SCOPES,
    }),
  };
}

export interface GraphAddress {
  emailAddress?: { name?: string; address?: string };
}
export interface GraphMessage {
  id: string;
  conversationId?: string;
  subject?: string;
  bodyPreview?: string;
  isRead?: boolean;
  flag?: { flagStatus?: string };
  importance?: string;
  hasAttachments?: boolean;
  receivedDateTime?: string;
  parentFolderId?: string;
  from?: GraphAddress;
  toRecipients?: GraphAddress[];
  body?: { contentType?: string; content?: string };
  '@removed'?: unknown;
}

export class GraphClient {
  private tokenCache = new Map<string, { token: string; exp: number }>();
  private folderCache = new Map<string, Map<string, string>>();

  constructor(
    private readonly cfg: EngineConfig,
    private readonly refreshTokenFor: (email: string) => Promise<{ refreshToken: string; msClientId: string | null }>,
    private readonly rotateTokenFor: (email: string, refreshToken: string) => Promise<void>,
  ) {}

  private async accessToken(email: string): Promise<string> {
    const hit = this.tokenCache.get(email);
    if (hit && Date.now() < hit.exp) return hit.token;
    const { refreshToken, msClientId } = await this.refreshTokenFor(email);
    const req = buildMsRefreshRequest(this.cfg, msClientId, refreshToken);
    const parsed = await postToken(this.cfg, req.params, req.tenant);
    if (!parsed.access_token) throw new Error(`token refresh for ${email} returned no access_token`);
    // rotation: the new refresh token replaces the stored one NOW --
    // microsoft invalidates the previous token on rotation.
    if (parsed.refresh_token && parsed.refresh_token !== refreshToken) {
      await this.rotateTokenFor(email, parsed.refresh_token);
    }
    this.tokenCache.set(email, {
      token: parsed.access_token,
      exp: Date.now() + Math.max(30, (parsed.expires_in ?? 3600) - 60) * 1000,
    });
    return parsed.access_token;
  }

  /** one Graph call: paced by the account queue, transient failures
   *  retried, graph's own error code + message surfaced untouched. */
  async call<T>(email: string, methodClass: string, method: string, path: string, jsonBody?: unknown): Promise<T> {
    const queue = getQueue(email);
    return queue.enqueue(async () => {
      const token = await this.accessToken(email);
      let lastError: Error | null = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt > 0) await sleep(250 * 2 ** (attempt - 1));
        let res: Response;
        let body: string;
        try {
          res = await fetch(path.startsWith('http') ? path : `${GRAPH}${path}`, {
            method,
            headers: {
              authorization: `Bearer ${token}`,
              ...(jsonBody === undefined ? {} : { 'content-type': 'application/json' }),
            },
            ...(jsonBody === undefined ? {} : { body: JSON.stringify(jsonBody) }),
          });
          body = await res.text();
        } catch (e) {
          const detail = e instanceof Error ? e.message : String(e);
          lastError = new Error(`graph transport for ${email}: ${detail}`);
          if (!TRANSIENT.test(detail)) throw lastError;
          continue;
        }
        quotaUnitsSpent.inc({ account: email, method: methodClass }, 1);
        if (!res.ok) {
          let detail = body.replace(/\s+/g, ' ').slice(0, 300);
          try {
            const parsed = JSON.parse(body) as { error?: { code?: string; message?: string } };
            if (parsed.error) detail = `${parsed.error.code ?? ''}: ${parsed.error.message ?? detail}`;
          } catch {
            /* keep the raw slice */
          }
          lastError = new GraphApiError(res.status, `graph ${method} ${path} failed (${res.status}): ${detail}`);
          if (!RETRYABLE_STATUS.has(res.status)) throw lastError;
          continue;
        }
        if (res.status === 202 || body === '') return undefined as T;
        return JSON.parse(body) as T;
      }
      throw lastError ?? new Error(`graph ${method} ${path} failed for ${email}`);
    }, 1);
  }

  /** the signed-in mailbox identity: mail wins, UPN is the fallback
   *  (personal accounts sometimes answer with a null mail). */
  async fetchProfileEmail(accessToken: string): Promise<string> {
    const res = await fetch(`${GRAPH}/me?$select=mail,userPrincipalName`, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    const body = (await res.json().catch(() => ({}))) as { mail?: string | null; userPrincipalName?: string };
    if (!res.ok) throw new GraphApiError(res.status, `graph /me failed (${res.status}) while resolving the enrolled mailbox`);
    const email = (body.mail ?? body.userPrincipalName ?? '').toLowerCase();
    if (!email) throw new Error('graph /me returned neither mail nor userPrincipalName -- cannot name the enrolled mailbox');
    return email;
  }

  /** well-known folder name -> folder id, per account, cached. graph
   *  addresses folders by opaque id in message rows (parentFolderId),
   *  so sync needs this map to label rows inbox/spam/trash/sent. */
  async folderIds(email: string): Promise<Map<string, string>> {
    const hit = this.folderCache.get(email);
    if (hit) return hit;
    const map = new Map<string, string>();
    for (const name of ['inbox', 'junkemail', 'deleteditems', 'sentitems', 'archive', 'drafts']) {
      const folder = await this.call<{ id: string }>(email, 'graph.mailFolders', 'GET', `/me/mailFolders/${name}?$select=id`);
      map.set(name, folder.id);
    }
    this.folderCache.set(email, map);
    return map;
  }

  /** one full delta enumeration from `startUrl` (a stored deltaLink,
   *  or folderDeltaStartUrl(folderId) for the first pass): every page
   *  is walked, changed and removed messages collected, the NEW
   *  deltaLink returned. */
  async deltaWalk(
    email: string,
    startUrl: string,
    onPage: (messages: GraphMessage[], removedIds: string[]) => Promise<void>,
  ): Promise<{ deltaLink: string; pages: number }> {
    let url: string | null = startUrl;
    let pages = 0;
    while (url) {
      const page: { value?: GraphMessage[]; '@odata.nextLink'?: string; '@odata.deltaLink'?: string } =
        await this.call(email, 'graph.delta', 'GET', url);
      pages++;
      const messages: GraphMessage[] = [];
      const removedIds: string[] = [];
      for (const m of page.value ?? []) {
        if (m['@removed'] !== undefined) removedIds.push(m.id);
        else messages.push(m);
      }
      await onPage(messages, removedIds);
      if (page['@odata.deltaLink']) return { deltaLink: page['@odata.deltaLink'], pages };
      url = page['@odata.nextLink'] ?? null;
    }
    throw new Error(`graph delta for ${email} ended without a deltaLink after ${pages} page(s) -- refusing to guess a cursor`);
  }

  async getMessageFull(email: string, id: string): Promise<GraphMessage> {
    return this.call<GraphMessage>(
      email,
      'graph.get',
      'GET',
      `/me/messages/${encodeURIComponent(id)}?$select=${MESSAGE_SELECT},body`,
    );
  }

  async sendMail(
    email: string,
    input: { to: string; cc?: string; subject: string; body: string },
  ): Promise<void> {
    const recipients = (raw: string) =>
      raw
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s !== '')
        .map((address) => ({ emailAddress: { address } }));
    await this.call(email, 'graph.send', 'POST', '/me/sendMail', {
      message: {
        subject: input.subject,
        body: { contentType: 'Text', content: input.body },
        toRecipients: recipients(input.to),
        ...(input.cc ? { ccRecipients: recipients(input.cc) } : {}),
      },
      saveToSentItems: true,
    });
  }

  async reply(email: string, id: string, comment: string): Promise<void> {
    await this.call(email, 'graph.reply', 'POST', `/me/messages/${encodeURIComponent(id)}/reply`, { comment });
  }

  async patchMessage(email: string, id: string, patch: { isRead?: boolean; flag?: { flagStatus: string } }): Promise<void> {
    await this.call(email, 'graph.patch', 'PATCH', `/me/messages/${encodeURIComponent(id)}`, patch);
  }

  /** move a message to another folder, answering the id the moved
   *  message carries afterwards. graph RE-IDS a message on move --
   *  measured 2026-11-16 on an outlook.com mailbox: the move answered
   *  a new id and the old one 404s (ErrorItemNotFound) from then on.
   *  a caller that keeps the old id (the shell's undo toast did) can
   *  never touch the message again, so the new id is the return value,
   *  not a detail to drop. a move that answers no body (202/empty)
   *  keeps the old id, which is the previous behaviour. */
  async moveMessage(email: string, id: string, destinationId: string): Promise<string> {
    const moved = await this.call<{ id?: string }>(
      email,
      'graph.move',
      'POST',
      `/me/messages/${encodeURIComponent(id)}/move`,
      { destinationId },
    );
    return moved?.id ?? id;
  }
}
