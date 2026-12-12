-- Уточнение при разборе фраз: если бот задал вопрос («Во сколько напомнить?»),
-- он помнит исходное сообщение и разбирает ответ вместе с ним. JSON {text, question, at}
ALTER TABLE users ADD COLUMN parse_pending TEXT;
