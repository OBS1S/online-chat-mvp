INSERT INTO chats (id, title, owner_id, created_at)
SELECT 'notes-' || id, 'Заметки', id, created_at FROM users WHERE 1
ON CONFLICT(id) DO NOTHING;
--> statement-breakpoint
UPDATE chats SET title = 'Архив общего чата' WHERE id = 'general';
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN forwarded_from TEXT;
