import assert from 'node:assert/strict';
import test from 'node:test';
import type { GmailMessage } from '../src/envelope.js';
import {
  UnsubscribeError,
  findBodyUnsubscribeLink,
  findEspLink,
  findOneClickUrl,
  parseListUnsubscribe,
  parseMailto,
  unsubscribeMessage,
  type UnsubscribeDeps,
} from '../src/unsubscribe.js';

/**
 * the dispatcher, exercised with fake deps: a canned GmailMessage
 * (headers + bodies, as getMessageFull returns them), a stub fetch
 * recording every outbound call, and a stub send recording the raw
 * it was given. no network, no real gmail -- the dispatcher is the
 * unit under test, including the rule that the header is fresh-fetched
 * (getMessageFull is called for every run, never a stored copy).
 */

function b64url(s: string): string {
  return Buffer.from(s, 'utf8').toString('base64url');
}

function message(headers: [string, string][], html: string | null, text: string | null): GmailMessage {
  const parts: { mimeType: string; body: { data: string } }[] = [];
  if (text !== null) parts.push({ mimeType: 'text/plain', body: { data: b64url(text) } });
  if (html !== null) parts.push({ mimeType: 'text/html', body: { data: b64url(html) } });
  return {
    id: 'm-1',
    threadId: 't-1',
    payload: {
      mimeType: 'multipart/alternative',
      headers: headers.map(([name, value]) => ({ name, value })),
      parts,
    },
  };
}

interface RecordedFetch {
  url: string;
  method: string;
  body?: string;
}

