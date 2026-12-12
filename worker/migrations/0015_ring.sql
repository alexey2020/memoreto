-- Кольцо Pebble Index 01: личная секретная ссылка для вебхука и журнал принятых записей
ALTER TABLE users ADD COLUMN ring_key TEXT;
CREATE UNIQUE INDEX users_ring_key ON users (ring_key) WHERE ring_key IS NOT NULL;
CREATE TABLE ring_deliveries (
  user_id INTEGER NOT NULL,
  -- X-Index-Delivery: одна и та же запись может прийти повторно
  delivery TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (user_id, delivery)
);
CREATE INDEX ring_deliveries_at ON ring_deliveries (user_id, at);
