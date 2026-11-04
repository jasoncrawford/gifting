-- Idempotent: the test setup reruns it.
insert into storage.buckets (id, name, public)
values ('comment-images', 'comment-images', false)
on conflict (id) do update set public = excluded.public;

-- Avatars are public; object names are random, so they can't be guessed.
insert into storage.buckets (id, name, public)
values ('avatars', 'avatars', true)
on conflict (id) do update set public = excluded.public;
