-- dropped_at: set when a send-time recheck rules an email out, so a retry skips it.
-- claimed_at: a short lease so concurrent flushes never send the same row twice.
alter table email_outbox add column dropped_at timestamptz;
alter table email_outbox add column claimed_at timestamptz;

drop index email_outbox_unsent_idx;
create index email_outbox_unsent_idx on email_outbox (created_at)
  where sent_at is null and dropped_at is null;
