alter table automation_runs add column if not exists content_hash text check (content_hash ~ '^[0-9a-f]{64}$');

create unique index if not exists automation_runs_user_content_hash on automation_runs (user_id, content_hash)
  where content_hash is not null;
