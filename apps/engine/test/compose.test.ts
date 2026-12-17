import assert from 'node:assert/strict';
import test from 'node:test';
import { buildMimeMessage, buildRawMessage } from '../src/compose.js';

function decodeRaw(raw: string): string {
  return Buffer.from(raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
}

test('raw is base64url of a CRLF mime message with the core headers', () => {
  const raw = buildRawMessage({ to: 'a@b.com', subject: 'hello', body: 'first line\nsecond line' });
  assert.ok(!/[+/=]/.test(raw), 'raw uses the url-safe alphabet, no padding');
  const mime = decodeRaw(raw);
  assert.ok(mime.startsWith('To: a@b.com\r\n'), 'To header first, CRLF endings');
  assert.ok(mime.includes('\r\nSubject: hello\r\n'));
  assert.ok(mime.includes('\r\nMIME-Version: 1.0\r\n'));
  assert.ok(mime.includes('Content-Type: text/plain; charset=UTF-8'));
  assert.ok(!mime.includes('\n') || mime.split('\r\n').every((l) => !l.includes('\n')), 'no bare LF line endings');
  const bodyB64 = mime.split('\r\n\r\n')[1]?.replace(/\r\n/g, '') ?? '';
  assert.equal(Buffer.from(bodyB64, 'base64').toString('utf8'), 'first line\nsecond line', 'body round-trips');
});

test('cc and bcc headers appear only when given', () => {
  const bare = buildMimeMessage({ to: 'a@b.com', subject: 's', body: 'x' });
  assert.ok(!/^Cc:/m.test(bare));
  assert.ok(!/^Bcc:/m.test(bare));
  const full = buildMimeMessage({ to: 'a@b.com', cc: 'c@d.com', bcc: 'e@f.com', subject: 's', body: 'x' });
  assert.ok(full.includes('\r\nCc: c@d.com\r\n'));
  assert.ok(full.includes('\r\nBcc: e@f.com\r\n'));
});

test('a reply carries In-Reply-To and References with the answered id', () => {
  const mime = buildMimeMessage({ to: 'a@b.com', subject: 'Re: s', body: 'x', inReplyToMessageId: 'msg-42' });
  assert.ok(mime.includes('\r\nIn-Reply-To: msg-42\r\n'));
  assert.ok(mime.includes('\r\nReferences: msg-42\r\n'));
});

test('a non-ascii subject goes out as an RFC 2047 encoded-word', () => {
  const mime = buildMimeMessage({ to: 'a@b.com', subject: 'café ☕', body: 'x' });
  const line = mime.split('\r\n').find((l) => l.startsWith('Subject: ')) ?? '';
  assert.ok(line.startsWith('Subject: =?UTF-8?B?'), `subject encoded, got: ${line}`);
  const decoded = Buffer.from(line.slice('Subject: =?UTF-8?B?'.length, -2), 'base64').toString('utf8');
  assert.equal(decoded, 'café ☕');
});

test('header injection is refused loudly, not sanitized quietly', () => {
  assert.throws(
    () => buildMimeMessage({ to: 'a@b.com\r\nBcc: evil@x.com', subject: 's', body: 'x' }),
    /line break/,
  );
  assert.throws(() => buildMimeMessage({ to: 'a@b.com', subject: 's\nX-Injected: 1', body: 'x' }), /line break/);
});

test('a missing recipient is refused', () => {
  assert.throws(() => buildRawMessage({ to: '  ', subject: 's', body: 'x' }), /recipient/);
});
