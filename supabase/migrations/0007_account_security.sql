-- Passwords are owned by the server, not Supabase Auth: a scrypt hash, never the password.
alter table people add column password_hash text;

-- A pending email change: the new address must prove control by opening the mailed link.
alter table login_tokens add column new_email text;
alter table login_tokens drop constraint login_tokens_purpose_check;
alter table login_tokens add constraint login_tokens_purpose_check
  check (purpose in ('email_link', 'sensitive', 'email_change'));
alter table login_tokens add constraint login_tokens_email_change_has_address
  check ((purpose = 'email_change') = (new_email is not null));
