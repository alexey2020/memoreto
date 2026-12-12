-- Замеры: любые числа, которые человек отслеживает во времени
-- (письма в почте, фото на телефоне, вес, прочитанные страницы…)
CREATE TABLE metrics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  unit TEXT NOT NULL DEFAULT '',
  -- Подсказка себе: где посмотреть это число
  howto TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL,
  goal REAL,
  -- less — хорошо, когда число уменьшается; more — когда растёт
  better TEXT NOT NULL DEFAULT 'less',
  sort INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX metrics_user ON metrics(user_id);

-- Одно значение показателя за день (местная дата YYYY-MM-DD); повторный ввод за тот же день заменяет значение
CREATE TABLE measurements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  metric_id INTEGER NOT NULL REFERENCES metrics(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  day TEXT NOT NULL,
  value REAL NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (metric_id, day)
);
CREATE INDEX measurements_user ON measurements(user_id, day);

-- Вид напоминания: task — обычное дело, measure — «пора сделать замер»
ALTER TABLE reminders ADD COLUMN kind TEXT NOT NULL DEFAULT 'task';

-- Ввод замеров в чате по одному: JSON {ids, i, day, occ, msg, at, saved}
ALTER TABLE users ADD COLUMN measure_queue TEXT;

-- Служебные значения бота (например, какая версия списка команд уже отправлена в Telegram)
CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
