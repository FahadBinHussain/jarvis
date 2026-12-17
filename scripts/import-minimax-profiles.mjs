#!/usr/bin/env node
// Import banked MiniMax profiles from the laptop pool into the monitor's
// Supabase (minimax_accounts). Plain node, no tsx needed: the AES-256-GCM
// v1 encryption is reimplemented here in ~15 lines, byte-compatible with
// apps/api/src/crypto.ts (same format as accounts.refresh_token_enc).
//
// Usage:
//   node monitor/scripts/import-minimax-profiles.mjs <pool-dir> <live-auth-dir>
//
//   pool-dir      %APPDATA%\mainframe\accounts\minimax  (copied to the VM)
//   live-auth-dir C:\Users\Admin\.minimax\auth\prod\en\mcode-public (copied)
//
// What it does, in order -- and it prints counts only, never a token:
//   1. proves TOKEN_ENCRYPTION_KEY by test-decrypting one live
//      accounts.refresh_token_enc row (a wrong key aborts everything);
//   2. applies migration 0009 (tolerates "already exists");
//   3. reads every <email>/credential.json + profile.json, checks the
//      record shape MiniMax Code itself asserts on, and identifies the
//      live account TWO ways -- pool current.json AND the live auth
//      record's loginEpoch. If the two disagree, it aborts with
//      nothing written: the live chain cannot be told apart from a
//      banked one, and guessing would retire it;
//   4. inserts all rows with ON CONFLICT (email) DO NOTHING, so a
//      re-run never overwrites a newer cloud head with a stale laptop
//      copy. The live account goes in owner='laptop' with
//      credential_enc NULL on purpose: the app holds that chain head
//      and a stale copy here would retire it for both sides. Every
//      other account is owner='cloud' with the full credential
//      encrypted.
//   5. reads the table back and prints the owner counts.
//
// DB access goes through the Supabase Management API SQL endpoint
// (the supa-sql.mjs pattern): the VM's egress proxy refuses raw
// Postgres connections, so node-postgres cannot reach the pooler
// from here. The PAT lives at the supabase-tokens path below, never
// in this file.
//
// First run: 2026-12-07, 34 rows (33 cloud + 1 laptop-only).
// Re-runs are safe but import nothing new unless a new profile dir
// appears on the laptop.
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const REF = 'yeftypykeatgbzocoihh';
const PAT = readFileSync(
  '/home/hatch/.config/mainframe/supabase-tokens/f1a2c59c-e288-49b2-a322-b02458b2d7aa.txt',
  'utf8',
).trim();
const SECRETS_ENV = '/home/hatch/workspace/monitor-cloud/deploy-secrets.env';
const MIGRATION =
  '/home/hatch/workspace/automata-private-cloud/monitor/apps/engine/drizzle/0009_minimax_accounts.sql';

const [poolDir, liveDir] = process.argv.slice(2);
if (!poolDir || !liveDir) {
  console.error('usage: node import-minimax-profiles.mjs <pool-dir> <live-auth-dir>');
  process.exit(2);
}

