-- Set when an account is deleted and the row is kept only so comments keep an author.
alter table people add column deleted_at timestamptz;
