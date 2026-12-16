-- App Hub › Automation: benchmark runs, their events and iterations, and CLI upload tokens.
-- Run in the Supabase SQL editor after hub-access/migrations/001_create_hub_access.sql. Safe to run twice.

-- Upload tokens for the momo-perf CLI. The full token is never stored: only its SHA-256 and last 4 characters.
create table if not exists automation_tokens (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references hub_users (id) on delete cascade,
  name text not null,
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  last4 text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  last_used_at timestamptz,
  revoked_at timestamptz
);
create index if not exists automation_tokens_user on automation_tokens (user_id, created_at desc);

-- A run outlives its author: removing a hub member keeps the run and the name/email it was made with.
create table if not exists automation_runs (
  id uuid primary key default gen_random_uuid(),
  source text not null check (source in ('cli', 'upload', 'runner')),
  status text not null default 'running' check (status in ('running', 'done')),  -- 'stale' is computed when read
  user_id uuid references hub_users (id) on delete set null,
  token_id uuid references automation_tokens (id) on delete set null,
  created_by_email text not null,
  created_by_name text,
  tool_version text,
  pkgs text[] not null default '{}',
  plat text check (plat in ('android', 'ios')),
  device jsonb,
  app jsonb,
  cases text[] not null default '{}',
  repeat integer,
  label text,
  branch text,
  commit text,
  iter_ok integer not null default 0,
  iter_total integer not null default 0,
  line_count integer not null default 0,       -- stored lines; also the last seq in use
  last_batch jsonb,                            -- { hash, accepted, dropped } of the last append, so a retry is not stored twice
  last_line_at timestamptz not null default now(),
  last_iter_at timestamptz,                    -- newest "at" of the run lines
  stats jsonb,                                 -- saved when the run becomes done
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists automation_runs_created_at on automation_runs (created_at desc);
create index if not exists automation_runs_pkgs on automation_runs using gin (pkgs);
create index if not exists automation_runs_cases on automation_runs using gin (cases);
create index if not exists automation_runs_user on automation_runs (user_id);
create index if not exists automation_runs_token on automation_runs (token_id);

-- begin / end / mark lines. seq is the order inside the run and is shared with automation_iterations.
create table if not exists automation_events (
  run_id uuid not null references automation_runs (id) on delete cascade,
  seq integer not null,
  ev text not null check (ev in ('begin', 'end', 'mark')),
  pkg text not null,
  name text not null,
  event_id bigint,                             -- "id" in the JSONL line: links begin and end
  event_run text,                              -- "run" in the JSONL line: the app process, not this run
  t bigint,                                    -- monotonic clock, nanoseconds
  ms double precision,
  attrs jsonb,
  primary key (run_id, seq)
);

-- "run" lines: one per iteration of a case.
create table if not exists automation_iterations (
  run_id uuid not null references automation_runs (id) on delete cascade,
  seq integer not null,
  case_id text not null,
  pkg text not null,
  iter integer not null,
  ok boolean not null,
  wall_ms double precision,
  error text,
  primary key (run_id, seq)
);

-- Only the backend (service role) reads and writes these tables.
alter table automation_tokens enable row level security;
alter table automation_runs enable row level security;
alter table automation_events enable row level security;
alter table automation_iterations enable row level security;
