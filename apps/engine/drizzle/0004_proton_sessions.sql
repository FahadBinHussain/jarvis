-- proton sidecar sessions (2026-11-16): the engine's own proton reader
-- (src/proton-sidecar.ts) shells out to proton-cli, and the session JSON
-- it runs with lives here -- one row per proton account, encrypted with
-- the same AES-256-GCM v1 format as accounts.refresh_token_enc (see
-- src/crypto.ts). the sidecar restores the session into a throwaway
-- profile dir before each run and saves it back after, because
-- proton-cli rotates its tokens on refresh; a run that does not re-save
-- strands the next run on a dead token. the session is opaque to the
-- engine: it is never parsed, only stored and restored verbatim. no
-- password is stored anywhere, ever.
-- apply like the earlier migrations: psql "$DATABASE_URL" -f drizzle/0004_proton_sessions.sql
CREATE TABLE proton_sessions (
  account_email text PRIMARY KEY REFERENCES accounts(email) ON DELETE CASCADE,
  session_enc text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
