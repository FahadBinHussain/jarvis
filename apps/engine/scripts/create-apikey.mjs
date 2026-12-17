// create the first agent api key via the live engine
// (POST /api/apikeys) and store the raw secret in the Bitwarden
// vault. the raw key is NEVER printed or logged -- only the key id,
// the last 4 chars and the vault item id are printed. run AFTER the
// engine deploy that ships the /api/apikeys endpoint.
//
// vault pattern (mainframe): item JSON -> `bw encode` -> `bw create
// item`, all piped on stdin, session via BW_SESSION env -- the key
// never appears in argv, logs or files.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const BW = '/home/hatch/.local/bin/bw';
const SESSION_KEY = '/home/hatch/.config/mainframe/accounts/bitwarden/session.key';
const ENGINE_HOST = (process.env['ENGINE_BASE_URL'] ?? 'https://monitor-engine-u0h1.onrender.com').replace(/\/+$/, '');

function envValue(name) {
  const env = readFileSync('/home/hatch/workspace/monitor-cloud/deploy-secrets.env', 'utf8');
  const line = env.split('\n').find((l) => l.startsWith(`${name}=`));
  const v = line?.slice(name.length + 1).trim();
  if (!v) throw new Error(`${name} missing from deploy-secrets.env`);
  return v;
}

function bw(args, input) {
  const session = readFileSync(SESSION_KEY, 'utf8').trim();
  const r = spawnSync(BW, args, { input, encoding: 'utf8', env: { ...process.env, BW_SESSION: session } });
  if (r.status !== 0) throw new Error(`bw ${args.join(' ')} failed: ${(r.stderr ?? '').trim()}`);
  return r.stdout;
}

const sharedSecret = envValue('ENGINE_SHARED_SECRET');

// 1. the engine must be the new build: /health answers.
const health = await fetch(`${ENGINE_HOST}/health`);
if (!health.ok) throw new Error(`engine health check failed: ${health.status} at ${ENGINE_HOST}`);
console.log('engine health: ok');

// 2. refuse to duplicate the vault item: one key, one item.
const existing = JSON.parse(bw(['list', 'items', '--search', 'mchk.vercel.app'], ''));
if (existing.some((i) => i.name === 'mchk.vercel.app')) {
  throw new Error('a vault item named mchk.vercel.app already exists -- refusing to create a duplicate key');
}

// 3. create the key (read-only: mail:read + accounts:read). the
//    creator is recorded as a plain label, never an email address.
const createdBy = process.env['MCHK_API_KEY_CREATED_BY'] ?? 'ako-agent';
const res = await fetch(`${ENGINE_HOST}/api/apikeys`, {
  method: 'POST',
  headers: { authorization: `Bearer ${sharedSecret}`, 'content-type': 'application/json' },
  body: JSON.stringify({
    name: 'ako-agent',
    scopes: ['mail:read', 'accounts:read'],
    expiresAt: null,
    createdBy,
  }),
});
const data = await res.json().catch(() => null);
if (!res.ok || !data?.ok || typeof data.key !== 'string' || typeof data.keyId !== 'string') {
  throw new Error(`key creation failed: ${res.status} ${JSON.stringify(data)}`);
}
const { keyId, key: rawKey, scopes } = data;
console.log(`key created: ${keyId} scopes=${scopes.join(',')} last4=...${rawKey.slice(-4)}`);

// 4. store the raw secret in the vault.
const item = {
  type: 1,
  name: 'mchk.vercel.app',
  notes: `agent api key ako-agent (read-only: mail:read + accounts:read). key_id ${keyId}. created 2026-11-26 via the engine POST /api/apikeys endpoint. the raw key is the login password -- never share it; revoke from the mchk dashboard (/apikeys) or POST /api/apikeys/${keyId}/revoke.`,
  login: { username: 'ako-agent', password: rawKey, uris: [{ uri: 'https://mchk.vercel.app' }] },
};
const encoded = bw(['encode'], JSON.stringify(item));
const created = JSON.parse(bw(['create', 'item'], encoded.trim()));
console.log(`vault item stored: ${created.id}`);
