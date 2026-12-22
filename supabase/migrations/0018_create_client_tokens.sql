-- A token the browser makes once per draft of a new event or idea, so sending the same draft twice (a
-- retry after a lost answer) gives back the first event or idea instead of a second one, and sends no
-- second invitation. As for comments (0010).
alter table events add column client_token uuid;
create unique index events_creator_client_token_key on events (creator_id, client_token) where client_token is not null;
alter table ideas add column client_token uuid;
create unique index ideas_suggested_by_client_token_key on ideas (suggested_by, client_token) where client_token is not null;
