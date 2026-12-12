-- Один «экран» в чате: бот меняет одно сообщение (список дня, бэклог, карточку, черновик), а не шлёт новые.
-- screen_msg — номер этого сообщения, screen_at — когда отправлено (удалить можно только 48 часов),
-- last_msg — номер последнего сообщения в чате: если ниже экрана что-то есть, экран присылается заново внизу.
ALTER TABLE users ADD COLUMN screen_msg INTEGER;
ALTER TABLE users ADD COLUMN screen_at INTEGER;
ALTER TABLE users ADD COLUMN last_msg INTEGER;
