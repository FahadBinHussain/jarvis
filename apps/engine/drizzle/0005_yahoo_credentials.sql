-- yahoo imap credentials (2026-11-16): the engine's own yahoo reader
-- (src/yahoo-imap.ts) logs into imap.mail.yahoo.com with a per-account
-- app-specific password (16 chars, created at
-- login.yahoo.com/account/security -- yahoo has no oauth mail scopes
-- for a self-hosted reader and its REST mail api is retired). the
-- password lives here encrypted with the same AES-256-GCM v1 format
-- as accounts.refresh_token_enc (see src/crypto.ts); last_uid +
-- uid_validity are the imap sync cursor (UIDVALIDITY guards the
-- cursor: when it changes, the uids were reassigned and the sync
-- re-lists from UID 1). seeded with POST /api/yahoo/credentials
-- after the account row exists (POST /api/yahoo/seed).
-- apply like the earlier migrations: psql "$DATABASE_URL" -f drizzle/0005_yahoo_credentials.sql
CREATE TABLE yahoo_credentials (
  account_email text PRIMARY KEY REFERENCES accounts(email) ON DELETE CASCADE,
  password_enc text NOT NULL,
  last_uid bigint,
  uid_validity bigint,
  updated_at timestamptz NOT NULL DEFAULT now()
);
