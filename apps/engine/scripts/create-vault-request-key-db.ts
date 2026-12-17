// Mint the ONE shared vault-request key DIRECTLY in the engine
// database and put it in the VM's 0600 key file. Every device uses
// this same key -- there is no per-device key, no device allowlist,
// no device registry: any device may ask for a vault unlock, and the
// operator's tap + the RSA-OAEP ciphertext is the security boundary,
// not the key.
//
// Why direct DB, not POST /api/apikeys: the engine is internal-only
// (:8788 on Render) and the public api's /api/apikeys is
// session-gated -- it answers 401 "sign in first" even with the
// shared secret, and the old public engine host is dead. The dashboard
// login is the only HTTP path, and this script exists so provisioning
// never needs it. NOTE 2026-12-07: the direct VM -> Supabase
// connection was observed to reset (read ECONNRESET) on the list
// query -- if this script cannot hold a connection, prefer the HTTP
// mint: POST /api/apikeys with Bearer MONITOR_API_TOKEN (value in
// ~/workspace/monitor-cloud/monitor-api-token.txt), which the public
// api accepts in place of a session. The insert is the engine's own
// createApiKey() -- byte-identical to what the endpoint would store
// -- and the guards (no duplicate live key, no existing key file)
// are the same.
//
// Run: npx tsx scripts/create-vault-request-key-db.ts (from
// apps/engine). The raw key is NEVER printed or logged -- only the
// key id and the last 4 chars. The key file is written atomically
// (0600 temp + rename) and the script refuses to overwrite a live
// key file: revoke the old key first (POST /api/apikeys/<keyId>/revoke
// with the shared secret), delete the file, then re-run.
//
// Rotation is the revocation story: one shared key means revoking it
// locks out every device at once, and every device needs the fresh
// value in its key file. That is the documented trade-off (see
// monitor/AGENTS.md, vault section) -- do NOT "fix" it by minting
// per-device keys.
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createApiKey } from '../src/apikeys.js';
import { createDb } from '../src/db/client.js';

const SECRETS_FILE = '/home/hatch/workspace/monitor-cloud/deploy-secrets.env';
const KEY_FILE = join(homedir(), '.config', 'mainframe', 'accounts', 'bitwarden', 'monitor-device.key');
const ENGINE_HOST = (process.env['ENGINE_BASE_URL'] ?? 'https://wopr.onrender.com').replace(/\/+$/, '');
const KEY_NAME = 'vault-request-shared';
const KEY_SCOPE = 'vault:request';

function envValue(name: string): string {
  const env = readFileSync(SECRETS_FILE, 'utf8');
  const line = env.split('\n').find((l) => l.startsWith(`${name}=`));
  const v = line?.slice(name.length + 1).trim();
  if (!v) throw new Error(`${name} missing from deploy-secrets.env`);
  return v;
}

const databaseUrl = envValue('DATABASE_URL');

// 1. the engine must be up: /health answers.
const health = await fetch(`${ENGINE_HOST}/health`);
if (!health.ok) throw new Error(`engine health check failed: ${health.status} at ${ENGINE_HOST}`);
console.log('engine health: ok');

// 2. refuse to overwrite a live key file: the raw value in it is the
//    only copy, and minting a second shared key would leave two live
//    keys with no way to tell them apart.
if (existsSync(KEY_FILE) && readFileSync(KEY_FILE, 'utf8').trim() !== '') {
  throw new Error(
    `key file already exists and is non-empty: ${KEY_FILE} -- revoke that key first (POST /api/apikeys/<keyId>/revoke), delete the file, then re-run. refusing to mint a second shared key.`,
  );
}

const { db, pool } = createDb(databaseUrl);
try {
  // 3. refuse to duplicate the shared key: the raw value of an
  //    existing key is unrecoverable (only its hash is stored), so a
  //    second mint would orphan the first without any way to use it.
  const rows = await db.query.apiKeys.findMany();
  const live = rows.filter(
    (k) =>
      (k.scopes ?? []).includes(KEY_SCOPE) &&
      !k.revokedAt &&
      (!k.expiresAt || new Date(k.expiresAt).getTime() > Date.now()),
  );
  if (live.length > 0) {
    throw new Error(
      `a live ${KEY_SCOPE} key already exists: ${live.map((k) => `${k.keyId} (${k.name})`).join(', ')} -- its raw value is unrecoverable, so mint nothing. revoke it first if it must be replaced, then re-run.`,
    );
  }

  // 4. mint via the engine's own createApiKey -- exactly what POST
  //    /api/apikeys would store.
  const created = await createApiKey(db, { name: KEY_NAME, scopes: [KEY_SCOPE], expiresAt: null, createdBy: 'ako-agent' });
  console.log(`key created: ${created.keyId} name=${KEY_NAME} scopes=${created.scopes.join(',')} last4=...${created.raw.slice(-4)}`);

  // 5. write the raw key to the VM key file, atomically, 0600.
  const tmp = `${KEY_FILE}.tmp-${randomBytes(4).toString('hex')}`;
  writeFileSync(tmp, created.raw, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, KEY_FILE);
  chmodSync(KEY_FILE, 0o600);
  console.log(`key written: ${KEY_FILE} (0600)`);

  // 6. verify live, without creating anything: a ciphertext fetch for
  //    an unknown sid must answer 404 (auth passed, no such request) --
  //    a 401 here would mean the key does not open a device route.
  const probeSid = `mf-vault-probe-${randomBytes(6).toString('hex')}`;
  const probe = await fetch(`${ENGINE_HOST}/api/vault/unlock-requests/${probeSid}/ciphertext`, {
    headers: { authorization: `Bearer ${created.raw}` },
  });
  if (probe.status !== 404) {
    const body = await probe.text().catch(() => '');
    throw new Error(
      `key verification failed: expected 404 for unknown sid, got ${probe.status} ${body.slice(0, 200)} -- the key may not work; the file was still written, check it before use.`,
    );
  }
  console.log('key verified live: device route answers 404 (not 401) for an unknown sid.');
  console.log('laptop copy still owed: put the SAME raw value in C:\\Users\\Admin\\AppData\\Roaming\\mainframe\\accounts\\bitwarden\\monitor-device.key (owner-only) -- never send it through chat.');
} finally {
  await pool.end();
}
