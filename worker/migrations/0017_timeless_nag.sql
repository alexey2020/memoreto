-- У дел без времени (весь день, неделя, бэклог) настойчивого режима больше нет
UPDATE reminders SET nag_every = NULL, nag_max = NULL
WHERE nag_every IS NOT NULL AND (rule LIKE '%"allDay":true%' OR rule LIKE '%"week":true%' OR rule LIKE '%"backlog":true%');
