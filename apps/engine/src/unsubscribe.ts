/**
 * Unsubscribe dispatcher: one button, five ways to leave a list.
 *
 * A mail's List-Unsubscribe header is the honest signal, but senders
 * disagree about everything else -- some advertise a one-click POST,
 * some want a mail back, some only hide a link in the body, and a few
 * (Campaign Monitor's Createsend) use opaque one-shot token links no
 * generic matcher can see. The dispatcher tries each in turn and the
 * first success wins; when nothing works it throws a loud error
 * naming the sender and every step that was tried, never a quiet ok.
 *
 * The header is always FRESH-fetched from the Gmail API for the
 * message (getMessageFull) -- the mirror stores no List-Unsubscribe
 * headers, and a stored copy could predate a sender rotating their
 * unsubscribe URL.
 */

import { buildRawMessage } from './compose.js';
import { extractBodies, header, type GmailMessage } from './envelope.js';

export class UnsubscribeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsubscribeError';
  }
}

export type UnsubscribeMethod = 'one-click' | 'mailto' | 'body-link' | 'esp:createsend';

export interface UnsubscribeResult {
  ok: true;
  method: UnsubscribeMethod;
  /** the From header of the message, so the caller can name who was left. */
  sender: string;
  detail: string;
}

export interface UnsubscribeDeps {
  /** fresh full fetch from the Gmail API -- never the mirror. */
  getMessageFull: (account: string, id: string) => Promise<GmailMessage>;
  /** the engine's existing send path (sync.sendMessage). */
  send: (account: string, raw: string) => Promise<unknown>;
  /** injectable for tests; defaults to the global fetch. */
  fetchFn?: typeof fetch;
}

const FETCH_TIMEOUT_MS = 10_000;

/** split a List-Unsubscribe value into its angle-bracketed URIs.
 *  the regex walks `<...>` pairs, so a comma inside a query string
 *  never splits a URL in half. */
