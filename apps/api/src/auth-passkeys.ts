import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dbPool } from './db.js';

export interface PasskeySummary {
  credentialId: string;
  label: string;
  alg: number;
  createdAt: string;
}

interface StoredPasskey extends PasskeySummary {
  email: string;
  publicKeySpki: string;
}

interface PendingChallenge {
  kind: 'register' | '2fa';
  challenge: string;
  email: string;
  method?: 'password' | 'google';
  name?: string | null;
  picture?: string | null;
  createdAt: number;
}

const CHALLENGE_TTL_MS = 5 * 60_000;
const pendingChallenges = new Map<string, PendingChallenge>();
let tableEnsured = false;

function pruneChallenges(): void {
  const now = Date.now();
  for (const [k, v] of pendingChallenges) {
    if (now - v.createdAt > CHALLENGE_TTL_MS) pendingChallenges.delete(k);
  }
}

export function b64urlToBuf(input: string): Buffer {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((input.length + 3) % 4);
  return Buffer.from(padded, 'base64');
}

export function bufToB64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function ensurePasskeysTable(): Promise<boolean> {
  if (!process.env['DATABASE_URL']) return false;
  if (tableEnsured) return true;
  try {
    await dbPool().query(`
      CREATE TABLE IF NOT EXISTS monitor_passkeys (
        credential_id TEXT PRIMARY KEY,
        email TEXT NOT NULL,
        label TEXT NOT NULL DEFAULT 'Passkey',
        public_key_spki TEXT NOT NULL,
        alg INTEGER NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    tableEnsured = true;
    return true;
  } catch (err) {
    console.error('[auth-passkeys] table ensure failed:', (err as Error).message);
    return false;
  }
}

export async function listUserPasskeys(email: string): Promise<PasskeySummary[]> {
  if (!(await ensurePasskeysTable())) return [];
  const { rows } = await dbPool().query(
    `SELECT credential_id, label, alg, created_at
       FROM monitor_passkeys
      WHERE email = $1
      ORDER BY created_at DESC`,
    [email.toLowerCase()],
  );
  return (rows as Array<Record<string, unknown>>).map((r) => ({
    credentialId: String(r['credential_id']),
    label: String(r['label'] || 'Passkey'),
    alg: Number(r['alg']),
    createdAt: new Date(String(r['created_at'])).toISOString(),
  }));
}

export async function hasPasskeysForEmail(email: string): Promise<boolean> {
  if (!(await ensurePasskeysTable())) return false;
  try {
    const { rows } = await dbPool().query(
      `SELECT 1 FROM monitor_passkeys WHERE email = $1 LIMIT 1`,
      [email.toLowerCase()],
    );
    return rows.length > 0;
  } catch {
    return false;
  }
}

async function getStoredPasskey(email: string, credentialId: string): Promise<StoredPasskey | null> {
  if (!(await ensurePasskeysTable())) return null;
  const { rows } = await dbPool().query(
    `SELECT credential_id, email, label, public_key_spki, alg, created_at
       FROM monitor_passkeys
      WHERE email = $1 AND credential_id = $2
      LIMIT 1`,
    [email.toLowerCase(), credentialId],
  );
  if (rows.length === 0) return null;
  const r = rows[0] as Record<string, unknown>;
  return {
    credentialId: String(r['credential_id']),
    email: String(r['email']),
    label: String(r['label'] || 'Passkey'),
    publicKeySpki: String(r['public_key_spki']),
    alg: Number(r['alg']),
    createdAt: new Date(String(r['created_at'])).toISOString(),
  };
}

export function rpIdFromReq(req: IncomingMessage): string {
  const host = (req.headers['x-forwarded-host'] || req.headers.host || 'localhost').toString().split(',')[0]!.trim();
  return host.split(':')[0] || 'localhost';
}

function originMatches(origin: string, req: IncomingMessage): boolean {
  try {
    const u = new URL(origin);
    const expectedHost = rpIdFromReq(req);
    return u.hostname === expectedHost || (expectedHost === '127.0.0.1' && u.hostname === '127.0.0.1');
  } catch {
    return false;
  }
}

export function createRegistrationOptions(email: string, req: IncomingMessage): {
  challenge: string;
  rp: { name: string; id: string };
  user: { id: string; name: string; displayName: string };
  pubKeyCredParams: Array<{ type: 'public-key'; alg: number }>;
  authenticatorSelection: { userVerification: 'required'; residentKey: 'preferred' };
  timeout: number;
} {
  pruneChallenges();
  const challenge = bufToB64url(randomBytes(32));
  const token = bufToB64url(randomBytes(16));
  pendingChallenges.set(`reg:${email.toLowerCase()}:${challenge}`, {
    kind: 'register',
    challenge,
    email: email.toLowerCase(),
    createdAt: Date.now(),
  });
  void token;
  return {
    challenge,
    rp: { name: 'Monitor Jarvis', id: rpIdFromReq(req) },
    user: {
      id: bufToB64url(createHash('sha256').update(email.toLowerCase()).digest()),
      name: email.toLowerCase(),
      displayName: email.toLowerCase(),
    },
    pubKeyCredParams: [
      { type: 'public-key', alg: -7 },
      { type: 'public-key', alg: -257 },
    ],
    authenticatorSelection: {
      userVerification: 'required',
      residentKey: 'preferred',
    },
    timeout: 60_000,
  };
}

export async function verifyAndSaveRegistration(params: {
  email: string;
  label?: string;
  credentialId: string;
  clientDataJSON: string;
  authenticatorData: string;
  publicKeySpki: string;
  alg: number;
  req: IncomingMessage;
}): Promise<PasskeySummary> {
  if (!(await ensurePasskeysTable())) {
    throw new Error('DATABASE_URL is not configured — passkey 2FA requires Postgres.');
  }
  const clientData = JSON.parse(b64urlToBuf(params.clientDataJSON).toString('utf8')) as {
    type?: string;
    challenge?: string;
    origin?: string;
  };
  if (clientData.type !== 'webauthn.create' || !clientData.challenge || !clientData.origin) {
    throw new Error('Invalid WebAuthn registration clientDataJSON.');
  }
  if (!originMatches(clientData.origin, params.req)) {
    throw new Error(`Origin mismatch: ${clientData.origin}`);
  }
  const key = `reg:${params.email.toLowerCase()}:${clientData.challenge}`;
  const rec = pendingChallenges.get(key);
  if (!rec || rec.kind !== 'register' || Date.now() - rec.createdAt > CHALLENGE_TTL_MS) {
    throw new Error('Registration challenge expired or unknown.');
  }
  pendingChallenges.delete(key);

  const authBuf = b64urlToBuf(params.authenticatorData);
  if (authBuf.length < 37) throw new Error('authenticatorData too short.');
  const rpHash = authBuf.subarray(0, 32);
  const expectedRpHash = createHash('sha256').update(rpIdFromReq(params.req)).digest();
  if (!rpHash.equals(expectedRpHash)) throw new Error('RP ID hash mismatch.');
  const flags = authBuf[32]!;
  if ((flags & 0x01) === 0 || (flags & 0x04) === 0) {
    throw new Error('Passkey did not assert User Presence + User Verification.');
  }

  // Validate publicKeySpki parses cleanly as a DER SPKI key
  createPublicKey({ key: b64urlToBuf(params.publicKeySpki), format: 'der', type: 'spki' });

  const label = (params.label || 'Device Passkey').trim().slice(0, 64) || 'Device Passkey';
  const alg = Number(params.alg || -7);
  await dbPool().query(
    `INSERT INTO monitor_passkeys (credential_id, email, label, public_key_spki, alg)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (credential_id) DO UPDATE
       SET label = EXCLUDED.label, public_key_spki = EXCLUDED.public_key_spki, alg = EXCLUDED.alg`,
    [params.credentialId, params.email.toLowerCase(), label, params.publicKeySpki, alg],
  );
  return {
    credentialId: params.credentialId,
    label,
    alg,
    createdAt: new Date().toISOString(),
  };
}

export async function deleteUserPasskey(email: string, credentialId: string): Promise<boolean> {
  if (!(await ensurePasskeysTable())) return false;
  const r = await dbPool().query(
    `DELETE FROM monitor_passkeys WHERE email = $1 AND credential_id = $2`,
    [email.toLowerCase(), credentialId],
  );
  return (r.rowCount ?? 0) > 0;
}

export async function create2faPendingChallenge(params: {
  email: string;
  method: 'password' | 'google';
  name?: string | null;
  picture?: string | null;
  req: IncomingMessage;
}): Promise<{
  challengeToken: string;
  challenge: string;
  rpId: string;
  allowCredentials: Array<{ id: string; type: 'public-key' }>;
}> {
  pruneChallenges();
  const keys = await listUserPasskeys(params.email);
  const challenge = bufToB64url(randomBytes(32));
  const challengeToken = bufToB64url(randomBytes(24));
  pendingChallenges.set(`2fa:${challengeToken}`, {
    kind: '2fa',
    challenge,
    email: params.email.toLowerCase(),
    method: params.method,
    name: params.name ?? null,
    picture: params.picture ?? null,
    createdAt: Date.now(),
  });
  return {
    challengeToken,
    challenge,
    rpId: rpIdFromReq(params.req),
    allowCredentials: keys.map((k) => ({ id: k.credentialId, type: 'public-key' as const })),
  };
}

export function get2faOptionsForToken(challengeToken: string, req: IncomingMessage): {
  email: string;
  challenge: string;
  rpId: string;
} | null {
  pruneChallenges();
  const rec = pendingChallenges.get(`2fa:${challengeToken}`);
  if (!rec || rec.kind !== '2fa' || Date.now() - rec.createdAt > CHALLENGE_TTL_MS) return null;
  return { email: rec.email, challenge: rec.challenge, rpId: rpIdFromReq(req) };
}

export async function verify2faAssertion(params: {
  challengeToken: string;
  credentialId: string;
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
  req: IncomingMessage;
}): Promise<{ email: string; method: 'password' | 'google'; name: string | null; picture: string | null }> {
  pruneChallenges();
  const key = `2fa:${params.challengeToken}`;
  const rec = pendingChallenges.get(key);
  if (!rec || rec.kind !== '2fa' || Date.now() - rec.createdAt > CHALLENGE_TTL_MS) {
    throw new Error('2-step verification session expired -- sign in again.');
  }
  const stored = await getStoredPasskey(rec.email, params.credentialId);
  if (!stored) {
    throw new Error('Passkey is not registered for this account.');
  }

  const clientDataBuf = b64urlToBuf(params.clientDataJSON);
  const clientData = JSON.parse(clientDataBuf.toString('utf8')) as {
    type?: string;
    challenge?: string;
    origin?: string;
  };
  if (clientData.type !== 'webauthn.get' || clientData.challenge !== rec.challenge) {
    throw new Error('WebAuthn challenge mismatch.');
  }
  if (!clientData.origin || !originMatches(clientData.origin, params.req)) {
    throw new Error('WebAuthn origin mismatch.');
  }

  const authBuf = b64urlToBuf(params.authenticatorData);
  if (authBuf.length < 37) throw new Error('authenticatorData too short.');
  const rpHash = authBuf.subarray(0, 32);
  const expectedRpHash = createHash('sha256').update(rpIdFromReq(params.req)).digest();
  if (!rpHash.equals(expectedRpHash)) throw new Error('RP ID hash mismatch.');
  const flags = authBuf[32]!;
  if ((flags & 0x01) === 0 || (flags & 0x04) === 0) {
    throw new Error('Passkey user verification required.');
  }

  const clientHash = createHash('sha256').update(clientDataBuf).digest();
  const signedData = Buffer.concat([authBuf, clientHash]);
  const pubKey = createPublicKey({ key: b64urlToBuf(stored.publicKeySpki), format: 'der', type: 'spki' });
  const sigBuf = b64urlToBuf(params.signature);

  const valid = verify('sha256', signedData, pubKey, sigBuf);
  if (!valid) {
    throw new Error('Passkey signature verification failed.');
  }

  pendingChallenges.delete(key);
  return {
    email: rec.email,
    method: rec.method ?? 'password',
    name: rec.name ?? null,
    picture: rec.picture ?? null,
  };
}

export function sendNotJson(res: ServerResponse, status: number, err: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
}
