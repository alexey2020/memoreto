-- Сообщения, которые уходят из чата вместе с диалогом: фраза человека и «⏳ Разбираю…» (JSON-массив номеров)
ALTER TABLE users ADD COLUMN dialog_extra TEXT;
