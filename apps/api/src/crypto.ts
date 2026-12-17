/**
 * Token encryption at rest for the api: AES-256-GCM, one random 96-bit IV
 * per token, the GCM auth tag stored beside the ciphertext so a tampered
 * row decrypts to an exception, never to a plausible wrong token.
 *
 * Stored shape (single text column): v1.<iv b64>.<tag b64>.<ciphertext b64>
 *
 * This is a copy of the format in apps/engine/src/crypto.ts -- that file
 * is the canonical home of the shape, and the api never imports from the
 * engine package (separate deployable, separate build), so the six lines
 * live here too. A test pins the two implementations against each other
 * in both directions (test/minimax-cloud.test.ts), so a drift fails
 * loudly instead of silently writing rows the other side cannot read.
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

/** TOKEN_ENCRYPTION_KEY, base64 of exactly 32 bytes -- the same key the
 *  engine uses for its mail refresh tokens, and the same parse the engine's
 *  config does. The var is set on the Render service for the engine; the
 *  launcher passes the whole service env to the api child, so the api
 *  reads it from process.env, never from a file of its own. */
export function tokenEncryptionKey(): Buffer {
  const raw = process.env['TOKEN_ENCRYPTION_KEY'];
  if (!raw || raw.trim() === '') {
    throw new Error(
      'TOKEN_ENCRYPTION_KEY is not set -- the MiniMax cloud tokens cannot be decrypted. ' +
        'it is the same base64 32-byte key the engine uses; set it on the Render service and restart.',
    );
  }
  const key = Buffer.from(raw.trim(), 'base64');
  if (key.length !== 32) {
    throw new Error(
      `TOKEN_ENCRYPTION_KEY must be the base64 of exactly 32 bytes (got ${key.length}). ` +
        'generate one with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'base64\'))"',
    );
  }
  return key;
}
