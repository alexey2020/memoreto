-- Список покупок. title зашифрован, как и остальные тексты; bought_at — когда отметили купленным
CREATE TABLE shopping (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  title TEXT NOT NULL,
  bought_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX shopping_user ON shopping(user_id);
-- Открыта вкладка «Покупки»: когда её трогали последний раз (пока открыта, текст — это покупки)
ALTER TABLE users ADD COLUMN shop_at INTEGER;
