import assert from 'node:assert/strict';
import test from 'node:test';
import {
  API_KEY_ALL_SCOPES,
  API_KEY_RATE_LIMIT_PER_MIN,
  checkRateLimit,
  expandScopes,
  generateApiKey,
  hashApiKey,
  hasScope,
  isApiKeyFormat,
  validateScopes,
} from '../src/apikeys.js';

/**
 * api key generation, hashing and scopes -- pure functions, no
 * database. the DB-backed verify/create paths are exercised live
 * (migration apply + first-key script), never against a test
 * database: no test may write to the production mirror.
 */

test('generateApiKey: live format, 43 chars of entropy, unique every time', () => {
  const a = generateApiKey('live');
  const b = generateApiKey('live');
  assert.match(a.raw, /^monitor_live_[A-Za-z0-9_-]{43}$/);
  assert.match(a.keyId, /^mk_[A-Za-z0-9_-]{12}$/);
  assert.equal(a.keyHash, hashApiKey(a.raw));
  assert.equal(a.keyHash.length, 64);
  assert.notEqual(a.raw, b.raw);
  assert.notEqual(a.keyId, b.keyId);
  assert.notEqual(a.keyHash, b.keyHash);
  assert.equal(generateApiKey('test').raw.startsWith('monitor_test_'), true);
});

test('hashApiKey: deterministic, sha256 hex, differs per key', () => {
  assert.equal(hashApiKey('mchk_live_abc'), hashApiKey('mchk_live_abc'));
  assert.match(hashApiKey('mchk_live_abc'), /^[0-9a-f]{64}$/);
  assert.notEqual(hashApiKey('mchk_live_abc'), hashApiKey('mchk_live_abd'));
});

test('isApiKeyFormat: accepts both prefixes at 43 chars, rejects the rest', () => {
  const good = generateApiKey('live').raw;
  assert.equal(isApiKeyFormat(good), true);
  assert.equal(isApiKeyFormat(generateApiKey('test').raw), true);
  // the legacy mchk_ prefix stays valid -- the live key is one.
  assert.equal(isApiKeyFormat('mchk_live_' + 'x'.repeat(43)), true);
  assert.equal(isApiKeyFormat('mchk_test_' + 'x'.repeat(43)), true);
  assert.equal(isApiKeyFormat('monitor_live_' + 'x'.repeat(43)), true);
  assert.equal(isApiKeyFormat('mchk_live_short'), false);
  assert.equal(isApiKeyFormat('mchk_live_' + 'x'.repeat(42)), false);
  assert.equal(isApiKeyFormat('mchk_live_' + 'x'.repeat(44)), false);
  assert.equal(isApiKeyFormat('sk_live_' + 'x'.repeat(43)), false);
  assert.equal(isApiKeyFormat(''), false);
});

test('validateScopes: rejects empty, non-array and unknown scopes', () => {
  assert.deepEqual(validateScopes(['mail:read', 'accounts:read']), {
    ok: true,
    scopes: ['mail:read', 'accounts:read'],
  });
  assert.equal(validateScopes([]).ok, false);
  assert.equal(validateScopes('mail:read').ok, false);
  assert.equal(validateScopes(['mail:read', 'mail:delete']).ok, false);
  assert.equal(validateScopes(['admin']).ok, true);
});

test('expandScopes: admin expands to all five, unknowns are dropped', () => {
  assert.deepEqual(expandScopes(['admin']).sort(), [...API_KEY_ALL_SCOPES].sort());
  assert.deepEqual(expandScopes(['mail:read', 'nope']), ['mail:read']);
  assert.deepEqual(expandScopes(['mail:read', 'mail:read']), ['mail:read']);
  assert.deepEqual(expandScopes([]), []);
});

test('hasScope: granted scope passes, admin passes everything, others fail', () => {
  assert.equal(hasScope(['mail:read'], 'mail:read'), true);
  assert.equal(hasScope(['mail:read'], 'mail:write'), false);
  assert.equal(hasScope(['admin'], 'mail:send'), true);
  assert.equal(hasScope(['admin'], 'accounts:read'), true);
  assert.equal(hasScope([], 'mail:read'), false);
});

test('checkRateLimit: 60 per minute pass, the 61st is a 429 with retry-after', () => {
  const keyId = 'mk_ratelimit_test';
  const now = Date.now();
  for (let i = 0; i < API_KEY_RATE_LIMIT_PER_MIN; i++) {
    assert.deepEqual(checkRateLimit(keyId, now + i), { ok: true });
  }
  const limited = checkRateLimit(keyId, now + API_KEY_RATE_LIMIT_PER_MIN);
  assert.equal(limited.ok, false);
  if (!limited.ok) {
    assert.equal(typeof limited.retryAfterSec, 'number');
    assert.ok(limited.retryAfterSec >= 1 && limited.retryAfterSec <= 60);
  }
  // a minute later the window slides and the key works again.
  assert.deepEqual(checkRateLimit(keyId, now + 61_000), { ok: true });
  // a different key is unaffected by the first key's limit.
  assert.deepEqual(checkRateLimit('mk_other_key', now), { ok: true });
});
