-- user checklists (2026-12-03): the Checklists tab in the cloud
-- shell. a generic model -- one row per checklist, one row per node
-- -- so the user can add checklists, entries and sub-entries himself
-- without a schema change per list. entries and sub-entries are the
-- same node type: checklist_nodes.parent_id points at the parent
-- node, null for a top-level entry, so nesting is one level or more
-- with no extra tables. check state is a plain boolean on the node.
-- checklists.position orders the tabs; checklist_nodes.position
-- orders nodes among their siblings. node ids are client-generated
-- and stable, so an edit that re-saves the whole collection upserts
-- cleanly. the cloud app reads/writes these tables directly
-- (src/lib/checklists-db.ts, /api/checklists) -- the mail engine is
-- not in this path. same shape as 0007_sheets.sql (sheets +
-- sheet_rows); apply the same way, with the neon-sql helper.
CREATE TABLE IF NOT EXISTS checklists (
  id text PRIMARY KEY,
  name text NOT NULL,
  position integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS checklist_nodes (
  id text PRIMARY KEY,
  checklist_id text NOT NULL REFERENCES checklists(id) ON DELETE CASCADE,
  parent_id text REFERENCES checklist_nodes(id) ON DELETE CASCADE,
  position integer NOT NULL,
  label text NOT NULL DEFAULT '',
  done boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS checklist_nodes_checklist_idx ON checklist_nodes (checklist_id, position);
CREATE INDEX IF NOT EXISTS checklist_nodes_parent_idx ON checklist_nodes (parent_id, position);
