-- A Message-ID is chosen by whoever sends the mail, so it is unique per author: one person can't
-- use up another's by sending it first.
alter table comments drop constraint comments_email_message_id_key;
alter table comments add constraint comments_author_email_message_id_key unique (author_id, email_message_id);

-- Which event a reply address belongs to, kept when its idea is deleted, so a later reply can be
-- answered according to whether the person still takes part. Digest tokens have none.
alter table reply_tokens add column event_id uuid references events (id) on delete set null;
update reply_tokens t set event_id = o.event_id
  from ideas i join occurrences o on o.id = i.occurrence_id
  where i.id = t.idea_id;
