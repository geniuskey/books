-- Authors may edit their own posts and comments; anonymous comments get the same browser owner key as posts.
ALTER TABLE feedback ADD COLUMN edited_at TEXT;
ALTER TABLE feedback_comments ADD COLUMN edited_at TEXT;
ALTER TABLE feedback_comments ADD COLUMN owner_hash TEXT;
