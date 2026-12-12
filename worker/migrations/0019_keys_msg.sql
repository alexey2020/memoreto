-- Последнее сообщение «Кнопки на месте» (/keys): новое присылаем — старое убираем
ALTER TABLE users ADD COLUMN keys_msg INTEGER;
