import { COLORS } from "../../shared/colors";
import { allDayLate, describeRule, nextFire, normalizeRule, RuleError, type Rule } from "../../shared/schedule";
import { dec, decRow, decRows, enc } from "./crypto";
import { editMessage, esc } from "./telegram";
import { normalizeMoney, parseMoney } from "./money";
import { LIMITS, type Env, type ReminderInput, type ReminderRow, type TgUser, type UserRow } from "./types";

/** Ошибка, текст которой можно показать пользователю */
export class UserError extends Error {}

export async function upsertUser(db: D1Database, u: TgUser, now = Date.now()): Promise<UserRow> {
  await db
    .prepare(
      `INSERT INTO users (id, first_name, username, created_at) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT (id) DO UPDATE SET first_name = excluded.first_name, username = excluded.username, blocked = 0`,
    )
    .bind(u.id, u.first_name, u.username ?? null, now)
    .run();
  return (await getUser(db, u.id))!;
}

export const getUser = (db: D1Database, id: number) => db.prepare(`SELECT * FROM users WHERE id = ?1`).bind(id).first<UserRow>();

export async function logEvent(
  db: D1Database,
  e: { userId: number; reminderId?: number | null; occurrenceId?: number | null; type: string; at: number; data?: unknown },
) {
  await db
    .prepare(`INSERT INTO events (user_id, reminder_id, occurrence_id, type, at, data) VALUES (?1, ?2, ?3, ?4, ?5, ?6)`)
    .bind(e.userId, e.reminderId ?? null, e.occurrenceId ?? null, e.type, e.at, e.data === undefined ? null : JSON.stringify(e.data))
    .run();
}

// ---------- Напоминания ----------

/** Проверяет данные из формы или API. Бросает UserError с понятным текстом. */
export async function validateInput(db: D1Database, userId: number, raw: any): Promise<ReminderInput> {
  const title = String(raw?.title ?? "").trim();
  if (!title) throw new UserError("Напишите, о чём напомнить");
  if (title.length > LIMITS.title) throw new UserError(`Название — не длиннее ${LIMITS.title} символов`);
  const note = String(raw?.note ?? "").trim();
  if (note.length > LIMITS.note) throw new UserError(`Заметка — не длиннее ${LIMITS.note} символов`);

  let rule: Rule;
  try {
    rule = normalizeRule(raw?.rule);
  } catch (e) {
    if (e instanceof RuleError) throw new UserError(e.message);
    throw e;
  }

  let categoryId: number | null = raw?.categoryId == null ? null : Number(raw.categoryId);
  if (categoryId !== null) {
    const own = await db.prepare(`SELECT 1 AS x FROM categories WHERE id = ?1 AND user_id = ?2`).bind(categoryId, userId).first();
    if (!own) categoryId = null;
  }

  let nagEvery: number | null = null;
  let nagMax: number | null = null;
  if (raw?.nagEvery != null) {
    nagEvery = Math.round(Number(raw.nagEvery));
    nagMax = Math.round(Number(raw.nagMax ?? 6));
    if (!(nagEvery >= LIMITS.nagEveryMin && nagEvery <= LIMITS.nagEveryMax)) throw new UserError(`Повтор — раз в ${LIMITS.nagEveryMin}–${LIMITS.nagEveryMax} минут`);
    if (!(nagMax >= 1 && nagMax <= LIMITS.nagMaxMax)) throw new UserError(`Повторов — от 1 до ${LIMITS.nagMaxMax}`);
  }
  // Деньги: undefined — поле не прислали (не трогаем), null — убрать
  const money = raw?.money === undefined ? undefined : normalizeMoney(raw.money);
  return { title, note, categoryId, rule, nagEvery, nagMax, enabled: raw?.enabled !== false, money };
}

