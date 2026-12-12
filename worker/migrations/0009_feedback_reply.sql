-- Ответы разработчика на обратную связь и переписка туда-обратно.
-- direction: in — сообщение пользователя разработчику, out — ответ разработчика пользователю.
-- admin_msg — номер сообщения в чате разработчика (копия отзыва или его ответ),
-- user_msg — номер сообщения в чате пользователя (копия ответа),
-- header_msg — строка-заголовок («Обратная связь от …» у разработчика, «Ответ разработчика» у пользователя).
ALTER TABLE feedback ADD COLUMN direction TEXT NOT NULL DEFAULT 'in';
ALTER TABLE feedback ADD COLUMN admin_msg INTEGER;
ALTER TABLE feedback ADD COLUMN user_msg INTEGER;
ALTER TABLE feedback ADD COLUMN header_msg INTEGER;
CREATE INDEX feedback_admin_msg ON feedback(admin_msg);
CREATE INDEX feedback_user_msg ON feedback(user_id, user_msg);
