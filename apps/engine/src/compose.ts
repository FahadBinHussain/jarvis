/**
 * Outgoing message shaping: a plain-text RFC 822 message and its
 * base64url `raw` form, exactly what gmail's messages.send wants.
 *
 * Kept pure (no fetch, no state) so the shaping is unit-testable and the
 * client stays a transport. Deliberate choices:
 *
 * - no From header: gmail stamps the authenticated account itself, and a
 *   From we invented could only disagree with it.
 * - the body rides as base64 (wrapped at 76 cols): no line-ending or
 *   8bit-transport surprises between this builder and google's parser.
 * - non-ascii header values (a subject, usually) go out as an RFC 2047
 *   encoded-word instead of raw utf8 bytes in a header line.
 * - a CR or LF inside any header field is a hard error, named: header
 *   injection is the one compose bug that must never ship quietly.
 */

export interface OutgoingMessage {
  to: string;
  cc?: string;
  bcc?: string;
  subject: string;
  body: string;
  /** the gmail id of the message being answered. gmail threads on the
   *  send's threadId; the In-Reply-To / References headers carry this id
   *  so other clients thread it too. */
  inReplyToMessageId?: string;
}

const CRLF = '\r\n';

function headerField(name: string, value: string): string {
  if (/[\r\n]/.test(value)) {
    throw new Error(`compose: the ${name} header contains a line break -- refusing to build a message with an injectable header`);
  }
  return value;
}

function encodeHeaderValue(name: string, value: string): string {
  const checked = headerField(name, value);
  // eslint-disable-next-line no-control-regex
  if (/^[\x00-\x7f]*$/.test(checked)) return checked;
  return `=?UTF-8?B?${Buffer.from(checked, 'utf8').toString('base64')}?=`;
}

function wrapBase64(b64: string): string {
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 76) lines.push(b64.slice(i, i + 76));
  return lines.join(CRLF);
}

/** the RFC 822 text (CRLF line endings), before base64url encoding. */
export function buildMimeMessage(msg: OutgoingMessage): string {
  if (!msg.to || !msg.to.trim()) throw new Error('compose: a recipient (to) is required');
  const headers: [string, string][] = [
    ['To', headerField('To', msg.to)],
  ];
  if (msg.cc) headers.push(['Cc', headerField('Cc', msg.cc)]);
  if (msg.bcc) headers.push(['Bcc', headerField('Bcc', msg.bcc)]);
  headers.push(['Subject', encodeHeaderValue('Subject', msg.subject)]);
  if (msg.inReplyToMessageId) {
    const ref = headerField('In-Reply-To', msg.inReplyToMessageId);
    headers.push(['In-Reply-To', ref]);
    headers.push(['References', ref]);
  }
  headers.push(['MIME-Version', '1.0']);
  headers.push(['Content-Type', 'text/plain; charset=UTF-8']);
  headers.push(['Content-Transfer-Encoding', 'base64']);
  const bodyB64 = Buffer.from(msg.body, 'utf8').toString('base64');
  return headers.map(([n, v]) => `${n}: ${v}`).join(CRLF) + CRLF + CRLF + wrapBase64(bodyB64) + CRLF;
}

/** the `raw` field for messages.send: base64url of the MIME text. */
export function buildRawMessage(msg: OutgoingMessage): string {
  return Buffer.from(buildMimeMessage(msg), 'utf8').toString('base64url');
}
