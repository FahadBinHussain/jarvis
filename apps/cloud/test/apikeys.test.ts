import { createHash } from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { authenticateV1, isApiKeyFormat } from '@/lib/apikeys';

/**
 * api key authentication for /api/v1/*: the shape check, the engine
 * verify round-trip (stubbed fetch -- no network), scope enforcement
 * and the error mapping. the engine's own 401 (bad shared secret)
 * must surface as a config error, never as an invalid key.
 */

process.env['ENGINE_BASE_URL'] = 'https://engine.example.com';
process.env['ENGINE_SHARED_SECRET'] = 'test-shared';

const RAW_KEY = `mchk_live_${'a'.repeat(43)}`;

function req(path: string, key?: string): NextRequest {
  const headers: Record<string, string> = {};
  if (key) headers['authorization'] = `Bearer ${key}`;
  return new NextRequest(`https://shell.example.com${path}`, { headers });
}

function stubVerify(status: number, body: unknown, headers?: Record<string, string>) {
  return vi.fn(async () => ({
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers(headers ?? {}),
    json: async () => body,
  }));
}

describe('isApiKeyFormat', () => {
  test('accepts live and test keys at 43 chars', () => {
    expect(isApiKeyFormat(RAW_KEY)).toBe(true);
    expect(isApiKeyFormat(`mchk_test_${'b'.repeat(43)}`)).toBe(true);
  });

  test('accepts the neutral monitor_ prefix alongside the legacy mchk_ one', () => {
    expect(isApiKeyFormat(`monitor_live_${'c'.repeat(43)}`)).toBe(true);
    expect(isApiKeyFormat(`monitor_test_${'d'.repeat(43)}`)).toBe(true);
    expect(isApiKeyFormat(RAW_KEY)).toBe(true);
  });

  test('rejects short, long, wrong-prefix and empty values', () => {
    expect(isApiKeyFormat('mchk_live_short')).toBe(false);
    expect(isApiKeyFormat(`mchk_live_${'a'.repeat(42)}`)).toBe(false);
    expect(isApiKeyFormat(`mchk_live_${'a'.repeat(44)}`)).toBe(false);
    expect(isApiKeyFormat(`sk_live_${'a'.repeat(43)}`)).toBe(false);
    expect(isApiKeyFormat('')).toBe(false);
  });
});

describe('authenticateV1', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test('no header or malformed key is a 401 naming the bearer scheme', async () => {
    const noHeader = await authenticateV1(req('/api/v1/accounts'), 'accounts:read');
    expect(noHeader.ok).toBe(false);
    if (!noHeader.ok) {
      expect(noHeader.response.status).toBe(401);
      expect(await noHeader.response.json()).toMatchObject({ ok: false });
    }
    const malformed = await authenticateV1(req('/api/v1/accounts', 'mchk_live_short'), 'accounts:read');
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) expect(malformed.response.status).toBe(401);
  });

  test('verified key with the scope passes, and the raw key never leaves the shell', async () => {
    let sentBody = '';
    const fetchMock = vi.fn(async (_url: string, init: { body?: string }) => {
      sentBody = init.body ?? '';
      return {
        status: 200,
        ok: true,
        headers: new Headers(),
        json: async () => ({ ok: true, keyId: 'mk_test123', scopes: ['mail:read', 'accounts:read'] }),
      };
    });
    vi.stubGlobal('fetch', fetchMock);
    const out = await authenticateV1(req('/api/v1/accounts', RAW_KEY), 'accounts:read');
    expect(out).toEqual({ ok: true, keyId: 'mk_test123', scopes: ['mail:read', 'accounts:read'] });
    const parsed = JSON.parse(sentBody) as { keyHash: string };
    expect(parsed.keyHash).toBe(createHash('sha256').update(RAW_KEY).digest('hex'));
    expect(sentBody).not.toContain(RAW_KEY);
  });

  test('verified key without the scope is a 403 naming the missing scope', async () => {
    vi.stubGlobal('fetch', stubVerify(200, { ok: true, keyId: 'mk_test123', scopes: ['mail:read'] }));
    const out = await authenticateV1(req('/api/v1/mail/modify', RAW_KEY), 'mail:write');
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.response.status).toBe(403);
      const body = (await out.response.json()) as { error: string };
      expect(body.error).toContain('mail:write');
    }
  });

  test('engine refusing the key is a 401; engine refusing the shared secret is a 502', async () => {
    vi.stubGlobal('fetch', stubVerify(401, { ok: false, error: 'invalid api key' }));
    const badKey = await authenticateV1(req('/api/v1/accounts', RAW_KEY), 'accounts:read');
    expect(badKey.ok).toBe(false);
    if (!badKey.ok) expect(badKey.response.status).toBe(401);

    vi.stubGlobal('fetch', stubVerify(401, { error: 'unauthorized', fix: 'send Authorization: Bearer <ENGINE_SHARED_SECRET>' }));
    const badSecret = await authenticateV1(req('/api/v1/accounts', RAW_KEY), 'accounts:read');
    expect(badSecret.ok).toBe(false);
    if (!badSecret.ok) expect(badSecret.response.status).toBe(502);
  });

  test('rate-limited key is a 429 carrying retry-after', async () => {
    vi.stubGlobal(
      'fetch',
      stubVerify(429, { ok: false, error: 'rate limited: 60 requests per minute per key' }, { 'retry-after': '42' }),
    );
    const out = await authenticateV1(req('/api/v1/accounts', RAW_KEY), 'accounts:read');
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.response.status).toBe(429);
      expect(out.response.headers.get('retry-after')).toBe('42');
    }
  });
});
