/**
 * Mapping Gmail's message resource into the stored row shape, plus body
 * extraction. Header/date/address handling follows the same rules the
 * local inbox settled on (emails/inbox/gmail-list.mjs): the Date header
 * wins, internalDate is the fallback; flags come from labelIds.
 */

export interface GmailHeader {
  name: string;
  value: string;
}
export interface GmailPart {
  mimeType?: string;
  filename?: string;
  headers?: GmailHeader[];
  body?: { data?: string; size?: number };
  parts?: GmailPart[];
}
export interface GmailMessage {
  id: string;
  threadId: string;
  labelIds?: string[];
  snippet?: string;
  internalDate?: string;
  payload?: GmailPart & { headers?: GmailHeader[] };
}

export function header(payload: { headers?: GmailHeader[] } | undefined, name: string): string {
  const want = name.toLowerCase();
  const hit = (payload?.headers ?? []).find((h) => h && String(h.name).toLowerCase() === want);
  return hit && typeof hit.value === 'string' ? hit.value : '';
}

/** "Name <a@b>" -> { name, email }; "a@b" -> { name:'', email:'a@b' } */
export function parseFirstAddress(raw: string): { name: string; email: string } {
  if (!raw) return { name: '', email: '' };
  const m = /^\s*"?([^"<]*?)"?\s*<([^>]+)>/.exec(raw);
  if (m) return { name: (m[1] ?? '').trim(), email: (m[2] ?? '').trim() };
  return { name: '', email: raw.trim() };
}

export interface MessageRow {
  gmailId: string;
  threadId: string;
  internalDate: number;
  fromAddr: string;
  fromName: string;
  toAddr: string;
  subject: string;
  snippet: string;
  labelIds: string[];
  hasAttachment: boolean;
  bodyText: string | null;
  bodyHtml: string | null;
}

function partHasAttachment(part: GmailPart): boolean {
  if (part.filename) return true;
  return (part.parts ?? []).some(partHasAttachment);
}

function decodeBody(data: string): string {
  return Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
}

/** walk the part tree collecting the first text/plain and first text/html. */
export function extractBodies(part: GmailPart | undefined): { text: string | null; html: string | null } {
  let text: string | null = null;
  let html: string | null = null;
  const walk = (p: GmailPart): void => {
    if (p.mimeType === 'text/plain' && text === null && p.body?.data) text = decodeBody(p.body.data);
    if (p.mimeType === 'text/html' && html === null && p.body?.data) html = decodeBody(p.body.data);
    for (const child of p.parts ?? []) walk(child);
  };
  if (part) walk(part);
  return { text, html };
}

export function toRow(message: GmailMessage, withBody: boolean): MessageRow {
  const payload = message.payload;
  const from = parseFirstAddress(header(payload, 'From'));
  const internal = Number(message.internalDate);
  const bodies = withBody ? extractBodies(payload) : { text: null, html: null };
  return {
    gmailId: message.id,
    threadId: message.threadId || '',
    internalDate: Number.isFinite(internal) && internal > 0 ? internal : 0,
    fromAddr: from.email,
    fromName: from.name,
    toAddr: header(payload, 'To'),
    subject: header(payload, 'Subject'),
    snippet: message.snippet ?? '',
    labelIds: Array.isArray(message.labelIds) ? message.labelIds : [],
    hasAttachment: payload ? partHasAttachment(payload) : false,
    bodyText: bodies.text,
    bodyHtml: bodies.html,
  };
}
