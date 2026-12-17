import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { decryptToken, encryptToken } from '../src/crypto.js';

const key = randomBytes(32);

test('token crypto round-trips', () => {
  const secret = '1//refresh-token-shaped-value-with-symbols_-.';
  const stored = encryptToken(secret, key);
  assert.notEqual(stored, secret);
  assert.ok(stored.startsWith('v1.'), 'stored shape carries the version prefix');
  assert.equal(decryptToken(stored, key), secret);
});

test('every encryption uses a fresh iv', () => {
  const a = encryptToken('same-input', key);
  const b = encryptToken('same-input', key);
  assert.notEqual(a, b);
  assert.equal(decryptToken(a, key), 'same-input');
  assert.equal(decryptToken(b, key), 'same-input');
});

test('a tampered row fails loudly instead of decrypting wrong', () => {
  const stored = encryptToken('payload', key);
  const parts = stored.split('.');
  const ct = Buffer.from(parts[3] as string, 'base64');
  const first = ct[0] as number;
  ct[0] = first ^ 0xff;
  parts[3] = ct.toString('base64');
  assert.throws(() => decryptToken(parts.join('.'), key));
});

test('the wrong key fails', () => {
  const stored = encryptToken('payload', key);
  assert.throws(() => decryptToken(stored, randomBytes(32)));
});

test('a non-v1 shape is refused with a naming error', () => {
  assert.throws(() => decryptToken('plain-token', key), /not in v1 format/);
});
