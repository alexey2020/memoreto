-- Видимость для команды теперь задаётся только у каждого дела (кнопка в карточке).
-- Делам без своей настройки записываем видимость, которая у них сейчас была по категории,
-- чтобы для команды ничего не изменилось. Колонки categories.share и users.share_default больше не используются.
UPDATE reminders SET
  share_hide = CASE
    WHEN share_cat IS NOT NULL OR share_title IS NOT NULL THEN 0
    WHEN (SELECT COALESCE(c.share, u.share_default) FROM users u LEFT JOIN categories c ON c.id = reminders.category_id WHERE u.id = reminders.user_id) = 'hidden' THEN 1
    ELSE 0 END,
  share_cat = COALESCE(share_cat, CASE
    WHEN category_id IS NOT NULL AND (SELECT COALESCE(c.share, u.share_default) FROM users u LEFT JOIN categories c ON c.id = reminders.category_id WHERE u.id = reminders.user_id) IN ('category', 'full') THEN 1
    ELSE 0 END),
  share_title = COALESCE(share_title, CASE
    WHEN (SELECT COALESCE(c.share, u.share_default) FROM users u LEFT JOIN categories c ON c.id = reminders.category_id WHERE u.id = reminders.user_id) = 'full' THEN 1
    ELSE 0 END)
WHERE share_hide IS NULL;
