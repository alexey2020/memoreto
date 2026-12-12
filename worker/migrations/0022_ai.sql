-- Использовать ли ИИ (Claude): 0 — тексты этого человека в Anthropic не уходят
ALTER TABLE users ADD COLUMN ai INTEGER NOT NULL DEFAULT 1;
