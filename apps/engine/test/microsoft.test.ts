import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { planMsModify, shouldDropRemoved, toMsRow, FOLDER_LABELS } from '../src/ms-envelope.js';
import {
  GraphClient,
  buildMsPublicConsentUrl,
  buildMsRefreshRequest,
  createPkcePair,
  exchangeMsCodePublic,
  folderDeltaStartUrl,
  msMissing,
  msPublicMissing,
  MS_PUBLIC_CLIENT_ID,
} from '../src/microsoft.js';
import type { EngineConfig } from '../src/config.js';

const folderNameById = new Map([
  ['F1', 'inbox'],
  ['F2', 'junkemail'],
  ['F3', 'deleteditems'],
  ['F4', 'sentitems'],
]);

test('toMsRow: folder + flags become gmail label names', () => {
  const row = toMsRow(
    {
      id: 'm1',
      conversationId: 'c1',
      subject: 'hi',
      bodyPreview: 'prev',
      isRead: false,
      flag: { flagStatus: 'flagged' },
      importance: 'high',
      hasAttachments: true,
      receivedDateTime: '2026-11-09T00:00:00Z',
      parentFolderId: 'F1',
      from: { emailAddress: { name: 'A Sender', address: 'a@x.com' } },
      toRecipients: [{ emailAddress: { name: 'Me', address: 'me@outlook.com' } }],
    },
    folderNameById,
    false,
  );
  assert.equal(row.gmailId, 'm1');
  assert.equal(row.threadId, 'c1');
  assert.deepEqual(row.labelIds, ['INBOX', 'UNREAD', 'STARRED', 'IMPORTANT']);
  assert.equal(row.internalDate, Date.parse('2026-11-09T00:00:00Z'));
  assert.equal(row.fromAddr, 'a@x.com');
  assert.equal(row.toAddr, 'Me <me@outlook.com>');
  assert.equal(row.bodyHtml, null);
});

test('toMsRow: spam folder + html body', () => {
  const row = toMsRow(
    {
      id: 'm2',
      isRead: true,
      parentFolderId: 'F2',
      body: { contentType: 'html', content: '<p>x</p>' },
    },
    folderNameById,
    true,
  );
  assert.deepEqual(row.labelIds, ['SPAM']);
  assert.equal(row.bodyHtml, '<p>x</p>');
  assert.equal(FOLDER_LABELS['junkemail'], 'SPAM');
});

test('planMsModify: read/star/archive decompose', () => {
  assert.deepEqual(planMsModify([], ['UNREAD']), [{ kind: 'patch', patch: { isRead: true } }]);
  assert.deepEqual(planMsModify(['STARRED'], []), [{ kind: 'patch', patch: { flag: { flagStatus: 'flagged' } } }]);
  assert.deepEqual(planMsModify([], ['INBOX']), [{ kind: 'move', destinationId: 'archive' }]);
  assert.deepEqual(planMsModify(['INBOX'], []), [{ kind: 'move', destinationId: 'inbox' }]);
  assert.deepEqual(planMsModify(['UNREAD'], ['STARRED']), [
    { kind: 'patch', patch: { isRead: false, flag: { flagStatus: 'notFlagged' } } },
  ]);
});

test('planMsModify: unsupported labels fail loudly', () => {
  assert.throws(() => planMsModify(['CATEGORY_PROMOTIONS'], []), /no outlook equivalent/);
  assert.throws(() => planMsModify([], ['IMPORTANT']), /no outlook equivalent/);
});

test('shouldDropRemoved: only the folder that still owns the row may drop it', () => {
  assert.equal(shouldDropRemoved(['INBOX', 'UNREAD'], 'INBOX'), true);
  // moved to archive: the archive pass owns the row now, inbox's
  // @removed marker is the stale half of the move
  assert.equal(shouldDropRemoved(['ARCHIVE'], 'INBOX'), false);
  // moved to trash reads the same way from the inbox pass
  assert.equal(shouldDropRemoved(['TRASH'], 'INBOX'), false);
  // no folder label: no walked folder can speak for the row
  assert.equal(shouldDropRemoved(['UNREAD'], 'INBOX'), false);
});

