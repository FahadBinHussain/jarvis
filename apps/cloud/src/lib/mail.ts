/**
 * Mail-domain types and helpers for the cloud shell.
 *
 * Split out of lib/engine.ts (2026-11-28): the transport
 * (engineFetch/enginePost, config, errors) stays generic there, and
 * everything mail-shaped lives here. A new tab adds its own
 * lib/<tab>.ts the same way instead of bloating the shared file.
 */

import { engineFetch } from './engine';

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

export async function fetchAccounts(): Promise<EngineAccount[]> {
  const data = await engineFetch<{ accounts: EngineAccount[] }>('/api/accounts');
  return data.accounts;
}
