-- App Hub access control: members, per-module levels, access requests, audit log.
-- Run once in the Supabase SQL editor. Safe to re-run.
-- Only the backend (service role key) reads these tables. RLS is enabled with no
-- policies, so the anon key shipped in the frontend cannot read or write them.

create extension if not exists pgcrypto;

create table if not exists hub_users (
  id uuid primary key default gen_random_uuid(),
  email text not null unique check (email = lower(email)),
  name text,
  picture text,
  hub_role text not null default 'member' check (hub_role in ('owner', 'admin', 'member')),
  status text not null default 'active' check (status in ('active', 'disabled')),
  expires_at timestamptz,
  created_by text,
  created_at timestamptz not null default now(),
  last_login_at timestamptz
);
-- At most one owner.
create unique index if not exists hub_users_single_owner on hub_users (hub_role) where hub_role = 'owner';

create table if not exists hub_modules (
  id text primary key check (id ~ '^[a-z][a-z0-9-]{1,39}$'),
  name text not null,
  status text not null default 'planned' check (status in ('live', 'beta', 'planned')),
  sort_order int not null default 0
);

-- A tool is visible to a member whose level in its module is at least min_level.
create table if not exists hub_tools (
  id text primary key,
  module_id text not null references hub_modules (id) on delete cascade,
  name text not null,
  min_level text not null default 'view' check (min_level in ('view', 'edit', 'manage')),
  sort_order int not null default 0
);

-- No row means no access. Owner and admins have 'manage' everywhere without rows.
create table if not exists hub_module_access (
  user_id uuid not null references hub_users (id) on delete cascade,
  module_id text not null references hub_modules (id) on delete cascade,
  level text not null check (level in ('view', 'edit', 'manage')),
  granted_by text,
  granted_at timestamptz not null default now(),
  primary key (user_id, module_id)
);

create table if not exists hub_access_requests (
  id uuid primary key default gen_random_uuid(),
  email text not null check (email = lower(email)),
  name text,
  picture text,
  modules text[] not null default '{}',
  reason text,
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected', 'cancelled')),
  reviewed_by text,
  reviewed_at timestamptz,
  created_at timestamptz not null default now()
);
create unique index if not exists hub_access_requests_one_pending on hub_access_requests (email) where status = 'pending';

create table if not exists hub_audit_log (
  id bigint generated always as identity primary key,
  actor text not null,
  action text not null,
  target text,
  detail jsonb,
  created_at timestamptz not null default now()
);
create index if not exists hub_audit_log_created_at on hub_audit_log (created_at desc);

alter table hub_users enable row level security;
alter table hub_modules enable row level security;
alter table hub_tools enable row level security;
alter table hub_module_access enable row level security;
alter table hub_access_requests enable row level security;
alter table hub_audit_log enable row level security;

insert into hub_modules (id, name, status, sort_order) values
  ('cornerstone', 'Cornerstone', 'live', 1),
  ('promotion', 'Promotion', 'planned', 2),
  ('automation', 'Automation', 'planned', 3),
  ('miniapp', 'Miniapp', 'planned', 4)
on conflict (id) do nothing;

insert into hub_tools (id, module_id, name, min_level, sort_order) values
  ('cornerstone.docs', 'cornerstone', 'Docs', 'view', 1),
  ('cornerstone.metrics', 'cornerstone', 'Số liệu', 'view', 2),
  ('cornerstone.dev-tools', 'cornerstone', 'Dev Tools', 'view', 3),
  ('cornerstone.flow-rules', 'cornerstone', 'Flow rules', 'view', 4),
  ('cornerstone.changelog-edit', 'cornerstone', 'Sửa ChangeLog', 'edit', 5),
  ('cornerstone.figma-plugin', 'cornerstone', 'Figma plugin', 'edit', 6)
on conflict (id) do nothing;
