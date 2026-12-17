/**
 * Mapping a Proton message -- already decrypted by proton-cli and
 * pushed here over POST /api/proton/ingest, or fetched in-process by
 * the engine sidecar (see proton-sidecar.ts) -- into the stored row
 * shape (the same MessageRow the gmail and outlook envelopes produce,
 * so the mirror and the shell never learn which provider a row came
 * from).
 *
 * The engine holds no proton password: the sidecar shells out to
 * proton-cli with a session restored from proton_sessions, and this
 * endpoint trusts only the shared secret (see auth.ts) plus the shape
 * below. Anything malformed is a loud 400 naming the exact field --
 * a client bug must surface here, not land as a half-written row.
 *
 * Label convention: proton-cli sends proton's own numeric label ids
 * ('0' inbox, '2' sent, '3' trash, '4' spam, plus system ids like '5'
 * and '15' that ride on every row, and custom-label ids), NOT gmail
 * names -- so normalizeLabels translates the folder ids to gmail-style
 * names (0->INBOX, 2->SENT, 3->TRASH, 4->SPAM) and drops the rest: a
 * numeric id stored verbatim misses every folder filter (the nov 16
 * snapshot proved it -- 38 rows carried ['0','5','15','24'] and the
 * inbox tab showed none of them). gmail-style names still pass through
 * uppercased. a message with no labels at all defaults to ['INBOX'];
 * a message whose labels all drop away (archive-only, '6') keeps an
 * empty list -- visible under folder=all, never resurrected into the
 * inbox.
 */

import { parseFirstAddress, type MessageRow } from './envelope.js';

/** one ingest batch may not exceed this many messages: the free-tier
 *  box upserts sequentially, and an unbounded batch is how a buggy
 *  client turns one POST into a ten-minute transaction. the laptop
 *  chunks larger syncs. */
export const MAX_PROTON_INGEST_BATCH = 500;

/** a date below this is almost certainly a seconds epoch, not the ms
 *  epoch the mirror sorts on (2001-09-09; proton did not exist before
 *  it, so no real proton mail can predate it). rejected loudly rather
 *  than stored as a 1970 row. */
const MIN_MS_EPOCH = 1_000_000_000_000;

export interface ProtonIngestMessage {
  id: string;
  conversationId?: string | null;
  date: number;
  from?: string;
  to?: string;
  subject?: string;
  snippet?: string;
  labels?: string[];
  hasAttachment?: boolean;
  bodyText?: string | null;
  bodyHtml?: string | null;
}

