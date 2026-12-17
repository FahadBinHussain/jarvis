-- outlook support (2026-11-09): accounts gain a provider tag and the
-- microsoft graph delta cursor. existing rows are gmail by default.
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS provider text NOT NULL DEFAULT 'gmail';
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS delta_link text;
