-- monitor sessions (2026-12-07): the login-persistence fix. phase 2 kept
-- sessions in a module-level Map, so every Render deploy / restart /
-- sleep logged the operator out -- the browser cookie survived (30-day
-- Max-Age) but the new process had never seen the id, so the next
-- request 401d and the login screen came back. sessions now live here,
-- keyed by the same 64-hex id the token carries, so a fresh process
-- re-loads them from the db and the cookie keeps working across
-- redeploys. the api also keeps an in-memory copy as a cache
-- (apps/api/src/auth.ts); the db is the source of truth, and logout
-- deletes the row, so a logged-out token dies everywhere at once.
--
-- apply like the earlier migrations: node ~/workspace/monitor-cloud/supa-sql.mjs < drizzle/0011_monitor_sessions.sql
CREATE TABLE IF NOT EXISTS monitor_sessions (
  id text PRIMARY KEY,
  email text NOT NULL,
  method text NOT NULL CHECK (method IN ('google', 'password')),
  name text,
  picture text,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS monitor_sessions_expires_at_idx ON monitor_sessions (expires_at);
