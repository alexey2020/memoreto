-- Нижняя клавиатура: какая версия кнопок уже отправлена пользователю
ALTER TABLE users ADD COLUMN kb_version INTEGER NOT NULL DEFAULT 0;
-- Режим обратной связи: JSON {at, n, group} — когда последнее сообщение, сколько передано, последний альбом
ALTER TABLE users ADD COLUMN feedback TEXT;

CREATE TABLE feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL,          -- text | voice | photo | video | document | other
  text TEXT,                   -- текст или подпись
  file_id TEXT,
  message_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX feedback_user ON feedback(user_id, created_at);
