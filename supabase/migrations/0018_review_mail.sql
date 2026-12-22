-- Mail a preview deploy keeps instead of sending (MAIL_DRIVER=database), so its review hub can show it.
-- A Vercel function has no disk that the next request can read. Production never writes here.
create table review_mail (
  id uuid primary key default gen_random_uuid(),
  message jsonb not null,
  sent_at timestamptz not null default clock_timestamp()
);
alter table review_mail enable row level security;
