-- 0010: devices registry + the live minimax account.
--
-- is_live marks the one account MiniMax Code is holding on the
-- laptop. the partial unique index enforces "at most one live row"
-- in the db itself, so a switch that forgot to clear the old live
-- flag fails instead of leaving two live accounts. v1 had no live
-- row (the live account was a laptop-only row); the one-time
-- POST /api/minimax/live-sync flips it to cloud-owned + live.
alter table minimax_accounts
  add column if not exists is_live boolean not null default false;

create unique index if not exists minimax_accounts_one_live
  on minimax_accounts (is_live) where is_live = true;

-- devices: the operator's machines. the registry used to be a
-- hardcoded list in devices.ts; it lives in the db now so the
-- devices section can add/rename/remove machines without a deploy.
-- a null tailscale_ip means "not on the tailnet yet".
create table if not exists devices (
  id text primary key,
  name text not null,
  role text not null default '',
  hostname text,
  tailscale_ip text,
  ssh_user text,
  capabilities jsonb not null default '[]'::jsonb,
  capabilities_checked_at timestamptz,
  added_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- the three machines the registry already knew (same ids, ips and
-- users as the old hardcoded list, so existing links keep working).
insert into devices (id, name, role, hostname, tailscale_ip, ssh_user)
values
  ('laptop-main', 'laptop-main', 'laptop -- daily driver', 'laptop-main', '100.64.0.50', 'Admin'),
  ('desktop-main', 'desktop-main', 'desktop -- home host', 'desktop-main', '100.64.0.15', 'Admin'),
  ('lab-pc', 'lab pc', 'university lab pc', null, null, null)
on conflict (id) do nothing;
