-- Which page made the idea's last decision, and that page's count for it. A page sends a choice again,
-- with a keepalive request, as it goes away; an older request from the same page that arrives after it
-- must not undo it. Null when the request didn't say (older pages, other callers).
alter table ideas add column decision_page uuid;
alter table ideas add column decision_seq integer;