async function supaQuery(sql) {
  const res = await fetch(`https://api.supabase.com/v1/projects/${REF}/database/query`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${PAT}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: sql }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`supabase SQL HTTP ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

// AES-256-GCM v1.<iv b64>.<tag b64>.<ct b64> -- same as crypto.ts.
function encryptToken(plaintext, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), ct.toString('base64')].join('.');
}
function decryptToken(stored, key) {
  const parts = stored.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') throw new Error('stored token is not in v1 format');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(parts[1], 'base64'));
  decipher.setAuthTag(Buffer.from(parts[2], 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(parts[3], 'base64')), decipher.final()]).toString('utf8');
}

const envText = readFileSync(SECRETS_ENV, 'utf8');
const keyMatch = envText.match(/^TOKEN_ENCRYPTION_KEY=(.*)$/m);
if (!keyMatch) throw new Error('TOKEN_ENCRYPTION_KEY missing from deploy-secrets.env');
const key = Buffer.from(keyMatch[1].trim(), 'base64');
if (key.length !== 32) throw new Error(`TOKEN_ENCRYPTION_KEY decodes to ${key.length} bytes, not 32`);
console.log('key: 32 bytes, ok');

const acct = await supaQuery(
  'SELECT refresh_token_enc FROM accounts WHERE refresh_token_enc IS NOT NULL LIMIT 1',
);
if (!acct || acct.length === 0) throw new Error('no encrypted account row to test-decrypt -- cannot prove the key');
const pt = decryptToken(acct[0].refresh_token_enc, key);
if (pt.length < 10) throw new Error('decrypt produced a suspiciously short plaintext');
console.log('key check: decrypt of a live accounts.refresh_token_enc row OK (plaintext length', pt.length + ')');

const migration = readFileSync(MIGRATION, 'utf8');
try {
  await supaQuery(migration);
  console.log('migration 0009: applied');
} catch (err) {
  if (/already exists/i.test(err.message)) {
    console.log('migration 0009: table already exists, nothing to apply');
  } else throw err;
}

const current = JSON.parse(readFileSync(`${poolDir}/current.json`, 'utf8'));
const liveAuth = JSON.parse(readFileSync(`${liveDir}/auth.json`, 'utf8'));
const liveRecords = Object.values(liveAuth.records ?? {});
if (liveRecords.length !== 1) throw new Error(`live auth.json holds ${liveRecords.length} records, expected exactly 1`);
const liveEpoch = liveRecords[0].loginEpoch;
console.log('live record: generation', liveRecords[0].generation, 'loginEpoch', liveEpoch);

const dirs = readdirSync(poolDir, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();
console.log('profile dirs:', dirs.length);

const rows = [];
const epochMatches = [];
const skipped = [];
for (const dir of dirs) {
  const email = dir.toLowerCase();
  const credPath = `${poolDir}/${dir}/credential.json`;
  const profPath = `${poolDir}/${dir}/profile.json`;
  if (!existsSync(credPath)) {
    skipped.push(`${email} (no credential.json)`);
    continue;
  }
  const cred = JSON.parse(readFileSync(credPath, 'utf8'));
  const prof = existsSync(profPath) ? JSON.parse(readFileSync(profPath, 'utf8')) : {};
  const bad = [];
  if (cred.schemaVersion !== 1) bad.push('schemaVersion');
  if (typeof cred.accessToken !== 'string' || !cred.accessToken) bad.push('accessToken');
  if (typeof cred.refreshToken !== 'string' || !cred.refreshToken) bad.push('refreshToken');
  if (cred.tokenType !== 'Bearer') bad.push('tokenType');
  if (cred.clientId !== 'mcode-public') bad.push('clientId');
  if (!Array.isArray(cred.scopes) || cred.scopes[0] !== 'agent.default') bad.push('scopes');
  if (cred.audience !== 'agent-backend') bad.push('audience');
  if (typeof cred.expiresAtMs !== 'number') bad.push('expiresAtMs');
  if (typeof cred.generation !== 'number') bad.push('generation');
  if (typeof cred.loginEpoch !== 'string' || !cred.loginEpoch) bad.push('loginEpoch');
  if (bad.length > 0) {
    skipped.push(`${email} (bad credential: ${bad.join(',')})`);
    continue;
  }
  if (prof.email && prof.email.toLowerCase() !== email) {
    skipped.push(`${email} (profile.json names a different email)`);
    continue;
  }
  if (cred.loginEpoch === liveEpoch) epochMatches.push(email);
  const isLive = email === String(current.profile).toLowerCase();
  rows.push({
    email,
    owner: isLive ? 'laptop' : 'cloud',
    credentialEnc: isLive ? null : encryptToken(JSON.stringify(cred), key),
    expiresAtMs: cred.expiresAtMs,
    generation: cred.generation,
    loginEpoch: cred.loginEpoch,
    emailSource: 'stated',
    displayName: null,
    realUserId: typeof prof.realUserID === 'string' ? prof.realUserID : null,
  });
}
if (epochMatches.length !== 1) {
  throw new Error(
    `live loginEpoch matches ${epochMatches.length} profiles (${epochMatches.join(',') || 'none'}), expected exactly 1 -- import aborted, nothing written`,
  );
}
if (epochMatches[0] !== String(current.profile).toLowerCase()) {
  throw new Error(
    `current.json names ${current.profile} but the live loginEpoch belongs to ${epochMatches[0]} -- import aborted, nothing written`,
  );
}
console.log('live account (laptop-only, NULL credential):', epochMatches[0]);
console.log(
  'rows to insert:',
  rows.length,
  '| cloud:',
  rows.filter((r) => r.owner === 'cloud').length,
  '| laptop:',
  rows.filter((r) => r.owner === 'laptop').length,
);
if (skipped.length > 0) console.log('skipped profiles:', skipped.join('; '));

const lit = (v) =>
  v === null ? 'NULL' : typeof v === 'number' ? String(v) : `'${String(v).replace(/'/g, "''")}'`;
const values = rows
  .map(
    (r) =>
      `(${lit(r.email)}, ${lit(r.owner)}, ${lit(r.credentialEnc)}, ${lit(r.expiresAtMs)}, ${lit(r.generation)}, ${lit(r.loginEpoch)}, ${lit(r.emailSource)}, ${lit(r.displayName)}, ${lit(r.realUserId)}, 'prod', 'en', false, NULL, NULL, now())`,
  )
  .join(',\n  ');
const inserted = await supaQuery(
  `INSERT INTO minimax_accounts (email, owner, credential_enc, expires_at_ms, generation, login_epoch, email_source, display_name, real_user_id, build_env, region, grant_dead, grant_dead_reason, switched_at, saved_at)\n  VALUES\n  ${values}\n  ON CONFLICT (email) DO NOTHING\n  RETURNING email`,
);
console.log('inserted this run:', Array.isArray(inserted) ? inserted.length : inserted);

const counts = await supaQuery(
  'SELECT owner, count(*)::int AS n, count(credential_enc)::int AS with_cred FROM minimax_accounts GROUP BY owner ORDER BY owner',
);
console.log('table now:', JSON.stringify(counts));
const liveRow = await supaQuery(
  `SELECT email, owner, credential_enc IS NULL AS cred_null, generation, login_epoch FROM minimax_accounts WHERE email = '${epochMatches[0]}'`,
);
console.log('live row:', JSON.stringify(liveRow));