export function parseListUnsubscribe(value: string): { http: string[]; mailto: string[] } {
  const http: string[] = [];
  const mailto: string[] = [];
  for (const m of value.matchAll(/<([^>]*)>/g)) {
    const uri = (m[1] ?? '').trim();
    if (uri.toLowerCase().startsWith('mailto:')) mailto.push(uri);
    else if (/^https?:\/\//i.test(uri)) http.push(uri);
  }
  return { http, mailto };
}

/** the one-click POST target (RFC 8058): an https URL in
 *  List-Unsubscribe AND a List-Unsubscribe-Post header advertising
 *  one-click. without the Post header the sender has not offered a
 *  one-click flow -- POSTing anyway would be a guess, so this returns
 *  null and the dispatcher falls through to mailto / body link. */
export function findOneClickUrl(listUnsubscribe: string, listUnsubscribePost: string): string | null {
  if (!/list-unsubscribe\s*=\s*one-click/i.test(listUnsubscribePost)) return null;
  const { http } = parseListUnsubscribe(listUnsubscribe);
  return http.find((u) => u.toLowerCase().startsWith('https://')) ?? null;
}

export interface ParsedMailto {
  to: string;
  subject?: string;
  body?: string;
}

/** parse a mailto: URI, including its ?subject= / ?body= params
 *  (URLSearchParams decodes them). returns null when there is no
 *  address to send to. */
export function parseMailto(uri: string): ParsedMailto | null {
  const rest = uri.replace(/^mailto:/i, '');
  const [addrPart, queryPart] = rest.split('?', 2);
  let to = '';
  try {
    to = decodeURIComponent(addrPart ?? '').trim();
  } catch {
    to = (addrPart ?? '').trim();
  }
  if (!to) return null;
  const out: ParsedMailto = { to };
  if (queryPart) {
    const params = new URLSearchParams(queryPart);
    const subject = params.get('subject');
    const body = params.get('body');
    if (subject !== null) out.subject = subject;
    if (body !== null) out.body = body;
  }
  return out;
}

interface LinkCandidate {
  href: string;
  text: string;
}

/** every link in the message: anchor hrefs (with their text) from the
 *  html part, plus bare URLs from the text part. html entities in an
 *  href (&amp;) are decoded so the URL fetches as written. */
export function collectLinks(html: string | null, text: string | null): LinkCandidate[] {
  const out: LinkCandidate[] = [];
  const seen = new Set<string>();
  const push = (href: string, anchorText: string) => {
    const clean = href.replace(/&amp;/g, '&').trim();
    if (!/^https?:\/\//i.test(clean) || seen.has(clean)) return;
    seen.add(clean);
    out.push({ href: clean, text: anchorText });
  };
  if (html) {
    for (const m of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi)) {
      const attrs = m[1] ?? '';
      const href = /href\s*=\s*"([^"]*)"|href\s*=\s*'([^']*)'/i.exec(attrs);
      const url = href?.[1] ?? href?.[2] ?? '';
      if (url) push(url, (m[2] ?? '').replace(/<[^>]*>/g, '').trim());
    }
  }
  if (text) {
    for (const m of text.matchAll(/https?:\/\/[^\s"'<>]+/gi)) push(m[0], '');
  }
  return out;
}

/** the generic body/footer link: a href (or its anchor text) that
 *  says "unsubscribe". href matches win over anchor-text matches --
 *  a link whose text is "manage preferences" but whose href carries
 *  unsubscribe is still the unsubscribe link. */
export function findBodyUnsubscribeLink(html: string | null, text: string | null): string | null {
  const links = collectLinks(html, text);
  const hrefHit = links.find((l) => /unsubscribe/i.test(l.href));
  if (hrefHit) return hrefHit.href;
  const textHit = links.find((l) => /unsubscribe/i.test(l.text));
  return textHit?.href ?? null;
}

/** provider flows the generic link step cannot see: a one-shot
 *  unsubscribe URL whose shape carries no "unsubscribe" word at all,
 *  so neither the href nor the anchor text gives it away. Campaign
 *  Monitor (Createsend) is the concrete case -- its unsubscribe links
 *  are opaque token URLs (`<client>.createsend.com/t/...`), often
 *  behind an image anchor with no text. Substack and Mailchimp need
 *  no row here: their unsubscribe URLs literally contain
 *  "unsubscribe", so the body-link step already finds them. the
 *  table is the extension point -- a new provider is one row, not a
 *  new code path. */
export const ESP_FLOWS: { name: 'createsend'; pattern: RegExp }[] = [
  { name: 'createsend', pattern: /createsend\.com\/t\//i },
];

export function findEspLink(html: string | null, text: string | null): { name: 'createsend'; url: string } | null {
  const links = collectLinks(html, text);
  for (const flow of ESP_FLOWS) {
    const hit = links.find((l) => flow.pattern.test(l.href));
    if (hit) return { name: flow.name, url: hit.href };
  }
  return null;
}

function detailOf(e: unknown): string {
  return e instanceof Error ? e.message.replace(/\s+/g, ' ').slice(0, 200) : String(e);
}

/** run the dispatcher for one message. the fresh Gmail fetch is the
 *  first thing that happens -- every step below reads the headers and
 *  bodies of THAT fetch, never the mirror. */
export async function unsubscribeMessage(
  deps: UnsubscribeDeps,
  account: string,
  id: string,
): Promise<UnsubscribeResult> {
  const fetchFn = deps.fetchFn ?? globalThis.fetch;
  const msg = await deps.getMessageFull(account, id);
  const payload = msg.payload;
  const sender = header(payload, 'From') || account;
  const listUnsub = header(payload, 'List-Unsubscribe');
  const listUnsubPost = header(payload, 'List-Unsubscribe-Post');
  const { text, html } = extractBodies(payload);
  const attempts: string[] = [];

  // 1. one-click POST (RFC 8058).
  const oneClick = findOneClickUrl(listUnsub, listUnsubPost);
  if (oneClick) {
    try {
      const res = await fetchFn(oneClick, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'List-Unsubscribe=One-Click',
        redirect: 'follow',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (res.ok) {
        return { ok: true, method: 'one-click', sender, detail: `one-click POST to ${oneClick} answered ${res.status}` };
      }
      attempts.push(`one-click POST to ${oneClick} answered ${res.status}`);
    } catch (e) {
      attempts.push(`one-click POST to ${oneClick} failed: ${detailOf(e)}`);
    }
  } else if (listUnsub) {
    attempts.push('List-Unsubscribe has no one-click URL (no https URL, or the List-Unsubscribe-Post header is missing)');
  } else {
    attempts.push('no List-Unsubscribe header on the message');
  }

  // 2. mailto: in the List-Unsubscribe header, via the engine's send path.
  const { mailto } = parseListUnsubscribe(listUnsub);
  const parsed = mailto.length > 0 ? parseMailto(mailto[0] as string) : null;
  if (parsed) {
    try {
      const raw = buildRawMessage({ to: parsed.to, subject: parsed.subject ?? 'unsubscribe', body: parsed.body ?? '' });
      await deps.send(account, raw);
      return { ok: true, method: 'mailto', sender, detail: `unsubscribe mail sent to ${parsed.to}` };
    } catch (e) {
      attempts.push(`mailto ${parsed.to} failed: ${detailOf(e)}`);
    }
  } else if (listUnsub) {
    attempts.push('List-Unsubscribe has no mailto address');
  }

  // 3. unsubscribe link in the body / footer.
  const bodyLink = findBodyUnsubscribeLink(html, text);
  if (bodyLink) {
    try {
      const res = await fetchFn(bodyLink, { redirect: 'follow', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (res.ok) {
        return { ok: true, method: 'body-link', sender, detail: `unsubscribe link ${res.url || bodyLink} answered ${res.status}` };
      }
      attempts.push(`body unsubscribe link ${bodyLink} answered ${res.status}`);
    } catch (e) {
      attempts.push(`body unsubscribe link ${bodyLink} failed: ${detailOf(e)}`);
    }
  } else {
    attempts.push('no unsubscribe link in the message body');
  }

  // 4. per-sender ESP flow, matched on URL shape.
  const esp = findEspLink(html, text);
  if (esp) {
    try {
      const res = await fetchFn(esp.url, { redirect: 'follow', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (res.ok) {
        return { ok: true, method: `esp:${esp.name}`, sender, detail: `${esp.name} unsubscribe link ${res.url || esp.url} answered ${res.status}` };
      }
      attempts.push(`${esp.name} unsubscribe link ${esp.url} answered ${res.status}`);
    } catch (e) {
      attempts.push(`${esp.name} unsubscribe link ${esp.url} failed: ${detailOf(e)}`);
    }
  } else {
    attempts.push('no known provider unsubscribe flow matched');
  }

  // 5. loud failure: the sender, and everything that was tried.
  throw new UnsubscribeError(`could not unsubscribe from ${sender}: ${attempts.join('; ')}`);
}
