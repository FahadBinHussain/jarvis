#!/usr/bin/env node
/**
 * seeds proton accounts into the engine: POSTs { emails } to
 * POST /api/proton/seed so the account rows (provider 'proton') and
 * their sync_state rows exist before the first ingest batch lands.
 * ingest auto-creates them anyway -- this is the explicit, checkable
 * step, and the one to run once after provisioning an account.
 *
 * emails come from argv or PROTON_SEED_EMAILS (comma/space separated)
 * -- NEVER hardcoded here: the repo's sanitize gate blocks plaintext
 * emails in tracked files, and these addresses are the user's.
 *
 *   ENGINE_BASE_URL=https://monitor-engine.onrender.com \
 *   ENGINE_SHARED_SECRET=<the engine secret> \
 *   node scripts/seed-proton.mjs <email> [<email> ...]
 *
 * or: PROTON_SEED_EMAILS="<first-mailbox> <second-mailbox>" node scripts/seed-proton.mjs
 * (also runnable as `pnpm --filter @monitor/engine seed:proton -- <email>...`.)
 *
 * every failure is loud and exits non-zero: a missing variable, no
 * emails, an unreachable engine, or a non-2xx answer all print what
 * went wrong. the secret is never printed.
 */

const BASE = (process.env['ENGINE_BASE_URL'] ?? '').trim().replace(/\/+$/, '');
const SECRET = (process.env['ENGINE_SHARED_SECRET'] ?? '').trim();

function die(message) {
  console.error(`seed-proton: ${message}`);
  process.exit(1);
}

if (!BASE) {
  die('ENGINE_BASE_URL is not set -- the engine address, e.g. https://monitor-engine.onrender.com');
}
if (!SECRET) {
  die('ENGINE_SHARED_SECRET is not set -- the engine secret, same value as the engine host env');
}

let emails = process.argv.slice(2).map((e) => e.trim()).filter(Boolean);
if (emails.length === 0) {
  emails = (process.env['PROTON_SEED_EMAILS'] ?? '')
    .split(/[\s,]+/)
    .map((e) => e.trim())
    .filter(Boolean);
}
if (emails.length === 0) {
  die('no emails given -- pass them as arguments, or set PROTON_SEED_EMAILS="<first-mailbox> <second-mailbox>"');
}

let res;
try {
  res = await fetch(`${BASE}/api/proton/seed`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${SECRET}` },
    body: JSON.stringify({ emails }),
  });
} catch (e) {
  die(`could not reach the engine at ${BASE} (${e instanceof Error ? e.message : String(e)}) -- is it up, and is ENGINE_BASE_URL right?`);
}

const text = await res.text();
let body = null;
try {
  body = JSON.parse(text);
} catch {
  // non-json answer: the raw text is the evidence, printed below.
}
if (!res.ok) {
  die(
    `the engine refused the seed (HTTP ${res.status}): ${body?.error ?? (text.slice(0, 500) || '(empty answer)')} -- ` +
      'a 401 means ENGINE_SHARED_SECRET is wrong; a 400 names the bad email in the message above.',
  );
}
const created = Array.isArray(body?.created) ? body.created : [];
const existing = Array.isArray(body?.existingAccounts) ? body.existingAccounts : [];
console.log(`seeded ${created.length} proton account(s)${existing.length > 0 ? `, ${existing.length} already existed` : ''}.`);
for (const e of created) console.log(`  created: ${e}`);
for (const e of existing) console.log(`  existing: ${e}`);
