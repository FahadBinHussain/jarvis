-- minimax cloud accounts (2026-12-07): the MiniMax daily check-in,
-- Linux-native. The user ordered the runner ported off pwsh and the
-- tokens into the monitor's database: this table is where they live,
-- encrypted with the same AES-256-GCM v1 format as
-- accounts.refresh_token_enc (see apps/engine/src/crypto.ts).
--
-- One row per MiniMax account, keyed by email (the pool's key -- a
-- display name is never consulted, MiniMax leaves email blank for
-- google-bound accounts and the name is a user-typed nickname).
-- credential_enc holds the whole credential record as JSON
-- (accessToken, refreshToken, tokenType, clientId, scopes, audience,
-- expiresAtMs, generation, loginEpoch -- the shape MiniMax Code
-- itself asserts on), encrypted; the metadata columns mirror it so
-- reads never have to decrypt. A laptop-only row (the live account
-- the MiniMax Code app holds) carries credential_enc NULL on
-- purpose: the cloud stores no token for it, because presenting a
-- stale copy would answer invalid_grant and retire the chain for
-- both sides. grant_dead rows are never presented either.
--
-- Ownership is the whole design: owner='cloud' rows are the cloud's
-- alone (the laptop helper skips them -- server-owned.txt lists
-- them), owner='laptop' rows are metadata only. The single-flight
-- lock is SELECT ... FOR UPDATE on the row, held across the refresh
-- POST (see apps/api/src/minimax-cloud.ts); no lock table needed.
--
-- apply like the earlier migrations: psql "$DATABASE_URL" -f drizzle/0009_minimax_accounts.sql
CREATE TABLE minimax_accounts (
  email text PRIMARY KEY,
  owner text NOT NULL DEFAULT 'cloud' CHECK (owner IN ('cloud', 'laptop')),
  credential_enc text,
  expires_at_ms bigint,
  generation bigint,
  login_epoch text,
  email_source text,
  display_name text,
  real_user_id text,
  build_env text NOT NULL DEFAULT 'prod',
  region text NOT NULL DEFAULT 'en',
  grant_dead boolean NOT NULL DEFAULT false,
  grant_dead_reason text,
  switched_at timestamptz,
  saved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
