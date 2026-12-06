-- When the person last chose their own photo (or chose none). Until then, anyone on an event with
-- them can set it. People who signed in and already have a photo keep it as theirs.
alter table people add column photo_chosen_at timestamptz;
update people set photo_chosen_at = updated_at where auth_user_id is not null and photo_path is not null;
