-- proton ingest (2026-11-16): proton accounts have no oauth refresh
-- token -- mail arrives over POST /api/proton/ingest from the laptop's
-- proton-cli, never by a provider sync -- so the token column becomes
-- nullable. NULL = no oauth grant; every decrypt site refuses a null
-- token loudly instead of guessing (see loadAccountGrant in
-- src/server.ts). existing rows are untouched by this change.
-- apply like the earlier migrations: psql "$DATABASE_URL" -f drizzle/0003_proton_nullable_token.sql
ALTER TABLE accounts ALTER COLUMN refresh_token_enc DROP NOT NULL;