test('folderDeltaStartUrl targets one folder, never /me/messages', () => {
  const url = folderDeltaStartUrl('F1');
  assert.ok(url.includes('/me/mailFolders/F1/messages/delta?'));
  assert.ok(!url.includes('/me/messages/delta'));
});

test('buildMsRefreshRequest: imported rows refresh as a public client', () => {
  const cfg = { msClientId: 'own-app', msClientSecret: 'sekret', msTenant: 'common' } as unknown as EngineConfig;
  const req = buildMsRefreshRequest(cfg, MS_PUBLIC_CLIENT_ID, 'RT');
  assert.equal(req.tenant, 'consumers');
  assert.equal(req.params.get('client_id'), MS_PUBLIC_CLIENT_ID);
  assert.equal(req.params.get('client_secret'), null);
  assert.equal(req.params.get('grant_type'), 'refresh_token');
  assert.equal(req.params.get('refresh_token'), 'RT');
});

test('buildMsRefreshRequest: own enrollments refresh as the confidential client', () => {
  const cfg = { msClientId: 'own-app', msClientSecret: 'sekret', msTenant: 'common' } as unknown as EngineConfig;
  const req = buildMsRefreshRequest(cfg, null, 'RT');
  assert.equal(req.tenant, 'common');
  assert.equal(req.params.get('client_id'), 'own-app');
  assert.equal(req.params.get('client_secret'), 'sekret');
  assert.equal(req.params.get('refresh_token'), 'RT');
});

test('msMissing names what is absent, null when complete', () => {
  const base = { msClientId: null, msClientSecret: null, msTenant: 'common', msRedirectUri: null } as unknown as EngineConfig;
  const missing = msMissing(base);
  assert.ok(missing && missing.includes('MS_CLIENT_ID') && missing.includes('MS_CLIENT_SECRET') && missing.includes('MS_REDIRECT_URI'));
  const full = { ...base, msClientId: 'x', msClientSecret: 'y', msRedirectUri: 'https://e/oauth/ms/callback' } as unknown as EngineConfig;
  assert.equal(msMissing(full), null);
});

test('createPkcePair: the challenge is the S256 of the verifier', () => {
  const { verifier, challenge } = createPkcePair();
  assert.equal(challenge, createHash('sha256').update(verifier, 'ascii').digest('base64url'));
  assert.ok(!/[+/=]/.test(verifier) && !/[+/=]/.test(challenge), 'both are base64url');
  assert.notEqual(createPkcePair().verifier, verifier, 'a fresh pair is random');
});

test('buildMsPublicConsentUrl: consumers tenant, PKCE, no secret', () => {
  const cfg = { msClientId: 'new-app', msClientSecret: null, msTenant: 'common', msRedirectUri: 'https://e/oauth/ms/callback' } as unknown as EngineConfig;
  const url = new URL(buildMsPublicConsentUrl(cfg, 'st', 'ch'));
  assert.equal(url.hostname, 'login.microsoftonline.com');
  assert.equal(url.pathname, '/consumers/oauth2/v2.0/authorize');
  assert.equal(url.searchParams.get('client_id'), 'new-app');
  assert.equal(url.searchParams.get('redirect_uri'), 'https://e/oauth/ms/callback');
  assert.equal(url.searchParams.get('code_challenge'), 'ch');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('client_secret'), null);
});

test('msPublicMissing: id + redirect only, secret never required', () => {
  const base = { msClientId: null, msClientSecret: null, msTenant: 'common', msRedirectUri: null } as unknown as EngineConfig;
  const missing = msPublicMissing(base);
  assert.ok(missing && missing.includes('MS_CLIENT_ID') && missing.includes('MS_REDIRECT_URI'));
  assert.ok(!missing?.includes('MS_CLIENT_SECRET'), 'a public client has no secret to miss');
  const full = { ...base, msClientId: 'x', msRedirectUri: 'https://e/oauth/ms/callback' } as unknown as EngineConfig;
  assert.equal(msPublicMissing(full), null);
});

