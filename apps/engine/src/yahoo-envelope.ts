/**
 * Mapping a Yahoo IMAP message -- fetched in-process by the engine's
 * own reader (see yahoo-imap.ts) -- into the stored row shape (the
 * same MessageRow the gmail and outlook envelopes produce, so the
 * mirror and the shell never learn which provider a row came from).
 *
 * Yahoo has no OAuth mail scopes for a self-hosted reader and its
 * REST mail API is retired, so the reader logs into
 * imap.mail.yahoo.com with a per-account app-specific password and
 * reads the INBOX over IMAP. The stable id is the UID pair:
 * gmail_id is `yahoo:<uidvalidity>:<uid>` -- the UID alone is only
 * unique while UIDVALIDITY holds, and the reader re-lists from UID 1
 * when it changes, so the pair is what keeps a re-list from
 * duplicating rows (the upsert dedupes on (account, gmail_id)).
 *
 * Bodies are NOT parsed here: ImapFlow hands the reader the parsed
 * envelope + bodyStructure, and the reader downloads the text/plain
 * and text/html parts ImapFlow already decoded to UTF-8. This module
 * only picks WHICH parts to download (pickTextParts) and maps the
 * result into a row. Anything malformed is a loud 400 naming the
 * exact field -- a client bug must surface here, not land as a
 * half-written row.
 */

import type { MessageRow } from './envelope.js';

/** the slice of ImapFlow's FetchMessageObject the mapping needs.
 *  ImapFlow's own types are structurally assignable to this, so the
 *  reader passes its fetch results straight in and the tests build
 *  plain objects -- no ImapFlow import in this module. */
export interface YahooAddress {
  name?: string;
  address?: string;
}

export interface YahooEnvelope {
  date?: Date | string;
  subject?: string;
  messageId?: string;
  from?: YahooAddress[];
  to?: YahooAddress[];
}

export interface YahooBodyStructure {
  /** MIME part number ("1", "1.2", ...). The root of a single-part
   *  message has none -- see pickTextParts for the '1' rule. */
  part?: string;
  type: string;
  disposition?: string;
  dispositionParameters?: Record<string, string>;
  childNodes?: YahooBodyStructure[];
}

export interface YahooFetchedMessage {
  uid: number;
  flags?: Set<string>;
  internalDate?: Date | string;
  envelope?: YahooEnvelope;
  bodyStructure?: YahooBodyStructure;
}

/** walk a bodyStructure picking the first text/plain and first
 *  text/html leaf to download, and flagging attachments. Rules:
 *  - a leaf with disposition 'attachment', or a filename, or any
 *    non-text/* type, is an attachment, never a body candidate.
 *  - text/* types that are not plain/html (text/calendar, text/csv)
 *    are attachments too -- they are not the readable body.
 *  - message/rfc822 is an attachment: its childNodes reuse the
 *    wrapper's part number, so descending would download the whole
 *    encapsulated message as if it were body text.
 *  - a single-part message's root has no part number (ImapFlow only
 *    numbers children of a multipart root): its body is part '1'
 *    (RFC 3501 6.4.5 -- a non-multipart message's body is part 1). */
export function pickTextParts(structure: YahooBodyStructure | undefined): {
  textPart: string | null;
  htmlPart: string | null;
  hasAttachment: boolean;
} {
  let textPart: string | null = null;
  let htmlPart: string | null = null;
  let hasAttachment = false;
  const walk = (node: YahooBodyStructure): void => {
    const type = node.type.toLowerCase();
    if (type === 'message/rfc822') {
      hasAttachment = true;
      return;
    }
    if (type.startsWith('multipart/')) {
      for (const child of node.childNodes ?? []) walk(child);
      return;
    }
    const disposition = (node.disposition ?? '').toLowerCase();
    const filename = node.dispositionParameters?.['filename'];
    if (disposition === 'attachment' || filename) {
      hasAttachment = true;
      return;
    }
    if (type === 'text/plain' && textPart === null) {
      textPart = node.part ?? '1';
      return;
    }
    if (type === 'text/html' && htmlPart === null) {
      htmlPart = node.part ?? '1';
      return;
    }
    // any other leaf (image/*, application/*, text/calendar, ...) is
    // not readable body text: it rides along as an attachment.
    hasAttachment = true;
  };
  if (structure) walk(structure);
  return { textPart, htmlPart, hasAttachment };
}

/** an IMAP date (envelope Date header or INTERNALDATE) -> ms epoch.
 *  The Date header wins, INTERNALDATE is the fallback -- the same
 *  rule the gmail envelope uses. Unparseable/missing dates become 0
 *  (the shell shows no date), never a guessed date. */
