-- A token the browser makes once per draft, so posting the same draft twice (a retry after a lost
-- answer) gives back the first comment instead of a second one.
alter table comments add column client_token uuid;
create unique index comments_author_client_token_key on comments (author_id, client_token) where client_token is not null;
