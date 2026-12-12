-- Своя видимость дела для команды поверх настройки категории.
-- NULL — как у категории; иначе 1/0: показывать название категории / название дела.
ALTER TABLE reminders ADD COLUMN share_cat INTEGER;
ALTER TABLE reminders ADD COLUMN share_title INTEGER;

-- Карточки дел в чате: отдельное сообщение под списком, которое можно закрыть.
-- list_kind: day — список на день (list_arg — местный день), list — /list (list_arg — страница).
-- mode: что карточка ждёт от пользователя — title | note | rule (текстом), cat, del, confirm (кнопками).
CREATE TABLE cards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  reminder_id INTEGER NOT NULL REFERENCES reminders(id),
  message_id INTEGER,
  list_message_id INTEGER,
  list_kind TEXT NOT NULL,
  list_arg INTEGER NOT NULL DEFAULT 0,
  mode TEXT,
  pending TEXT,
  mode_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX cards_user ON cards(user_id, mode_at);
