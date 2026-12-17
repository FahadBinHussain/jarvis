import { apiUrl } from './config';
import { getSessionToken, RequestError } from './api';

/**
 * Mail-domain types and the web client for the shell's /api/mail routes.
 *
 * Types are a port of Wopr's `monitor/apps/cloud/src/lib/mail.ts` (the
 * engine's mirror shapes are the contract -- the same rows, the same
 * stacks, the same thread shape). The client below is the web side of
 * `apps/api/src/mail.ts`: every call goes through the shell api, never
 * straight at the engine, and carries the session credential the login
 * flow stored via setSessionToken.
 *
 * What this file does NOT do: it never talks to the retired 8787 local
 * inbox backend (see the trap note on MailSection.tsx -- that component
 * is dead code speaking endpoints that do not exist). Every route here
 * is /api/mail/* on the shell api.
 */

export interface EngineAccount {
  key: string;
  email: string;
  provider: string;
  historyId: string | null;
  watchExpiration: number | null;
  lastSyncAt: string | null;
  lastSyncError: string | null;
}

/** per-provider account counts, for the mail header's breakdown.
 *  the engine writes 'gmail', 'outlook', 'proton' and 'yahoo'; a value
 *  outside those four is counted as other and shown -- the parts must
 *  always sum to the total, never silently drop an account. */
export interface AccountProviderBreakdown {
  gmail: number;
  outlook: number;
  proton: number;
  yahoo: number;
  other: number;
}

export function accountProviderBreakdown(accounts: EngineAccount[]): AccountProviderBreakdown {
  const out: AccountProviderBreakdown = { gmail: 0, outlook: 0, proton: 0, yahoo: 0, other: 0 };
  for (const a of accounts) {
    if (a.provider === 'gmail') out.gmail += 1;
    else if (a.provider === 'outlook') out.outlook += 1;
    else if (a.provider === 'proton') out.proton += 1;
    else if (a.provider === 'yahoo') out.yahoo += 1;
    else out.other += 1;
  }
  return out;
}

/** the header's parenthetical: " (19 gmail, 13 outlook)". proton,
 *  yahoo and other only appear when they are non-zero, so the header
 *  reads as before until a proton or yahoo account exists. empty when
 *  there is nothing to break down, so the header reads as before
 *  while the account list is still loading. */
export function formatAccountBreakdown(b: AccountProviderBreakdown): string {
  if (b.gmail + b.outlook + b.proton + b.yahoo + b.other === 0) return '';
  const parts = [`${b.gmail} gmail`, `${b.outlook} outlook`];
  if (b.proton > 0) parts.push(`${b.proton} proton`);
  if (b.yahoo > 0) parts.push(`${b.yahoo} yahoo`);
  if (b.other > 0) parts.push(`${b.other} other`);
  return ` (${parts.join(', ')})`;
}

export interface EngineMailRow {
  id: string;
  account: string;
  thread: string;
  subject: string;
  from: { name: string; email: string }[];
  date: string | null;
  flags: string[];
  hasAttachment: boolean;
  snippet: string;
}

export interface EngineMailResponse {
  merged: EngineMailRow[];
  failures: { account: string; error: string }[];
  total: number;
  folder: string;
  /** the active provider filter, when the list is narrowed to one provider. */
  provider?: string | null;
  /** the active account filter, when the list is narrowed to one mailbox. */
  account?: string | null;
  /** the active mirror search, when the list is a search result. */
  query?: string | null;
  accounts: number;
  stacks?: EngineStack[];
  /** conversations in the scanned window (not just this page). */
  stackTotal?: number;
  /** stack offset this page started at; hasMore = deeper pages exist. */
  offset?: number;
  hasMore?: boolean;
}

/** one gmail-style conversation stack: messages of one thread grouped
 *  into a single list row, newest activity first. */
export interface EngineStack {
  thread: string;
  account: string;
  count: number;
  ids: string[];
  subject: string | null;
  participants: { name: string | null; email: string }[];
  unread: boolean;
  starred: boolean;
  hasAttachment: boolean;
  date: string | null;
  snippet: string | null;
  latest: EngineMailRow;
}

/** a whole conversation for the reader: messages oldest first, bodies
 *  included -- the stacked cards render from this. */
export interface EngineThread {
  ok: boolean;
  account: string;
  thread: string;
  subject: string | null;
  count: number;
  messages: EngineMessage[];
}

export interface EngineMessage {
  ok: boolean;
  account: string;
  id: string;
  thread: string;
  subject: string;
  from: { name: string; email: string }[];
  to: string;
  date: string | null;
  labels: string[];
  snippet: string;
  hasAttachment: boolean;
  text: string | null;
  html: string | null;
}

/** the write side (gmail.modify, added with mail management): the same
 *  server-side secret discipline as the reads, but a POST with a JSON
 *  body. a failed write throws carrying the engine's own error text --
 *  which itself carries gmail's status + message -- so the page can show
 *  exactly what gmail said, never a bare "send failed". */
export interface EngineSendRequest {
  account: string;
  to: string;
  cc?: string;
  bcc?: string;
  subject: string;
  body: string;
  threadId?: string;
  inReplyToMessageId?: string;
}

export interface EngineSendResult {
  ok: boolean;
  account: string;
  /** null for outlook sends: graph's sendMail answers 202 with no id. */
  id: string | null;
  threadId: string | null;
  labelIds?: string[];
}

export interface EngineModifyRequest {
  account: string;
  ids: string[];
  addLabelIds?: string[];
  removeLabelIds?: string[];
}

export interface EngineTrashRequest {
  account: string;
  ids: string[];
}

export interface EngineUntrashRequest {
  account: string;
  ids: string[];
}

