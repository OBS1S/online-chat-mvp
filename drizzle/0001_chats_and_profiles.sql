CREATE TABLE chats (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  owner_id INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL
);
--> statement-breakpoint
INSERT INTO chats (id, title, created_at) VALUES ('general', 'Общий чат', '1970-01-01T00:00:00.000Z');
--> statement-breakpoint
CREATE TABLE chat_members (
  chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  PRIMARY KEY (chat_id, user_id)
);
--> statement-breakpoint
ALTER TABLE users ADD COLUMN avatar TEXT;
--> statement-breakpoint
ALTER TABLE users ADD COLUMN invite_code TEXT;
--> statement-breakpoint
CREATE UNIQUE INDEX users_invite_code ON users(invite_code);
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN chat_id TEXT NOT NULL DEFAULT 'general';
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN updated_at TEXT;
--> statement-breakpoint
CREATE INDEX messages_chat_id ON messages(chat_id, id);
--> statement-breakpoint
CREATE INDEX chat_members_user ON chat_members(user_id, chat_id);
--> statement-breakpoint
CREATE TABLE auth_attempts (
  key TEXT PRIMARY KEY NOT NULL,
  window_start INTEGER NOT NULL,
  attempts INTEGER NOT NULL
);