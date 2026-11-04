-- Under Wraps schema. App tables are unqualified so tests can run this under
-- search_path=test. Enum-like fields are text with check constraints.

create table people (
  id uuid primary key default gen_random_uuid(),
  auth_user_id uuid unique,
  name text not null,
  email text,
  -- Storage object name in the avatars bucket, or a Google photo URL.
  photo_path text,
  email_status text not null default 'ok' check (email_status in ('ok', 'bounced', 'complained')),
  all_email_off boolean not null default false,
  photo_prompted_at timestamptz,
  event_photo_prompted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index people_email_lower_key on people (lower(email));

create table events (
  id uuid primary key default gen_random_uuid(),
  creator_id uuid not null references people (id),
  title text not null,
  kind text not null check (kind in
    ('christmas', 'valentines', 'mothers_day', 'fathers_day', 'birthday', 'anniversary', 'other_annual', 'one_time')),
  image text,
  recurrence jsonb not null default '{"type":"none"}'::jsonb,
  deleted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index events_creator_idx on events (creator_id);

create table event_members (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references events (id) on delete cascade,
  person_id uuid not null references people (id),
  gets_gifts boolean not null default false,
  participates boolean not null default false,
  digest_on boolean not null default true,
  last_digest_at timestamptz,
  removed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (event_id, person_id),
  constraint event_members_one_toggle check (gets_gifts or participates)
);
create index event_members_person_idx on event_members (person_id);

create table occurrences (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references events (id) on delete cascade,
  date date not null,
  reminded_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (event_id, date)
);

create table ideas (
  id uuid primary key default gen_random_uuid(),
  occurrence_id uuid not null references occurrences (id) on delete cascade,
  recipient_id uuid not null references people (id),
  suggested_by uuid not null references people (id),
  title text not null,
  email_subject text not null,
  group_position double precision not null default 0,
  recipient_position double precision,
  decision text not null default 'considering' check (decision in ('considering', 'yes', 'no')),
  decided_by uuid references people (id),
  decided_at timestamptz,
  withdrawn_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index ideas_occurrence_idx on ideas (occurrence_id, recipient_id);
create index ideas_recipient_idx on ideas (recipient_id);
create index ideas_suggested_by_idx on ideas (suggested_by);

create table idea_givers (
  idea_id uuid not null references ideas (id) on delete cascade,
  person_id uuid not null references people (id),
  created_at timestamptz not null default now(),
  primary key (idea_id, person_id)
);
create index idea_givers_person_idx on idea_givers (person_id);

create table comments (
  id uuid primary key default gen_random_uuid(),
  idea_id uuid not null references ideas (id) on delete cascade,
  author_id uuid not null references people (id),
  body text not null,
  source text not null default 'web' check (source in ('web', 'email')),
  email_message_id text unique,
  edited_at timestamptz,
  deleted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index comments_idea_idx on comments (idea_id, created_at);
create index comments_author_idx on comments (author_id);

create table comment_images (
  id uuid primary key default gen_random_uuid(),
  comment_id uuid not null references comments (id) on delete cascade,
  storage_path text not null,
  content_type text not null,
  created_at timestamptz not null default now()
);
create index comment_images_comment_idx on comment_images (comment_id);

create table comment_tags (
  comment_id uuid not null references comments (id) on delete cascade,
  person_id uuid not null references people (id),
  created_at timestamptz not null default now(),
  primary key (comment_id, person_id)
);
create index comment_tags_person_idx on comment_tags (person_id);

create table idea_subscriptions (
  idea_id uuid not null references ideas (id) on delete cascade,
  person_id uuid not null references people (id),
  state text not null check (state in ('on', 'off')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (idea_id, person_id)
);
create index idea_subscriptions_person_idx on idea_subscriptions (person_id);

create table login_tokens (
  id uuid primary key default gen_random_uuid(),
  person_id uuid not null references people (id),
  token_hash text not null unique,
  purpose text not null check (purpose in ('email_link', 'sensitive')),
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index login_tokens_person_idx on login_tokens (person_id);

create table reply_tokens (
  id uuid primary key default gen_random_uuid(),
  person_id uuid not null references people (id),
  -- Set to null if the idea is deleted, so a later reply can be answered.
  idea_id uuid references ideas (id) on delete set null,
  -- 'digest' tokens have no idea by design; 'idea' tokens lose it on deletion.
  kind text not null default 'idea' check (kind in ('idea', 'digest')),
  token text not null unique,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index reply_tokens_person_idx on reply_tokens (person_id);
create index reply_tokens_idea_idx on reply_tokens (idea_id);

-- No foreign key to ideas: deleted_gift mail must survive its idea's deletion.
create table email_outbox (
  id uuid primary key default gen_random_uuid(),
  person_id uuid not null references people (id),
  kind text not null,
  dedupe_key text not null unique,
  payload jsonb not null default '{}'::jsonb,
  sent_at timestamptz,
  attempts integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index email_outbox_person_idx on email_outbox (person_id);
create index email_outbox_unsent_idx on email_outbox (created_at) where sent_at is null;

create table activity_log (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references events (id) on delete cascade,
  idea_id uuid references ideas (id) on delete cascade,
  actor_id uuid not null references people (id),
  kind text not null,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index activity_log_event_idx on activity_log (event_id, created_at);
create index activity_log_idea_idx on activity_log (idea_id);
create index activity_log_actor_idx on activity_log (actor_id);
