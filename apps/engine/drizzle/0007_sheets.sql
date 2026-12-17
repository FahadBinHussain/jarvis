-- user spreadsheets (2026-11-29): the editable Sheets tab in the
-- cloud shell. a generic model -- one row per sheet, one row per grid
-- row -- so the user can add sheets, columns and rows himself without
-- a schema change per sheet. columns live as JSONB on the sheet
-- (array of {id, name}); each grid row's cells live as JSONB keyed by
-- column id. row ids are client-generated and stable, so an edit that
-- re-saves the whole workbook upserts cleanly.
-- sheets.position orders the tabs; sheet_rows.row_index orders rows
-- inside a sheet. the cloud app reads/writes these tables directly
-- (src/lib/sheets-db.ts, /api/sheets) -- the mail engine is not in
-- this path.
-- apply like the earlier migrations, with the neon-sql helper:
-- node ~/workspace/monitor-cloud/neon-sql/apply-0007-sheets.mjs
-- (SQL-over-HTTPS; direct postgres is blocked from the VM). the
-- tables are also seeded by ~/workspace/monitor-cloud/neon-sql/
-- seed-sheets.mjs (Mail Accounts + Telegram from the bundled seed).
-- note: drizzle/meta still only snapshots 0000 (migrations
-- 0001-0007 are hand-written SQL applied with psql / the neon-sql
-- helpers, never drizzle-kit generate -- keep it that way).
CREATE TABLE IF NOT EXISTS sheets (
  id text PRIMARY KEY,
  name text NOT NULL,
  position integer NOT NULL DEFAULT 0,
  columns jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS sheet_rows (
  id text PRIMARY KEY,
  sheet_id text NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
  row_index integer NOT NULL,
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sheet_rows_sheet_idx ON sheet_rows (sheet_id, row_index);
