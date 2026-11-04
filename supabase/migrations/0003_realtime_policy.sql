-- Each person may receive broadcasts only on their own channel, user:<auth id>.
-- No insert policy, so no client can send. Idempotent: the test setup reruns it.
drop policy if exists "receive own user channel" on realtime.messages;
create policy "receive own user channel" on realtime.messages
  for select to authenticated
  using (realtime.topic() = 'user:' || auth.uid()::text and extension = 'broadcast');
