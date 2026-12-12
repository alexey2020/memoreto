-- Сообщение-диалог под экраном: «⏳ Разбираю…», черновик, вопрос «когда напомнить?».
-- dialog_prev — last_msg до его отправки: когда диалог удалят, экран снова станет последним.
ALTER TABLE users ADD COLUMN dialog_msg INTEGER;
ALTER TABLE users ADD COLUMN dialog_prev INTEGER;