/** unsubscribe one message from its sender's list: the engine
 *  dispatcher takes the account + the gmail message id and tries the
 *  List-Unsubscribe one-click POST, a mailto, a body link, then a
 *  per-sender ESP flow -- 422 naming the sender and every step tried
 *  when nothing works. */
export interface EngineUnsubscribeRequest {
  account: string;
  id: string;
}

export interface EngineUnsubscribeResult {
  ok: boolean;
  account: string;
  id: string;
  sender: string;
  method: string;
  detail: string;
}

/** a sync error as shown in a banner: the full text can run to kilobytes
 *  (a graph delta url with its tokens), so the banner shows the first 200
 *  chars and says so. the stored error is untouched -- display only. */
export function shortError(error: string): string {
  return error.length > 200 ? `${error.slice(0, 200)}…` : error;
}

// ---- web client: the shell api's /api/mail routes ------------------------

const REQUEST_TIMEOUT_MS = 30_000;

function authHeaders(): Record<string, string> {
  const token = getSessionToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

async function mailGet<T>(path: string): Promise<T> {
  const url = apiUrl(path);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(url, {
      signal: controller.signal,
      headers: { accept: 'application/json', ...authHeaders() },
    });
  } catch (err) {
    const error = err as Error;
    if (error.name === 'AbortError') {
      throw new RequestError(
        `monitor api did not answer within ${REQUEST_TIMEOUT_MS}ms`,
        `GET ${url} hung. check the api's terminal output -- it may be wedged on a slow engine call.`,
      );
    }
    throw new RequestError('cannot reach the monitor api', `GET ${url} failed: ${error.message}`);
  } finally {
    clearTimeout(timer);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ ok?: boolean; error?: string; fix?: string } & Partial<T>)
    | null;
  if (!response.ok || (payload && payload.ok === false)) {
    throw new RequestError(
      payload?.error ?? `monitor api answered HTTP ${response.status}`,
      payload?.fix ?? `GET ${url} returned ${response.status} with no reason body.`,
    );
  }
  return payload as T;
}

async function mailPost<T>(path: string, body: unknown): Promise<T> {
  const url = apiUrl(path);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'content-type': 'application/json', accept: 'application/json', ...authHeaders() },
      body: JSON.stringify(body),
    });
  } catch (err) {
    const error = err as Error;
    if (error.name === 'AbortError') {
      throw new RequestError(
        `monitor api did not answer within ${REQUEST_TIMEOUT_MS}ms`,
        `POST ${url} hung. check the api's terminal output -- it may be wedged on a slow engine call.`,
      );
    }
    throw new RequestError('cannot reach the monitor api', `POST ${url} failed: ${error.message}`);
  } finally {
    clearTimeout(timer);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ ok?: boolean; error?: string; fix?: string; idMap?: Record<string, string> } & Partial<T>)
    | null;
  if (!response.ok || (payload && payload.ok === false)) {
    throw new RequestError(
      payload?.error ?? `monitor api answered HTTP ${response.status}`,
      payload?.fix ?? `POST ${url} returned ${response.status} with no reason body.`,
    );
  }
  return payload as T;
}

export interface MailListParams {
  folder: string;
  limit?: number;
  offset?: number;
  q?: string;
  provider?: string;
  account?: string;
}

/** one page of conversation stacks. search drops the folder label (the
 *  engine searches every folder) but keeps provider/account filters --
 *  the caller passes folder anyway; the engine ignores it when q is set. */
export function fetchMail(params: MailListParams): Promise<EngineMailResponse> {
  const search = new URLSearchParams();
  search.set('folder', params.folder);
  search.set('limit', String(params.limit ?? 100));
  if (params.offset) search.set('offset', String(params.offset));
  if (params.q) search.set('q', params.q);
  if (params.provider && params.provider !== 'all') search.set('provider', params.provider);
  if (params.account) search.set('account', params.account);
  return mailGet<EngineMailResponse>(`/api/mail?${search.toString()}`);
}

export async function fetchMailAccounts(): Promise<EngineAccount[]> {
  const data = await mailGet<{ accounts: EngineAccount[] }>('/api/mail/accounts');
  return data.accounts ?? [];
}

export function fetchMailThread(account: string, thread: string): Promise<EngineThread> {
  return mailGet<EngineThread>(
    `/api/mail/thread?account=${encodeURIComponent(account)}&thread=${encodeURIComponent(thread)}`,
  );
}

export function fetchMailMessage(account: string, id: string): Promise<EngineMessage> {
  return mailGet<EngineMessage>(
    `/api/mail/message?account=${encodeURIComponent(account)}&id=${encodeURIComponent(id)}`,
  );
}

export function sendMail(req: EngineSendRequest): Promise<EngineSendResult> {
  return mailPost<EngineSendResult>('/api/mail/send', req);
}

export function modifyMail(req: EngineModifyRequest): Promise<{ ok?: boolean; error?: string }> {
  return mailPost<{ ok?: boolean; error?: string }>('/api/mail/modify', req);
}

/** the trash answer carries idMap: graph re-ids a message on move, so
 *  the undo must untrash by the CURRENT ids or it 404s on stale ones. */
export function trashMail(req: EngineTrashRequest): Promise<{ ok?: boolean; error?: string; idMap?: Record<string, string> }> {
  return mailPost<{ ok?: boolean; error?: string; idMap?: Record<string, string> }>('/api/mail/trash', req);
}

export function untrashMail(req: EngineUntrashRequest): Promise<{ ok?: boolean; error?: string }> {
  return mailPost<{ ok?: boolean; error?: string }>('/api/mail/untrash', req);
}

export function unsubscribeMail(req: EngineUnsubscribeRequest): Promise<EngineUnsubscribeResult> {
  return mailPost<EngineUnsubscribeResult>('/api/mail/unsubscribe', req);
}
