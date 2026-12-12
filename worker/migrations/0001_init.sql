-- Пользователи бота. id — Telegram id, он же id личного чата с ботом.
CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  first_name TEXT NOT NULL,
  username TEXT,
  tz TEXT NOT NULL DEFAULT 'Europe/Moscow',
  tz_set INTEGER NOT NULL DEFAULT 0,
  -- 1, если пользователь заблокировал бота: тогда не шлём ему сообщения
  blocked INTEGER NOT NULL DEFAULT 0,
  -- Лимит разборов фраз через Claude: сколько за день parse_day (местная дата)
  parse_day TEXT,
  parse_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  color TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX categories_user ON categories(user_id);

-- Напоминания. rule — JSON правила повтора (shared/schedule.ts), next_at — ближайшее срабатывание (мс UTC).
-- Удаление мягкое (deleted_at), чтобы история срабатываний оставалась для будущей статистики.
CREATE TABLE reminders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  rule TEXT NOT NULL,
  -- Настойчивый режим: повторять каждые nag_every минут, не больше nag_max раз. NULL — выключен.
  nag_every INTEGER,
  nag_max INTEGER,
  enabled INTEGER NOT NULL DEFAULT 1,
  next_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX reminders_user ON reminders(user_id);
CREATE INDEX reminders_next ON reminders(next_at);

-- Конкретные срабатывания напоминаний.
-- state: pending — ещё не отправлено, active — отправлено и ждёт ответа, snoozed — отложено,
-- done — сделано, missed — пришло следующее срабатывание, а это так и не отметили.
-- fire_at — когда в следующий раз отправить сообщение (первый раз, повтор или после «Отложить»); NULL — ничего не ждём.
CREATE TABLE occurrences (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reminder_id INTEGER NOT NULL REFERENCES reminders(id),
  user_id INTEGER NOT NULL,
  due_at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  fire_at INTEGER,
  sends INTEGER NOT NULL DEFAULT 0,
  nags INTEGER NOT NULL DEFAULT 0,
  message_id INTEGER,
  done_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE (reminder_id, due_at)
);
CREATE INDEX occurrences_fire ON occurrences(fire_at);
CREATE INDEX occurrences_user_due ON occurrences(user_id, due_at);

-- Журнал всех событий: отправлено, повтор, сделано, отложено, пропущено.
-- Основа для будущих статистики, рутин и групп поддержки.
CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  reminder_id INTEGER,
  occurrence_id INTEGER,
  type TEXT NOT NULL,
  at INTEGER NOT NULL,
  data TEXT
);
CREATE INDEX events_user_at ON events(user_id, at);

-- Напоминания, разобранные из текста и ждущие подтверждения пользователя.
CREATE TABLE drafts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  text TEXT NOT NULL,
  data TEXT NOT NULL,
  -- Сообщение бота с кнопками «Сохранить» / «Отмена»
  message_id INTEGER,
  created_at INTEGER NOT NULL
);
