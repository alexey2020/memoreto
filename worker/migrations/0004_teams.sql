-- Команды: небольшие группы поддержки, где видно выполненные дела друг друга.
-- Вход только по ссылке-приглашению t.me/<бот>?start=team_<invite>.
CREATE TABLE teams (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  owner_id INTEGER NOT NULL REFERENCES users(id),
  invite TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  deleted_at INTEGER
);

-- joined_at: участникам видны дела человека только с момента его вступления
CREATE TABLE team_members (
  team_id INTEGER NOT NULL REFERENCES teams(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (team_id, user_id)
);
CREATE INDEX team_members_user ON team_members(user_id);

-- Что команды видят о выполненных делах категории:
-- hidden — ничего, fact — «дело сделано», category — категорию, full — название дела
ALTER TABLE categories ADD COLUMN share TEXT NOT NULL DEFAULT 'fact';
-- То же для дел без категории
ALTER TABLE users ADD COLUMN share_default TEXT NOT NULL DEFAULT 'fact';
-- Уведомления о реакциях: now — сразу, daily — сводкой вечером, off — не присылать
ALTER TABLE users ADD COLUMN react_notify TEXT NOT NULL DEFAULT 'daily';
-- Местная дата последней вечерней сводки
ALTER TABLE users ADD COLUMN react_digest_day TEXT;

-- Реакции на выполненные дела (events.type = 'done'). notified = 1 — автору уже сообщили.
CREATE TABLE reactions (
  event_id INTEGER NOT NULL REFERENCES events(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  emoji TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  notified INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (event_id, user_id, emoji)
);
CREATE INDEX reactions_notified ON reactions(notified);
