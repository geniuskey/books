-- Likes on comments of public posts, one per browser visitor ID like feedback_likes.
CREATE TABLE feedback_comment_likes (
  comment_id TEXT NOT NULL REFERENCES feedback_comments(id) ON DELETE CASCADE,
  visitor_id TEXT NOT NULL,
  PRIMARY KEY (comment_id, visitor_id)
);
