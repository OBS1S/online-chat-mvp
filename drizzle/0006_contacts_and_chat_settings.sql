CREATE TABLE contacts (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  alias TEXT NOT NULL DEFAULT '',
  saved INTEGER NOT NULL DEFAULT 1,
  blocked INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, target_id),
  CHECK (user_id <> target_id)
);
CREATE TABLE direct_pairs (
  first_id INTEGER NOT NULL REFERENCES users(id),
  second_id INTEGER NOT NULL REFERENCES users(id),
  chat_id TEXT NOT NULL UNIQUE REFERENCES chats(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  PRIMARY KEY (first_id, second_id),
  CHECK (first_id < second_id)
);
CREATE TABLE room_preferences (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  muted INTEGER NOT NULL DEFAULT 0,
  favorite INTEGER NOT NULL DEFAULT 0,
  theme TEXT NOT NULL DEFAULT 'graphite',
  cleared_id INTEGER NOT NULL DEFAULT 0,
  hidden INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, chat_id)
);
