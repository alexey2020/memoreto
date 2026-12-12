-- Похвала от бота после «Сделано»
-- praise_mode: off | sometimes | always; praise_tone: warm | calm | business
ALTER TABLE users ADD COLUMN praise_mode TEXT NOT NULL DEFAULT 'sometimes';
ALTER TABLE users ADD COLUMN praise_tone TEXT NOT NULL DEFAULT 'warm';
-- Сколько выполнений подряд прошло без похвалы (для режима «иногда»)
ALTER TABLE users ADD COLUMN praise_skip INTEGER NOT NULL DEFAULT 0;
-- Лимит похвал через Claude: сколько за день praise_day (местная дата); сверх лимита — готовые фразы
ALTER TABLE users ADD COLUMN praise_day TEXT;
ALTER TABLE users ADD COLUMN praise_count INTEGER NOT NULL DEFAULT 0;
