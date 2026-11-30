ALTER TABLE users ADD COLUMN personal_mode INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
UPDATE chats SET title = 'Заметки' WHERE id = 'general';
