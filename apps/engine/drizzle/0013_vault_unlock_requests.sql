-- vault unlock requests (2026-12-07): the monitor-based Bitwarden
-- unlock-approval queue, relay model (Part A of the design doc).
-- a device that needs an unlock POSTs a request carrying only its
-- ephemeral RSA-2048 PUBLIC key + a 4-digit match code; the monitor
-- UI shows it, the operator approves by encrypting the master
-- password in-browser with that public key, and the device fetches
-- the ciphertext back exactly once.
--
-- HARD CONSTRAINT: this table holds an opaque RSA-OAEP ciphertext
-- blob the engine cannot decrypt -- it never holds any private key,
-- and there is no master password, no session key and no data.json
-- on Render, ever. the engine is a relay + approval queue only.
-- Part B of the design doc (cloud-held session, vault_cloud_session)
-- is DROPPED -- never build it (session-key portability probe
-- failed 2026-12-07: a session key alone is useless without the
-- local data.json, "mac failed").
--
-- the request row lifecycle IS the audit record (status + the
-- *_at timestamps + approved_by); there is no second audit table.
-- statuses: pending -> approved -> completed (one-time fetch),
-- pending -> denied, pending -> expired (past expires_at).
--
-- apply: node /home/hatch/workspace/monitor-cloud/supa-sql.mjs < apps/engine/drizzle/0013_vault_unlock_requests.sql
-- (run from apps/engine; the VM cannot reach the Supabase pooler
-- directly, so this goes through the Supabase Management API SQL
-- endpoint -- the supa-sql.mjs pattern.)
CREATE TABLE IF NOT EXISTS vault_unlock_requests (
  sid text PRIMARY KEY,
  device_id text NOT NULL,
  device_key_id text NOT NULL,
  code text NOT NULL CHECK (code ~ '^[0-9]{4}$'),
  public_key text NOT NULL,
  host text NOT NULL DEFAULT '',
  agent text NOT NULL DEFAULT '',
  model text NOT NULL DEFAULT '',
  ctx text NOT NULL DEFAULT '',
  ttl_minutes integer NOT NULL DEFAULT 5 CHECK (ttl_minutes >= 1 AND ttl_minutes <= 720),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'denied', 'expired', 'completed')),
  ciphertext text,
  requested_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  approved_at timestamptz,
  approved_by text,
  completed_at timestamptz,
  denied_at timestamptz
);
CREATE INDEX IF NOT EXISTS vault_unlock_requests_device_pending_idx
  ON vault_unlock_requests (device_id, status);
CREATE INDEX IF NOT EXISTS vault_unlock_requests_expires_at_idx
  ON vault_unlock_requests (expires_at);
CREATE INDEX IF NOT EXISTS vault_unlock_requests_requested_at_idx
  ON vault_unlock_requests (requested_at DESC);