function stubFetch(answer: (call: RecordedFetch) => { status: number; url?: string }) {
  const calls: RecordedFetch[] = [];
  // the dispatcher reads res.ok / res.status / res.url, so the stub
  // returns a plain object shaped like a Response (Response.url is
  // read-only on the real object).
  const fetchFn = (async (input: unknown, init?: { method?: string; body?: string }) => {
    const call: RecordedFetch = { url: String(input), method: init?.method ?? 'GET', body: init?.body };
    calls.push(call);
    const { status, url } = answer(call);
    return { ok: status >= 200 && status < 300, status, url: url ?? String(input) };
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

function depsFor(msg: GmailMessage, fetchFn: typeof fetch, sent: string[]): UnsubscribeDeps {
  return {
    getMessageFull: async (account: string, id: string) => {
      assert.equal(account, 'a@example.com');
      assert.equal(id, 'm-1');
      return msg;
    },
    send: async (_account: string, raw: string) => {
      sent.push(raw);
      return { id: 'sent-1' };
    },
    fetchFn,
  };
}

test('parseListUnsubscribe splits https and mailto, commas inside a URL stay whole', () => {
  const { http, mailto } = parseListUnsubscribe(
    '<https://example.com/u?id=1,2&x=y>, <mailto:leave@example.com?subject=bye>',
  );
  assert.deepEqual(http, ['https://example.com/u?id=1,2&x=y']);
  assert.deepEqual(mailto, ['mailto:leave@example.com?subject=bye']);
});

test('one-click needs the Post header: URL alone is not enough', () => {
  const header = '<https://example.com/one-click>, <mailto:leave@example.com>';
  assert.equal(findOneClickUrl(header, 'List-Unsubscribe=One-Click'), 'https://example.com/one-click');
  assert.equal(findOneClickUrl(header, ''), null);
  assert.equal(findOneClickUrl('<http://example.com/one-click>', 'List-Unsubscribe=One-Click'), null);
});

test('parseMailto decodes subject and body params', () => {
  const parsed = parseMailto('mailto:leave@example.com?subject=Please%20unsubscribe%20me&body=bye');
  assert.deepEqual(parsed, { to: 'leave@example.com', subject: 'Please unsubscribe me', body: 'bye' });
  assert.equal(parseMailto('mailto:'), null);
});

test('body link: href match wins, anchor-text match is the fallback, none is null', () => {
  const html = '<p>click <a href="https://example.com/manage">manage preferences</a> or ' +
    '<a href="https://example.com/unsubscribe?id=9">here</a></p>';
  assert.equal(findBodyUnsubscribeLink(html, null), 'https://example.com/unsubscribe?id=9');
  const byText = '<p><a href="https://example.com/x">unsubscribe from this list</a></p>';
  assert.equal(findBodyUnsubscribeLink(byText, null), 'https://example.com/x');
  assert.equal(findBodyUnsubscribeLink('<p>no links here</p>', 'plain text, no links'), null);
});

test('ESP link: createsend token links match on URL shape, plain unsubscribe links do not', () => {
  const imageAnchor = '<a href="https://news.example.createsend.com/t/j-u-abc123/"><img src="https://example.com/footer.png"></a>';
  assert.deepEqual(findEspLink(imageAnchor, null), { name: 'createsend', url: 'https://news.example.createsend.com/t/j-u-abc123/' });
  assert.equal(findEspLink('<a href="https://example.com/unsubscribe">unsubscribe</a>', null), null);
});

test('dispatcher one-click: POSTs List-Unsubscribe=One-Click and reports the method', async () => {
  const msg = message(
    [
      ['From', 'News <news@example.com>'],
      ['List-Unsubscribe', '<https://example.com/one-click>, <mailto:leave@example.com>'],
      ['List-Unsubscribe-Post', 'List-Unsubscribe=One-Click'],
    ],
    null,
    null,
  );
  const sent: string[] = [];
  const { calls, fetchFn } = stubFetch(() => ({ status: 200 }));
  const deps = depsFor(msg, fetchFn, sent);
  const out = await unsubscribeMessage(deps, 'a@example.com', 'm-1');
  assert.equal(out.method, 'one-click');
  assert.equal(out.sender, 'News <news@example.com>');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.method, 'POST');
  assert.equal(calls[0]?.url, 'https://example.com/one-click');
  assert.equal(calls[0]?.body, 'List-Unsubscribe=One-Click');
  assert.deepEqual(sent, [], 'no mail was sent on the one-click path');
});

test('dispatcher falls through to mailto when the one-click POST refuses', async () => {
  const msg = message(
    [
      ['From', 'News <news@example.com>'],
      ['List-Unsubscribe', '<https://example.com/one-click>, <mailto:leave@example.com?subject=unsubscribe%20me>'],
      ['List-Unsubscribe-Post', 'List-Unsubscribe=One-Click'],
    ],
    null,
    null,
  );
  const sent: string[] = [];
  const { calls, fetchFn } = stubFetch((call) => (call.url.includes('one-click') ? { status: 500 } : { status: 200 }));
  const deps = depsFor(msg, fetchFn, sent);
  const out = await unsubscribeMessage(deps, 'a@example.com', 'm-1');
  assert.equal(out.method, 'mailto');
  assert.equal(sent.length, 1);
  const mime = Buffer.from(sent[0] as string, 'base64url').toString('utf8');
  assert.ok(mime.includes('To: leave@example.com'), `mailto recipient, got ${mime.split('\r\n')[0]}`);
  assert.ok(mime.includes('Subject: unsubscribe me'), 'mailto subject from the URI param');
  assert.equal(calls.length, 1, 'only the failed one-click POST went out as fetch');
});

test('dispatcher mailto: no Post header means no POST attempt, straight to mail', async () => {
  const msg = message(
    [
      ['From', 'Shop <shop@example.com>'],
      ['List-Unsubscribe', '<mailto:leave@example.com>'],
    ],
    null,
    null,
  );
  const sent: string[] = [];
  const { calls, fetchFn } = stubFetch(() => ({ status: 200 }));
  const deps = depsFor(msg, fetchFn, sent);
  const out = await unsubscribeMessage(deps, 'a@example.com', 'm-1');
  assert.equal(out.method, 'mailto');
  assert.equal(calls.length, 0, 'no fetch was made on the mailto path');
  const mime = Buffer.from(sent[0] as string, 'base64url').toString('utf8');
  assert.ok(mime.includes('Subject: unsubscribe'), 'default subject when the mailto carries none');
});

test('dispatcher body link: no header at all, the footer link is followed', async () => {
  const msg = message(
    [['From', 'Blog <blog@example.com>']],
    '<p>thanks for reading. <a href="https://blog.example.com/unsubscribe/abc">unsubscribe here</a></p>',
    null,
  );
  const sent: string[] = [];
  const { calls, fetchFn } = stubFetch(() => ({ status: 200 }));
  const deps = depsFor(msg, fetchFn, sent);
  const out = await unsubscribeMessage(deps, 'a@example.com', 'm-1');
  assert.equal(out.method, 'body-link');
  assert.equal(calls[0]?.method, 'GET');
  assert.equal(calls[0]?.url, 'https://blog.example.com/unsubscribe/abc');
  assert.deepEqual(sent, []);
});

test('dispatcher ESP: createsend token link behind an image anchor, invisible to the body-link step', async () => {
  const msg = message(
    [['From', 'Shop <shop@example.com>']],
    '<p><a href="https://shop.example.createsend.com/t/j-u-abc123/"><img src="https://example.com/footer.png"></a></p>',
    null,
  );
  const sent: string[] = [];
  const { calls, fetchFn } = stubFetch(() => ({ status: 200 }));
  const deps = depsFor(msg, fetchFn, sent);
  const out = await unsubscribeMessage(deps, 'a@example.com', 'm-1');
  assert.equal(out.method, 'esp:createsend');
  assert.equal(calls[0]?.url, 'https://shop.example.createsend.com/t/j-u-abc123/');
});

test('dispatcher loud error: nothing to try, the error names the sender and every step', async () => {
  const msg = message([['From', 'Quiet <quiet@example.com>']], '<p>just a note, no footer.</p>', 'just a note');
  const sent: string[] = [];
  const { calls, fetchFn } = stubFetch(() => ({ status: 200 }));
  const deps = depsFor(msg, fetchFn, sent);
  await assert.rejects(unsubscribeMessage(deps, 'a@example.com', 'm-1'), (e: unknown) => {
    assert.ok(e instanceof UnsubscribeError, 'the error is an UnsubscribeError');
    const text = (e as Error).message;
    assert.ok(text.includes('quiet@example.com'), 'the sender is named');
    assert.ok(text.includes('no List-Unsubscribe header'), 'the missing header is named');
    assert.ok(text.includes('no unsubscribe link in the message body'), 'the missing body link is named');
    assert.ok(text.includes('no known provider unsubscribe flow matched'), 'the missing ESP flow is named');
    return true;
  });
  assert.equal(calls.length, 0, 'nothing was fetched on the failure path');
  assert.deepEqual(sent, [], 'nothing was sent on the failure path');
});
