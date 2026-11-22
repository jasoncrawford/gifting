-- The browser never reads app tables: RLS on, and deliberately no policies.
-- Only the server (service key / direct connection) can read or write.

alter table people enable row level security;
alter table events enable row level security;
alter table event_members enable row level security;
alter table occurrences enable row level security;
alter table ideas enable row level security;
alter table idea_givers enable row level security;
alter table comments enable row level security;
alter table comment_images enable row level security;
alter table comment_tags enable row level security;
alter table idea_subscriptions enable row level security;
alter table login_tokens enable row level security;
alter table reply_tokens enable row level security;
alter table email_outbox enable row level security;
alter table activity_log enable row level security;
