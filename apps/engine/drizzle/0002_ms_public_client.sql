-- imported outlook accounts (2026-11-09): rows whose refresh tokens
-- were minted by the mainframe microsoft helper's public client carry
-- that client id, so the engine refreshes them with no secret (public
-- client) against the consumers endpoint. null = the engine's own
-- azure app refreshes the row.
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS ms_client_id text;