/** Создаёт или обновляет напоминание и пересчитывает ближайшее срабатывание. */
export async function saveReminder(env: Env, user: UserRow, input: ReminderInput, id: number | null, now = Date.now()): Promise<number> {
  const next = input.enabled ? nextFire(input.rule, user.tz, now) : null;
  // «Время прошло» — только для нового дела или новой даты. Прошедшее дело можно править
  // (название, категорию и т. п.): оно просто остаётся отработанным.
  // Дело «в течение дня» на сегодня, а утро уже прошло: сообщение не шлём, срабатывание создаём сразу
  const late = input.enabled ? allDayLate(input.rule, user.tz, now) : null;
  if (input.enabled && next === null && late === null && input.rule.type === "once" && !input.rule.week && !input.rule.backlog) {
    const old = id === null ? null : await env.DB.prepare(`SELECT rule FROM reminders WHERE id = ?1 AND user_id = ?2`).bind(id, user.id).first<{ rule: string }>();
    if (!old || !sameRule(JSON.parse(old.rule), input.rule)) throw new UserError("Это время уже прошло");
  }
  // У дела без времени настойчивый режим не нужен: повторять нечего (бэклог, неделя) или незачем (весь день)
  const nag = timeless(input.rule) ? { every: null, max: null } : { every: input.nagEvery, max: input.nagMax };
  const values = [await enc(env, user.id, input.title), await enc(env, user.id, input.note), input.categoryId, JSON.stringify(input.rule), nag.every, nag.max, input.enabled ? 1 : 0, next, now];

  if (id === null) {
    const count = await env.DB.prepare(`SELECT COUNT(*) AS n FROM reminders WHERE user_id = ?1 AND deleted_at IS NULL`).bind(user.id).first<{ n: number }>();
    if ((count?.n ?? 0) >= LIMITS.reminders) throw new UserError(`Не больше ${LIMITS.reminders} напоминаний`);
    const row = await env.DB.prepare(
      // Новые дела скрыты от команды, пока человек сам не откроет их в карточке
      `INSERT INTO reminders (title, note, category_id, rule, nag_every, nag_max, enabled, next_at, updated_at, user_id, created_at, share_hide, money)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?9, 1, ?11) RETURNING id`,
    )
      .bind(...values, user.id, input.money ? await enc(env, user.id, JSON.stringify(input.money)) : null)
      .first<{ id: number }>();
    await logEvent(env.DB, { userId: user.id, reminderId: row!.id, type: "created", at: now });
    if (late !== null) await openAllDay(env.DB, row!.id, user.id, late, now);
    return row!.id;
  }
  const prev = await env.DB.prepare(`SELECT rule FROM reminders WHERE id = ?1 AND user_id = ?2 AND deleted_at IS NULL`).bind(id, user.id).first<{ rule: string }>();
  const res = await env.DB.prepare(
    // Дело только что попало в бэклог — запоминаем когда: в бэклоге оно встанет первым
    `UPDATE reminders SET title = ?1, note = ?2, category_id = ?3, rule = ?4, nag_every = ?5, nag_max = ?6, enabled = ?7, next_at = ?8, updated_at = ?9,
       backlog_at = CASE WHEN ?4 LIKE '%"backlog":true%' AND rule NOT LIKE '%"backlog":true%' THEN ?9 ELSE backlog_at END
     WHERE id = ?10 AND user_id = ?11 AND deleted_at IS NULL`,
  )
    .bind(...values, id, user.id)
    .run();
  if (!res.meta.changes) throw new UserError("Напоминание не найдено");
  if (input.money !== undefined) {
    await env.DB.prepare(`UPDATE reminders SET money = ?1 WHERE id = ?2`).bind(input.money ? await enc(env, user.id, JSON.stringify(input.money)) : null, id).run();
  }
  await logEvent(env.DB, { userId: user.id, reminderId: id, type: "updated", at: now });
  // Расписание поменяли — неотмеченные срабатывания по старому расписанию больше не нужны,
  // иначе в списке дня останется дело, которое уже перенесли (а потом — «пропущенное»)
  if (prev && !sameRule(JSON.parse(prev.rule), input.rule)) {
    await dropOpenOccs(env, id, user.id, input.title);
    // Разовое дело перенесли (на другой день, неделю, в бэклог) — оно не пропущено, а перенесено:
    // отметка «пропущено» со старого дня иначе оставит его в том дне. У повторов отметки — история, не трогаем.
    if ((JSON.parse(prev.rule) as Rule).type === "once" && input.rule.type === "once") {
      await env.DB.prepare(`DELETE FROM occurrences WHERE reminder_id = ?1 AND state = 'missed'`).bind(id).run();
    }
  }
  if (late !== null) await openAllDay(env.DB, id, user.id, late, now);
  return id;
}

/** Дело на неделю отмечено: срабатываний у него нет, поэтому записываем одно — сразу выполненное */
/** since — начало недели дела: прежние отметки (когда дело было обычным) не в счёт */
/** Возвращает id созданного срабатывания (для похвалы); null — уже было отмечено */
export async function markWeekDone(env: Env, userId: number, reminderId: number, since: number, now: number): Promise<number | null> {
  if (await weekDone(env, reminderId, since)) return null;
  const res = await env.DB.prepare(
    `INSERT INTO occurrences (reminder_id, user_id, due_at, state, done_at, created_at) VALUES (?1, ?2, ?3, 'done', ?3, ?3)`,
  )
    .bind(reminderId, userId, now)
    .run();
  const id = Number(res.meta.last_row_id) || null;
  await logEvent(env.DB, { userId, reminderId, occurrenceId: id ?? undefined, type: "done", at: now });
  return id;
}

