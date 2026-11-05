-- A link works only while its person still has the address it belongs to, so a link that outlives a
-- merge or an address correction, however it was timed, opens nothing. Lowercased.
alter table login_tokens add column sent_to text;
-- For an email change: the address the person had when they asked. sent_to is then the new address.
alter table login_tokens add column requested_from text;