export interface ProtonIngestBody {
  account: string;
  messages: ProtonIngestMessage[];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function asString(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

/** proton's numeric system label ids, translated to the gmail-style
 *  names the mirror filters on. only the folder ids map -- every other
 *  numeric id (all-mail '1', archive '6', drafts '7', custom labels,
 *  and the unidentified system ids like '5'/'15' that ride on every
 *  row of the nov 16 snapshot) is dropped: the mirror has no use for
 *  it, and storing it verbatim would miss every folder filter. '5'
 *  looks like starred in proton's numbering, but it appears on all 38
 *  snapshot rows across 4 accounts -- nobody starred all of them --
 *  so it is dropped rather than guessed. */
const PROTON_FOLDER_LABELS: Record<string, string> = {
  '0': 'INBOX',
  '2': 'SENT',
  '3': 'TRASH',
  '4': 'SPAM',
};

/** gmail-style label ids, uppercased + trimmed + deduped. the mirror
 *  only ever holds uppercase label names (INBOX, UNREAD, ...), so a
 *  lowercase 'inbox' from the client would miss every folder filter.
 *  proton numeric ids translate through PROTON_FOLDER_LABELS first.
 *  no labels at all defaults to INBOX; labels that all drop away keep
 *  an empty list (archive mail stays out of the inbox). */
function normalizeLabels(labels: string[] | undefined): string[] {
  const seen = new Set<string>();
  let hadAny = false;
  for (const raw of labels ?? []) {
    const l = raw.trim().toUpperCase();
    if (l === '') continue;
    hadAny = true;
    if (/^\d+$/.test(l)) {
      const mapped = PROTON_FOLDER_LABELS[l];
      if (mapped) seen.add(mapped);
      continue;
    }
    seen.add(l);
  }
  if (seen.size === 0 && !hadAny) seen.add('INBOX');
  return [...seen];
}

export function toProtonRow(message: ProtonIngestMessage): MessageRow {
  const from = parseFirstAddress(message.from ?? '');
  return {
    gmailId: message.id,
    threadId: message.conversationId || message.id,
    internalDate: message.date,
    fromAddr: from.email,
    fromName: from.name,
    toAddr: message.to ?? '',
    subject: message.subject ?? '',
    snippet: message.snippet ?? '',
    labelIds: normalizeLabels(message.labels),
    hasAttachment: message.hasAttachment ?? false,
    bodyText: message.bodyText ?? null,
    bodyHtml: message.bodyHtml ?? null,
  };
}

function invalid(detail: string): Error {
  return new Error(`invalid proton ingest body: ${detail}`);
}

/** validate + normalize a POST /api/proton/ingest body. throws a loud
 *  Error naming the exact problem; the route turns it into a 400. */
export function validateProtonIngestBody(body: unknown): ProtonIngestBody {
  if (!isRecord(body)) throw invalid('the body must be a JSON object { account, messages }');
  const accountRaw = asString(body['account']);
  if (accountRaw === null || accountRaw.trim() === '') {
    throw invalid('account is required (a proton mailbox address, e.g. the address proton-cli synced)');
  }
  const account = accountRaw.trim().toLowerCase();
  if (!account.includes('@')) throw invalid(`account "${accountRaw}" is not an email address`);
  if (!Array.isArray(body['messages'])) throw invalid('messages must be an array (possibly empty)');
  const rawMessages = body['messages'] as unknown[];
  if (rawMessages.length > MAX_PROTON_INGEST_BATCH) {
    throw invalid(
      `messages holds ${rawMessages.length} items, over the ${MAX_PROTON_INGEST_BATCH} cap -- split the batch and retry`,
    );
  }
  const seenIds = new Map<string, number>();
  const messages: ProtonIngestMessage[] = rawMessages.map((raw, i) => {
    const where = `messages[${i}]`;
    if (!isRecord(raw)) throw invalid(`${where} must be an object`);
    const id = asString(raw['id']);
    if (id === null || id.trim() === '') throw invalid(`${where} has no id (the proton message id is required)`);
    const firstAt = seenIds.get(id);
    if (firstAt !== undefined) {
      throw invalid(`${where} repeats id "${id}" already seen at messages[${firstAt}] -- one id per batch`);
    }
    seenIds.set(id, i);
    const date = raw['date'];
    if (typeof date !== 'number' || !Number.isFinite(date)) {
      throw invalid(`${where} (id "${id}") has no numeric date -- send the ms epoch, not a string`);
    }
    if (date <= 0) throw invalid(`${where} (id "${id}") has date ${date} -- a ms epoch must be positive`);
    if (date < MIN_MS_EPOCH) {
      throw invalid(
        `${where} (id "${id}") has date ${date}, which looks like a seconds epoch -- send milliseconds (x1000)`,
      );
    }
    const conversationId = raw['conversationId'];
    if (conversationId !== undefined && conversationId !== null && typeof conversationId !== 'string') {
      throw invalid(`${where} (id "${id}"): conversationId must be a string when present`);
    }
    for (const field of ['from', 'to', 'subject', 'snippet'] as const) {
      if (raw[field] !== undefined && typeof raw[field] !== 'string') {
        throw invalid(`${where} (id "${id}"): ${field} must be a string when present`);
      }
    }
    const labels = raw['labels'];
    if (labels !== undefined) {
      if (!Array.isArray(labels) || labels.some((l) => typeof l !== 'string')) {
        throw invalid(`${where} (id "${id}"): labels must be an array of strings when present`);
      }
    }
    if (raw['hasAttachment'] !== undefined && typeof raw['hasAttachment'] !== 'boolean') {
      throw invalid(`${where} (id "${id}"): hasAttachment must be a boolean when present`);
    }
    for (const field of ['bodyText', 'bodyHtml'] as const) {
      if (raw[field] !== undefined && raw[field] !== null && typeof raw[field] !== 'string') {
        throw invalid(`${where} (id "${id}"): ${field} must be a string or null when present`);
      }
    }
    return {
      id,
      conversationId: (conversationId as string | null | undefined) ?? undefined,
      date,
      from: raw['from'] as string | undefined,
      to: raw['to'] as string | undefined,
      subject: raw['subject'] as string | undefined,
      snippet: raw['snippet'] as string | undefined,
      labels: labels as string[] | undefined,
      hasAttachment: raw['hasAttachment'] as boolean | undefined,
      bodyText: raw['bodyText'] as string | null | undefined,
      bodyHtml: raw['bodyHtml'] as string | null | undefined,
    };
  });
  return { account, messages };
}

/** validate a POST /api/proton/sessions body: { account, session }.
 *  The session is the proton-cli session JSON for the account --
 *  accepted as an object, or as a JSON string that parses to one
 *  (the laptop's session file, pasted verbatim). Returns the account
 *  (lowercased) and the session re-serialized canonically, so what
 *  is stored is always one JSON text. The session itself is opaque
 *  here: it is validated as JSON, never inspected. Throws loudly. */
export function validateProtonSessionBody(body: unknown): { account: string; sessionJson: string } {
  if (!isRecord(body)) {
    throw new Error('invalid proton session body: the body must be a JSON object { account, session }');
  }
  const accountRaw = asString(body['account']);
  if (accountRaw === null || accountRaw.trim() === '') {
    throw new Error('invalid proton session body: account is required (a proton mailbox address)');
  }
  const account = accountRaw.trim().toLowerCase();
  if (!account.includes('@')) {
    throw new Error(`invalid proton session body: account "${accountRaw}" is not an email address`);
  }
  const session = body['session'];
  if (session === undefined || session === null) {
    throw new Error('invalid proton session body: session is required (the proton-cli session JSON object, or the session file contents as a string)');
  }
  let parsed: unknown = session;
  if (typeof session === 'string') {
    if (session.trim() === '') throw new Error('invalid proton session body: session must not be an empty string');
    try {
      parsed = JSON.parse(session);
    } catch {
      throw new Error('invalid proton session body: session is not valid JSON');
    }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('invalid proton session body: session must be a JSON object (the proton-cli session file, not an array or a bare value)');
  }
  return { account, sessionJson: JSON.stringify(parsed) };
}

/** validate a POST /api/proton/seed body: { emails: [...] }. returns
 *  the addresses lowercased, trimmed and deduped. throws loudly. */
export function validateProtonSeedBody(body: unknown): string[] {
  if (!isRecord(body)) throw new Error('invalid proton seed body: the body must be a JSON object { emails: [...] }');
  if (!Array.isArray(body['emails'])) {
    throw new Error('invalid proton seed body: emails must be an array of proton mailbox addresses');
  }
  const rawEmails = body['emails'] as unknown[];
  if (rawEmails.length === 0) throw new Error('invalid proton seed body: emails must not be empty');
  const seen = new Set<string>();
  const emails: string[] = [];
  rawEmails.forEach((raw, i) => {
    if (typeof raw !== 'string' || raw.trim() === '') {
      throw new Error(`invalid proton seed body: emails[${i}] is not an email address (got ${JSON.stringify(raw)})`);
    }
    const email = raw.trim().toLowerCase();
    if (!email.includes('@')) {
      throw new Error(`invalid proton seed body: emails[${i}] ("${raw}") is not an email address`);
    }
    if (!seen.has(email)) {
      seen.add(email);
      emails.push(email);
    }
  });
  return emails;
}
