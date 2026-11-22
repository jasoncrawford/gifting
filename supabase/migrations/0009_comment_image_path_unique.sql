-- A stored photo belongs to one comment, so deleting a comment can never remove another's photo.
create unique index comment_images_storage_path_key on comment_images (storage_path);
