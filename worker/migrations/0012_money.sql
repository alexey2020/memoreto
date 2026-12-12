-- Деньги в делах. reminders.money — JSON {dir, amount, cur, to?, min?}: сколько заплатить или получить.
-- occurrences.money — JSON {amount, cur, rate?, base?, min?, paid?}: сумма в этот раз (после пересчёта по курсу)
-- и сколько заплатили на самом деле. Оба поля зашифрованы, как названия.
ALTER TABLE reminders ADD COLUMN money TEXT;
ALTER TABLE occurrences ADD COLUMN money TEXT;
-- Бот ждёт сумму сообщением после «✏️ Другая сумма»: JSON {occ, at}
ALTER TABLE users ADD COLUMN money_pending TEXT;
