-- agent api keys (2026-11-26): scope-based keys (design doc
-- goals/cloud-mail-monitor-for-68-gmail-accounts/files/
-- mchk-api-keys-design.md) so agents can use the mirror without
-- the owner's google login. key_hash is the SHA-256 hex of the full
-- `mchk_live_...` secret -- the raw key is shown once at creation
-- and never stored, so a database read never yields a usable key.
-- scopes is the granted list ('mail:read' | 'mail:write' |
-- 'mail:unsubscribe' | 'mail:send' | 'accounts:read' | 'admin');
-- 'admin' expands to all five at verify time (src/apikeys.ts).
-- revoked_at set means dead; expires_at null means no expiry.
-- api_key_audit is one row per verified v1 call (key, method, path,
-- outcome); key_id has no FK so a revoked key's rows stay readable
-- after a hand delete of the key row.
-- apply like the earlier migrations, with the neon-sql helper:
-- node ~/workspace/monitor-cloud/neon-sql/apply-0006-api-keys.mjs
-- (SQL-over-HTTPS; direct postgres is blocked from the VM).
-- note: drizzle/meta still only snapshots 0000 (migrations
-- 0001-0006 are hand-written SQL applied with psql / the neon-sql
-- helpers, never drizzle-kit generate -- keep it that way).
CREATE TABLE IF NOT EXISTS api_keys (
  key_id text PRIMARY KEY,
  key_hash text NOT NULL UNIQUE,
  name text NOT NULL,
  scopes text[] NOT NULL DEFAULT '{}'::text[],
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  last_used_at timestamptz,
  revoked_at timestamptz
);
CREATE INDEX IF NOT EXISTS api_keys_hash_idx ON api_keys (key_hash);
CREATE TABLE IF NOT EXISTS api_key_audit (
  id serial PRIMARY KEY,
  key_id text NOT NULL,
  method text NOT NULL,
  path text NOT NULL,
  status integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS api_key_audit_key_time_idx ON api_key_audit (key_id, created_at);
