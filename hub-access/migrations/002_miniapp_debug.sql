-- App Hub › Miniapp › Debug log: live debug sessions from mini app dev builds.
-- Run in the Supabase SQL editor after 001. Safe to run twice.

create table if not exists hub_debug_sessions (
  code text primary key,                       -- pairing code, e.g. K7Q-42M
  owner_email text not null,
  label text,
  client jsonb,                                -- last "hello" event: device, app, version, env
  event_count integer not null default 0,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);
create index if not exists hub_debug_sessions_owner on hub_debug_sessions (owner_email, expires_at);

create table if not exists hub_debug_events (
  id bigint generated always as identity primary key,
  code text not null references hub_debug_sessions (code) on delete cascade,
  at timestamptz not null,                     -- time on the device
  received_at timestamptz not null default now(),
  type text not null,                          -- hello | nav | bridge | api | render | track | log | error
  name text not null default '',
  status text,
  duration_ms integer,
  data jsonb
);
create index if not exists hub_debug_events_code_id on hub_debug_events (code, id);

-- Only the backend (service role) reads and writes these tables.
alter table hub_debug_sessions enable row level security;
alter table hub_debug_events enable row level security;

