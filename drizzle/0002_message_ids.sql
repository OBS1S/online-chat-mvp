CREATE TABLE messages_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  chat_id TEXT NOT NULL DEFAULT 'general' REFERENCES chats(id),
  updated_at TEXT
);
--> statement-breakpoint
INSERT INTO messages_new (id, user_id, text, created_at, chat_id, updated_at)
SELECT id, user_id, text, created_at, chat_id, updated_at FROM messages;
--> statement-breakpoint
DROP TABLE messages;
--> statement-breakpoint
ALTER TABLE messages_new RENAME TO messages;
--> statement-breakpoint
CREATE INDEX messages_chat_id ON messages(chat_id, id);