/** Разовое дело отмечено до своего срабатывания: записываем срабатывание в его же слот, сразу выполненным.
 * Уникальный индекс (reminder_id, due_at) не даст крону создать его снова — напоминание не придёт.
 * Возвращает id срабатывания (для похвалы); null — дело уже сработало или отмечено */
export async function markOnceEarly(env: Env, userId: number, reminderId: number, now: number): Promise<number | null> {
  const r = await env.DB.prepare(`SELECT next_at FROM reminders WHERE id = ?1 AND user_id = ?2 AND enabled = 1 AND deleted_at IS NULL AND rule LIKE '%"type":"once"%'`)
    .bind(reminderId, userId)
    .first<{ next_at: number | null }>();
  if (!r?.next_at) return null;
  const res = await env.DB.prepare(
    `INSERT OR IGNORE INTO occurrences (reminder_id, user_id, due_at, state, done_at, created_at) VALUES (?1, ?2, ?3, 'done', ?4, ?4)`,
  )
    .bind(reminderId, userId, r.next_at, now)
    .run();
  await env.DB.prepare(`UPDATE reminders SET next_at = NULL WHERE id = ?1`).bind(reminderId).run();
  if (!res.meta.changes) return null;
  const id = Number(res.meta.last_row_id) || null;
  await logEvent(env.DB, { userId, reminderId, occurrenceId: id ?? undefined, type: "done", at: now });
  return id;
}

export const weekDone = async (env: Env, reminderId: number, since: number) =>
  !!(await env.DB.prepare(`SELECT 1 FROM occurrences WHERE reminder_id = ?1 AND state = 'done' AND due_at >= ?2 LIMIT 1`).bind(reminderId, since).first());

/** Убрать неотмеченные срабатывания дела; у пришедшего сообщения — снять кнопки */
async function dropOpenOccs(env: Env, reminderId: number, userId: number, title: string) {
  const { results } = await env.DB.prepare(`SELECT id, message_id FROM occurrences WHERE reminder_id = ?1 AND state IN ('pending','active','snoozed')`)
    .bind(reminderId)
    .all<{ id: number; message_id: number | null }>();
  for (const o of results) {
    await env.DB.prepare(`DELETE FROM occurrences WHERE id = ?1`).bind(o.id).run();
    if (o.message_id) await editMessage(env, userId, o.message_id, `🕐 <b>${esc(title)}</b>\n<i>Расписание изменено</i>`);
  }
}

/** Срабатывание дела «в течение дня» без утреннего сообщения: оно сразу ждёт отметки */
export const openAllDay = (db: D1Database, reminderId: number, userId: number, due: number, now: number) =>
  db
    .prepare(`INSERT OR IGNORE INTO occurrences (reminder_id, user_id, due_at, state, fire_at, created_at) VALUES (?1, ?2, ?3, 'active', NULL, ?4)`)
    .bind(reminderId, userId, due, now)
    .run();

export async function setEnabled(env: Env, user: UserRow, id: number, enabled: boolean, now = Date.now()) {
  const r = await getReminder(env, user.id, id);
  if (!r) throw new UserError("Напоминание не найдено");
  const next = enabled ? nextFire(JSON.parse(r.rule), user.tz, now) : null;
  await env.DB.prepare(`UPDATE reminders SET enabled = ?1, next_at = ?2, updated_at = ?3 WHERE id = ?4`).bind(enabled ? 1 : 0, next, now, id).run();
  const late = enabled ? allDayLate(JSON.parse(r.rule), user.tz, now) : null;
  if (late !== null) await openAllDay(env.DB, id, user.id, late, now);
  // Выключили — прекращаем и повторы настойчивого режима (отложенные вручную оставляем)
  if (!enabled) await env.DB.prepare(`UPDATE occurrences SET fire_at = NULL WHERE reminder_id = ?1 AND state = 'active'`).bind(id).run();
  await logEvent(env.DB, { userId: user.id, reminderId: id, type: enabled ? "enabled" : "disabled", at: now });
}

/** Мягкое удаление: срабатывания, которые ещё ждут повтора, тоже закрываются. */
export async function deleteReminder(env: Env, user: UserRow, id: number, now = Date.now()) {
  const r = await getReminder(env, user.id, id);
  const res = await env.DB.prepare(`UPDATE reminders SET deleted_at = ?1, enabled = 0, next_at = NULL WHERE id = ?2 AND user_id = ?3 AND deleted_at IS NULL`)
    .bind(now, id, user.id)
    .run();
  if (!res.meta.changes) throw new UserError("Напоминание не найдено");
  await env.DB.prepare(`UPDATE occurrences SET fire_at = NULL WHERE reminder_id = ?1 AND state IN ('pending','active','snoozed')`).bind(id).run();
  await logEvent(env.DB, { userId: user.id, reminderId: id, type: "deleted", at: now });
  // У пришедших, но не отмеченных напоминаний снимаем кнопки — дела больше нет
  const { results: open } = await env.DB.prepare(
    `SELECT message_id FROM occurrences WHERE reminder_id = ?1 AND state IN ('active','snoozed') AND message_id IS NOT NULL`,
  )
    .bind(id)
    .all<{ message_id: number }>();
  for (const o of open) await editMessage(env, user.id, o.message_id, `🗑 <b>${esc(r?.title ?? "")}</b>\n<i>Удалено</i>`);
}

