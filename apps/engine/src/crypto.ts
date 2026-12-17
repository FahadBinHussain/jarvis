/**
 * Refresh-token encryption at rest: AES-256-GCM, one random 96-bit IV per
 * token, the GCM auth tag stored beside the ciphertext so a tampered row
 * decrypts to an exception, never to a plausible wrong token.
 *
 * Stored shape (single text column): v1.<iv b64>.<tag b64>.<ciphertext b64>
 * The version prefix is there so a future key/format rotation can tell its
 * rows apart instead of guessing.
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const VERSION = 'v1';
const IV_BYTES = 12;

export function encryptToken(plaintext: string, key: Buffer): string {
  if (key.length !== 32) throw new Error(`encryptToken: key must be 32 bytes, got ${key.length}`);
  if (!plaintext) throw new Error('encryptToken: refusing to encrypt an empty token');
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString('base64'), tag.toString('base64'), ct.toString('base64')].join('.');
}

export function decryptToken(stored: string, key: Buffer): string {
  if (key.length !== 32) throw new Error(`decryptToken: key must be 32 bytes, got ${key.length}`);
  const parts = stored.split('.');
  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new Error(
      `decryptToken: stored token is not in ${VERSION} format (${parts.length} segments). ` +
        'the row was written by something else, or it is corrupt.',
    );
  }
  const [, ivB64, tagB64, ctB64] = parts as [string, string, string, string];
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  const pt = Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64')), decipher.final()]);
  return pt.toString('utf8');
}
