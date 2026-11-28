-- Google account subject of a signed-in author. Never returned by public APIs.
ALTER TABLE feedback ADD COLUMN author_sub TEXT;
ALTER TABLE feedback_comments ADD COLUMN author_sub TEXT;
CREATE INDEX feedback_author_created ON feedback(author_sub, created_at DESC, id DESC);