/** Дело пользователя с расшифрованными названием и заметкой */
/** Дело без времени: на весь день, на неделю или в бэклоге */
export const timeless = (rule: Rule) => !!(rule.allDay || rule.week || rule.backlog);

export const getReminder = async (env: Env, userId: number, id: number) =>
  decRow(env, await env.DB.prepare(`SELECT * FROM reminders WHERE id = ?1 AND user_id = ?2 AND deleted_at IS NULL`).bind(id, userId).first<ReminderRow>(), ["title", "note", "money"], () => userId);

/** Расшифровать название и заметку у строк reminders (нужен user_id в строке или владелец) */
export const decReminders = <R extends { title?: string; note?: string; user_id?: number }>(env: Env, rows: R[], owner?: number) =>
  decRows(env, rows, ["title", "note", "money"] as (keyof R)[], (r) => owner ?? r.user_id!);

/** Пересчитать ближайшие срабатывания, например после смены часового пояса */
export async function recomputeAll(env: Env, user: UserRow, now = Date.now()) {
  const { results } = await env.DB.prepare(`SELECT id, rule FROM reminders WHERE user_id = ?1 AND enabled = 1 AND deleted_at IS NULL`)
    .bind(user.id)
    .all<{ id: number; rule: string }>();
  const stmts = results.map((r) => env.DB.prepare(`UPDATE reminders SET next_at = ?1 WHERE id = ?2`).bind(nextFire(JSON.parse(r.rule), user.tz, now), r.id));
  if (stmts.length) await env.DB.batch(stmts);
}

export function reminderJson(r: ReminderRow) {
  const rule = JSON.parse(r.rule) as Rule;
  return {
    id: r.id,
    title: r.title,
    note: r.note,
    categoryId: r.category_id,
    rule,
    ruleText: describeRule(rule),
    nagEvery: r.nag_every,
    nagMax: r.nag_max,
    enabled: !!r.enabled,
    nextAt: r.next_at,
    money: parseMoney(r.money),
  };
}

// ---------- Категории ----------

export interface CategoryRow {
  id: number;
  name: string;
  color: string;
  position: number;
}

export const listCategories = async (env: Env, userId: number) =>
  decRows(
    env,
    (
      await env.DB.prepare(
        `SELECT c.id, c.name, c.color, c.position,
           (SELECT COUNT(*) FROM reminders r WHERE r.category_id = c.id AND r.deleted_at IS NULL) AS count
         FROM categories c WHERE c.user_id = ?1 ORDER BY c.position, c.id`,
      )
        .bind(userId)
        .all<CategoryRow & { count: number }>()
    ).results,
    ["name"],
    () => userId,
  );

/** Название категории пользователя (расшифрованное) */
export async function getCategory(env: Env, userId: number, id: number) {
  return decRow(
    env,
    await env.DB.prepare(`SELECT id, name, color FROM categories WHERE id = ?1 AND user_id = ?2`).bind(id, userId).first<{ id: number; name: string; color: string }>(),
    ["name"],
    () => userId,
  );
}

/** Удалить категорию; её напоминания остаются без категории. Возвращает, сколько их было. */
export async function deleteCategory(db: D1Database, userId: number, id: number): Promise<number> {
  const res = await db.batch([
    db.prepare(`UPDATE reminders SET category_id = NULL WHERE category_id = ?1 AND user_id = ?2`).bind(id, userId),
    db.prepare(`DELETE FROM categories WHERE id = ?1 AND user_id = ?2`).bind(id, userId),
  ]);
  if (!res[1].meta.changes) throw new UserError("Категория не найдена");
  return res[0].meta.changes ?? 0;
}

/** Одинаковые ли правила повтора (порядок ключей не важен) */
function sameRule(a: unknown, b: unknown): boolean {
  const norm = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(norm) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v as object).filter(([, x]) => x !== undefined).sort(([x], [y]) => x.localeCompare(y)).map(([k, x]) => [k, norm(x)])) : v;
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
}

export function validateCategory(raw: any): { name: string; color: string } {
  const name = String(raw?.name ?? "").trim();
  if (!name) throw new UserError("Напишите название категории");
  if (name.length > LIMITS.categoryName) throw new UserError(`Название — не длиннее ${LIMITS.categoryName} символов`);
  const color = COLORS.includes(raw?.color) ? raw.color : COLORS[0];
  return { name, color };
}
