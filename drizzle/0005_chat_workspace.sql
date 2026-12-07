ALTER TABLE chats ADD COLUMN is_group INTEGER NOT NULL DEFAULT 0;
ALTER TABLE messages ADD COLUMN media_name TEXT;
ALTER TABLE messages ADD COLUMN media_type TEXT;
ALTER TABLE messages ADD COLUMN media_bytes BLOB;
CREATE INDEX messages_with_media ON messages(id) WHERE media_type IS NOT NULL;
CREATE INDEX media_by_author ON messages(user_id) WHERE media_type IS NOT NULL;
CREATE TABLE chat_reads (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  last_id INTEGER NOT NULL,
  PRIMARY KEY (user_id, chat_id)
);
