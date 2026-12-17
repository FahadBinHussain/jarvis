import assert from 'node:assert/strict';
import test from 'node:test';
import type { EngineConfig } from '../src/config.js';
import { GmailApiError, GmailClient, buildConsentUrl } from '../src/gmail.js';

/**
 * the write methods' request shaping, exercised against a stubbed global
 * fetch: the token exchange answers a fake access token, gmail answers
 * canned resources, and every outgoing request is recorded so the test
 * can pin the URL, method and body each write produces. no network, no
 * real client -- the client itself is the unit under test.
 */

interface RecordedCall {
  url: string;
  method: string;
  body: unknown;
}

const cfg: EngineConfig = {
  port: 0,
  databaseUrl: 'postgres://unused',
  tokenEncryptionKey: Buffer.alloc(32),
  googleClientId: 'test-client',
  googleClientSecret: 'test-secret',
  googleRedirectUri: 'https://engine.example.com/oauth/callback',
  pubsubTopic: 'projects/test/topics/gmail-push',
  pubsubVerificationToken: 'test-token',
  sharedSecret: 'test-shared',
  catchupIntervalMs: 60_000,
  gmailCatchupIntervalMs: 30 * 60_000,
  outlookFullIntervalMs: 30 * 60_000,
  watchRenewWindowMs: 60_000,
  initialSyncLimit: 10,
  shellBaseUrl: 'https://shell.example.com',
  msClientId: null,
  msClientSecret: null,
  msTenant: 'common',
  msRedirectUri: null,
  protonBin: 'proton',
};

function stubFetch(gmailAnswer: (call: RecordedCall) => Response) {
  const calls: RecordedCall[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: { method?: string; body?: string }) => {
    const url = String(input);
    const rawBody = init?.body ? String(init.body) : undefined;
    const call: RecordedCall = {
      url,
      method: init?.method ?? 'GET',
      // the token exchange is form-encoded; gmail calls are JSON. record
      // each in the shape it was sent.
      body: rawBody === undefined ? undefined : rawBody.startsWith('{') ? JSON.parse(rawBody) : rawBody,
    };
    calls.push(call);
    if (url.startsWith('https://oauth2.googleapis.com/')) {
      return new Response(JSON.stringify({ access_token: 'fake-access-token', expires_in: 3600 }), { status: 200 });
    }
    return gmailAnswer(call);
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = original; } };
}

function client(email: string): GmailClient {
  return new GmailClient(cfg, async () => 'fake-refresh-token');
}

test('send posts {raw, threadId} to messages/send and returns the sent resource', async () => {
  const { calls, restore } = stubFetch(() =>
    new Response(JSON.stringify({ id: 'sent-1', threadId: 'thread-9', labelIds: ['SENT'] }), { status: 200 }));
  try {
    const out = await client('send@example.com').sendMessage('send@example.com', 'RAWBASE64URL', 'thread-9');
    const send = calls.find((c) => c.url.includes('/messages/send'));
    assert.ok(send, 'a messages/send call was made');
    assert.equal(send.method, 'POST');
    assert.deepEqual(send.body, { raw: 'RAWBASE64URL', threadId: 'thread-9' });
    assert.deepEqual(out, { id: 'sent-1', threadId: 'thread-9', labelIds: ['SENT'] });
  } finally {
    restore();
  }
});

test('send without a thread omits threadId from the body entirely', async () => {
  const { calls, restore } = stubFetch(() =>
    new Response(JSON.stringify({ id: 'sent-2', threadId: 'thread-new', labelIds: ['SENT'] }), { status: 200 }));
  try {
    await client('fresh@example.com').sendMessage('fresh@example.com', 'RAWBASE64URL');
    const send = calls.find((c) => c.url.includes('/messages/send'));
    assert.deepEqual(send?.body, { raw: 'RAWBASE64URL' });
  } finally {
    restore();
  }
});

test('batchModify posts the whole id list and both label sets in one call', async () => {
  const { calls, restore } = stubFetch(() => new Response(null, { status: 204 }));
  try {
    await client('mod@example.com').batchModify('mod@example.com', ['m1', 'm2'], ['STARRED'], ['INBOX', 'UNREAD']);
    const modify = calls.find((c) => c.url.includes('/messages/batchModify'));
    assert.ok(modify, 'a batchModify call was made');
    assert.equal(modify.method, 'POST');
    assert.deepEqual(modify.body, { ids: ['m1', 'm2'], addLabelIds: ['STARRED'], removeLabelIds: ['INBOX', 'UNREAD'] });
  } finally {
    restore();
  }
});

test('untrash posts to the per-message untrash path', async () => {
  const { calls, restore } = stubFetch(() => new Response(JSON.stringify({ id: 'm7', labelIds: ['INBOX'] }), { status: 200 }));
  try {
    await client('trash@example.com').untrashMessage('trash@example.com', 'm7');
    const untrash = calls.find((c) => c.url.includes('/untrash'));
    assert.ok(untrash, 'an untrash call was made');
    assert.ok(untrash.url.endsWith('/messages/m7/untrash'), `untrash url, got ${untrash.url}`);
    assert.equal(untrash.method, 'POST');
  } finally {
    restore();
  }
});

test('trash posts to the per-message trash path -- never the delete path', async () => {
  const { calls, restore } = stubFetch(() => new Response(JSON.stringify({ id: 'm7', labelIds: ['TRASH'] }), { status: 200 }));
  try {
    await client('trash@example.com').trashMessage('trash@example.com', 'm7');
    const trash = calls.find((c) => c.url.includes('/trash'));
    assert.ok(trash, 'a trash call was made');
    assert.ok(trash.url.endsWith('/messages/m7/trash'), `trash url, got ${trash.url}`);
    assert.equal(trash.method, 'POST');
    assert.ok(!calls.some((c) => c.method === 'DELETE'), 'no DELETE was issued');
  } finally {
    restore();
  }
});

test('a gmail refusal rejects with its status and message attached', async () => {
  const { restore } = stubFetch(() =>
    new Response(JSON.stringify({ error: { message: 'Invalid To header' } }), { status: 400 }));
  try {
    await assert.rejects(client('fail@example.com').sendMessage('fail@example.com', 'RAW'), (e: unknown) => {
      assert.ok(e instanceof GmailApiError, 'the error is a GmailApiError');
      assert.equal((e as GmailApiError).status, 400);
      assert.ok((e as Error).message.includes('400'), 'the status is in the message');
      return true;
    });
  } finally {
    restore();
  }
});

test('the consent url asks for gmail.modify -- and never the full-access scope', () => {
  const url = buildConsentUrl(cfg, 'state-1');
  const scope = new URL(url).searchParams.get('scope') ?? '';
  assert.equal(scope, 'https://www.googleapis.com/auth/gmail.modify');
  assert.ok(!url.includes('mail.google.com'), 'the full mail.google.com scope is not requested');
  assert.ok(!url.includes('gmail.readonly'), 'the old readonly scope is gone');
});