function dateMs(value: Date | string | undefined): number {
  if (value === undefined) return 0;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function formatAddress(a: YahooAddress): string {
  const name = (a.name ?? '').trim();
  const address = (a.address ?? '').trim();
  if (name && address) return `${name} <${address}>`;
  return address || name;
}

/** strip html to plain text for the snippet: tags out, entities
 *  left as-is (the shell renders the stored html, the snippet is
 *  only a preview line). */
function stripHtml(html: string): string {
  return html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function snippetFrom(text: string | null, html: string | null): string {
  const source = text ?? (html ? stripHtml(html) : '');
  const collapsed = source.replace(/\s+/g, ' ').trim();
  return collapsed.slice(0, 200);
}

/** one fetched IMAP message -> a mirror row. uidValidity is the
 *  mailbox's UIDVALIDITY at fetch time (part of the stable id);
 *  bodies are the downloaded text/html parts (null when the message
 *  has no such part, or the download failed -- headers-only). */
export function toYahooRow(
  msg: YahooFetchedMessage,
  uidValidity: bigint | number,
  bodies: { text: string | null; html: string | null },
): MessageRow {
  const envelope = msg.envelope ?? {};
  const from = envelope.from?.[0];
  const flags = msg.flags ?? new Set<string>();
  const labels = ['INBOX'];
  if (!flags.has('\\Seen')) labels.push('UNREAD');
  const gmailId = `yahoo:${String(uidValidity)}:${msg.uid}`;
  return {
    gmailId,
    // IMAP has no server thread id: the Message-ID is the thread key,
    // so each message is its own thread unless a client threads on
    // In-Reply-To later. A message with no Message-ID threads on its
    // own id -- never on another message's.
    threadId: envelope.messageId ?? gmailId,
    internalDate: dateMs(envelope.date) || dateMs(msg.internalDate),
    fromAddr: (from?.address ?? '').trim(),
    fromName: (from?.name ?? '').trim(),
    toAddr: (envelope.to ?? []).map(formatAddress).join(', '),
    subject: envelope.subject ?? '',
    snippet: snippetFrom(bodies.text, bodies.html),
    labelIds: labels,
    hasAttachment: pickTextParts(msg.bodyStructure).hasAttachment,
    bodyText: bodies.text,
    bodyHtml: bodies.html,
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function asString(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

/** validate a POST /api/yahoo/seed body: { emails: [...] }. returns
 *  the addresses lowercased, trimmed and deduped. throws loudly. */
export function validateYahooSeedBody(body: unknown): string[] {
  if (!isRecord(body)) throw new Error('invalid yahoo seed body: the body must be a JSON object { emails: [...] }');
  if (!Array.isArray(body['emails'])) {
    throw new Error('invalid yahoo seed body: emails must be an array of yahoo mailbox addresses');
  }
  const rawEmails = body['emails'] as unknown[];
  if (rawEmails.length === 0) throw new Error('invalid yahoo seed body: emails must not be empty');
  const seen = new Set<string>();
  const emails: string[] = [];
  rawEmails.forEach((raw, i) => {
    if (typeof raw !== 'string' || raw.trim() === '') {
      throw new Error(`invalid yahoo seed body: emails[${i}] is not an email address (got ${JSON.stringify(raw)})`);
    }
    const email = raw.trim().toLowerCase();
    if (!email.includes('@')) {
      throw new Error(`invalid yahoo seed body: emails[${i}] ("${raw}") is not an email address`);
    }
    if (!seen.has(email)) {
      seen.add(email);
      emails.push(email);
    }
  });
  return emails;
}

/** a yahoo app-specific password: 16 letters/digits. Yahoo shows it
 *  in four groups of four separated by spaces, so spaces are stripped
 *  before the check -- but the stripped value must be exactly 16
 *  alphanumeric chars, nothing else. */
export const YAHOO_APP_PASSWORD_LENGTH = 16;

function invalidCredentials(detail: string): Error {
  return new Error(`invalid yahoo credentials body: ${detail}`);
}

/** validate a POST /api/yahoo/credentials body: { account,
 *  appPassword }. returns the account (lowercased) and the app
 *  password with spaces stripped. throws loudly, naming the rule
 *  the input broke -- a wrong-length password must fail here, not
 *  burn an IMAP login attempt against yahoo. */
export function validateYahooCredentialsBody(body: unknown): { account: string; appPassword: string } {
  if (!isRecord(body)) throw invalidCredentials('the body must be a JSON object { account, appPassword }');
  const accountRaw = asString(body['account']);
  if (accountRaw === null || accountRaw.trim() === '') {
    throw invalidCredentials('account is required (a yahoo mailbox address, seeded first with POST /api/yahoo/seed)');
  }
  const account = accountRaw.trim().toLowerCase();
  if (!account.includes('@')) throw invalidCredentials(`account "${accountRaw}" is not an email address`);
  const passwordRaw = asString(body['appPassword']);
  if (passwordRaw === null || passwordRaw.trim() === '') {
    throw invalidCredentials(
      'appPassword is required (the 16-character yahoo app password -- create one at login.yahoo.com/account/security)',
    );
  }
  const appPassword = passwordRaw.replace(/\s+/g, '');
  if (appPassword.length !== YAHOO_APP_PASSWORD_LENGTH || !/^[A-Za-z0-9]+$/.test(appPassword)) {
    throw invalidCredentials(
      `appPassword must be exactly ${YAHOO_APP_PASSWORD_LENGTH} letters/digits (spaces are stripped before the check) -- ` +
        `got ${appPassword.length} characters after stripping. create a fresh one at login.yahoo.com/account/security.`,
    );
  }
  return { account, appPassword };
}