test('msPublicMissing: a secret still set means the old confidential client is still in the env', () => {
  const cfg = {
    msClientId: 'c4912836-old',
    msClientSecret: 'sekret',
    msTenant: 'common',
    msRedirectUri: 'https://e/oauth/ms/callback',
  } as unknown as EngineConfig;
  const missing = msPublicMissing(cfg);
  assert.ok(missing && missing.includes('OLD confidential client'), 'the flow must not fire on the dead app id');
  assert.ok(missing.includes('remove MS_CLIENT_SECRET'));
});

test('exchangeMsCodePublic posts the verifier and no secret, to the consumers endpoint', async () => {
  const seen: { url: string; body: string }[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: { body?: unknown }) => {
    seen.push({ url: String(input), body: String(init?.body ?? '') });
    return new Response(JSON.stringify({ access_token: 'at', refresh_token: 'rt', expires_in: 3600 }), { status: 200 });
  }) as typeof fetch;
  try {
    const cfg = { msClientId: 'new-app', msClientSecret: null, msTenant: 'common', msRedirectUri: 'https://e/oauth/ms/callback' } as unknown as EngineConfig;
    const out = await exchangeMsCodePublic(cfg, 'code', 'verifier');
    assert.deepEqual(out, { refreshToken: 'rt', accessToken: 'at' });
    assert.equal(seen.length, 1);
    assert.ok(seen[0]?.url.includes('login.microsoftonline.com/consumers/oauth2/v2.0/token'));
    const params = new URLSearchParams(seen[0]?.body ?? '');
    assert.equal(params.get('code_verifier'), 'verifier');
    assert.equal(params.get('grant_type'), 'authorization_code');
    assert.equal(params.get('client_id'), 'new-app');
    assert.equal(params.get('client_secret'), null);
  } finally {
    globalThis.fetch = original;
  }
});

/* --- moveMessage: the move answers the new id --------------------------
 *  graph re-ids a message on move (measured 2026-11-16: the moved
 *  message answered a new id, the old one 404s afterwards). the
 *  caller needs the new id for anything it does next, so moveMessage
 *  returns it instead of dropping the response. */

const MS_CFG = {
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
} as unknown as EngineConfig;

function stubMsFetch(graphAnswer: (url: string) => Response) {
  const calls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    calls.push(url);
    if (url.includes('login.microsoftonline.com')) {
      return new Response(JSON.stringify({ access_token: 'fake-ms-token', expires_in: 3600 }), { status: 200 });
    }
    return graphAnswer(url);
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = original; } };
}

function msClient(): GraphClient {
  return new GraphClient(
    MS_CFG,
    async () => ({ refreshToken: 'fake-rt', msClientId: 'test-ms-client' }),
    async () => {},
  );
}

test('moveMessage answers the id graph issued for the moved message', async () => {
  const { calls, restore } = stubMsFetch(() => new Response(JSON.stringify({ id: 'm1-moved' }), { status: 201 }));
  try {
    const moved = await msClient().moveMessage('o@example', 'm1', 'deleteditems');
    assert.equal(moved, 'm1-moved');
    assert.ok(calls.some((u) => u.endsWith('/me/messages/m1/move')), `a move call was made, got ${calls}`);
  } finally {
    restore();
  }
});

test('moveMessage keeps the old id when graph answers no body', async () => {
  const { restore } = stubMsFetch(() => new Response(null, { status: 202 }));
  try {
    const moved = await msClient().moveMessage('o@example', 'm1', 'deleteditems');
    assert.equal(moved, 'm1');
  } finally {
    restore();
  }
});
