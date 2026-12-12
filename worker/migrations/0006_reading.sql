-- Трекер чтения: книги и сколько страниц прочитано по дням
CREATE TABLE books (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  title TEXT NOT NULL,
  author TEXT NOT NULL DEFAULT '',
  -- Страницы текста: с какой начинается и какой кончается (без предисловий и примечаний, если так удобнее)
  first_page INTEGER NOT NULL DEFAULT 1,
  last_page INTEGER NOT NULL,
  -- Страница, на которой остановились; first_page − 1 — книга не начата
  pos INTEGER NOT NULL,
  -- reading — читаю, queue — в очереди, done — прочитана
  status TEXT NOT NULL DEFAULT 'reading',
  started_day TEXT,
  finished_day TEXT,
  created_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX books_user ON books(user_id);

-- Прочитано страниц за местный день YYYY-MM-DD
CREATE TABLE reading_log (
  book_id INTEGER NOT NULL REFERENCES books(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  day TEXT NOT NULL,
  pages INTEGER NOT NULL,
  PRIMARY KEY (book_id, day)
);
CREATE INDEX reading_log_user ON reading_log(user_id, day);

-- Цель: страниц в день
ALTER TABLE users ADD COLUMN reading_goal INTEGER NOT NULL DEFAULT 10;
-- Ввод страницы в чате: JSON {bookId, occ, at}
ALTER TABLE users ADD COLUMN read_pending TEXT;
