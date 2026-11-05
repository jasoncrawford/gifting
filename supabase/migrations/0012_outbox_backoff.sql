-- A failed send waits before its next attempt, so an outage can't use up a row's attempts.
alter table email_outbox add column next_attempt_at timestamptz;
