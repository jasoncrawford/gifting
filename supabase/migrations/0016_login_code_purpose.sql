-- A short code mailed with each sign-in link, for typing into an app that the link can't open
-- (a home-screen web app on iOS). Its token_hash is the hash of the person's id with the code.
alter table login_tokens drop constraint login_tokens_purpose_check;
alter table login_tokens add constraint login_tokens_purpose_check
  check (purpose in ('email_link', 'sensitive', 'email_change', 'email_code'));
