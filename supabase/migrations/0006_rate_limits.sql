-- Fixed-window counters, kept in Postgres because serverless memory doesn't persist.
create table rate_limits (
  key text primary key,
  window_start timestamptz not null,
  count integer not null
);
alter table rate_limits enable row level security;

-- Where an email link leads, so a resend can keep it.
alter table login_tokens add column next text not null default '/';
