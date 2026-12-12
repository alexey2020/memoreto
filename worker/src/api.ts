import { Hono, type Context } from "hono";
import { describeRule, expand, fmtDay, isValidTz, localDay, localMinutes, localToUtc, parseDate, type Rule } from "../../shared/schedule";
import { verifyInitData } from "./auth";
import {
  decReminders,
  deleteReminder,
  getReminder,
  listCategories,
  recomputeAll,
  reminderJson,
  saveReminder,
  deleteCategory,
  setEnabled,
  upsertUser,
  UserError,
  validateCategory,
  validateInput,
} from "./db";
import { byText, decJson, enc } from "./crypto";
import { carryDay, getOcc, isCarry, markDone, snooze } from "./notify";
import { closeMeasureOcc, createMetric, ensureMeasureReminder, listMeasurements, listMetrics, metricJson, saveMeasurements, validateMetric } from "./metrics";
import { setAi } from "./ai";
import { PRAISE_MODES, PRAISE_TONES } from "./praise";
import { bookJson, closeReadOcc, createBook, ensureReadReminder, getBook, listBooks, listLog, setPosition, updateBook, userLog, weeklyPoints } from "./reading";
import { teamsApi } from "./teams";
import { editMessage, esc } from "./telegram";
import { LIMITS, NAG_DEFAULT, type Defer, type Env, type ReminderRow, type TgUser, type UserRow } from "./types";

export type Ctx = { Bindings: Env; Variables: { user: UserRow } };
export const api = new Hono<Ctx>();

api.use("*", async (c, next) => {
  const header = c.req.header("Authorization") ?? "";
  const devId = Number(c.req.header("X-Dev-User"));
  let tgUser: TgUser | null = null;
  if (header.startsWith("tma ")) {
    tgUser = (await verifyInitData(header.slice(4), c.env.BOT_TOKEN))?.user ?? null;
  } else if (c.env.DEV_AUTH === "1" && Number.isInteger(devId) && devId > 0) {
    tgUser = { id: devId, first_name: `Тест ${devId}`, username: `test${devId}` };
  }
  if (!tgUser) return c.json({ error: "Откройте приложение из Telegram" }, 401);
  c.set("user", await upsertUser(c.env.DB, tgUser));
  await next();
});

api.onError((e, c) => {
  if (e instanceof UserError) return c.json({ error: e.message }, 400);
  console.error(JSON.stringify({ msg: "api failed", path: c.req.path, user: (c as any).get("user")?.id ?? null, error: String(e), stack: (e as Error)?.stack }));
  return c.json({ error: "Что-то пошло не так. Попробуйте ещё раз." }, 500);
});

const idParam = (c: Context<Ctx>) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id) || id <= 0) throw new UserError("Неверный адрес");
  return id;
};

// Команды, лента и приватность — в teams.ts
api.route("/", teamsApi);

// ---------- Профиль ----------

api.get("/me", async (c) => {
  const u = c.get("user");
  return c.json({
    user: { id: u.id, name: u.first_name },
    tz: u.tz,
    tzSet: !!u.tz_set,
    categories: await listCategories(c.env, u.id),
    nagDefault: NAG_DEFAULT,
    ai: !!u.ai,
    praise: { mode: u.praise_mode, tone: u.praise_tone },
    reactNotify: u.react_notify,
    limits: { title: LIMITS.title, note: LIMITS.note },
  });
});

/** auto=true — пояс определило приложение по устройству: применяем, только если пользователь его ещё не выбирал */
api.put("/me/tz", async (c) => {
  const u = c.get("user");
  const body = await c.req.json<{ tz?: string; auto?: boolean }>();
  const tz = String(body.tz ?? "");
  if (!isValidTz(tz)) throw new UserError("Неизвестный часовой пояс");
  if (body.auto && u.tz_set) return c.json({ tz: u.tz });
  await c.env.DB.prepare(`UPDATE users SET tz = ?1, tz_set = 1 WHERE id = ?2`).bind(tz, u.id).run();
  await recomputeAll(c.env, { ...u, tz });
  return c.json({ tz });
});

/** waitUntil текущего запроса, если он есть (в тестах его нет — тогда работа выполняется сразу) */
export function deferOf(c: { executionCtx: { waitUntil(p: Promise<unknown>): void } }): Defer | undefined {
  try {
    const ctx = c.executionCtx;
    return (p) => ctx.waitUntil(p);
  } catch {
    return undefined;
  }
}

/** Использовать ли ИИ */
api.put("/me/ai", async (c) => {
  const { on } = await c.req.json<{ on?: boolean }>();
  if (typeof on !== "boolean") throw new UserError("Неверная настройка");
  await setAi(c.env, c.get("user").id, on);
  return c.json({ ai: on });
});

/** Похвала от бота после «Сделано»: как часто и каким тоном */
api.put("/me/praise", async (c) => {
  const u = c.get("user");
  const body = await c.req.json<{ mode?: string; tone?: string }>();
  const mode = String(body.mode ?? u.praise_mode);
  const tone = String(body.tone ?? u.praise_tone);
  if (!(PRAISE_MODES as readonly string[]).includes(mode)) throw new UserError("Неизвестный режим похвалы");
  if (!(PRAISE_TONES as readonly string[]).includes(tone)) throw new UserError("Неизвестный тон похвалы");
  await c.env.DB.prepare(`UPDATE users SET praise_mode = ?1, praise_tone = ?2, praise_skip = 0 WHERE id = ?3`).bind(mode, tone, u.id).run();
  return c.json({ mode, tone });
});

// ---------- Напоминания ----------

api.get("/reminders", async (c) => {
  const { results } = await c.env.DB.prepare(`SELECT * FROM reminders WHERE user_id = ?1 AND deleted_at IS NULL`)
    .bind(c.get("user").id)
    .all<ReminderRow>();
  // Названия зашифрованы — сортируем после расшифровки
  await decReminders(c.env, results);
  results.sort((a, b) => byText(a.title, b.title));
  return c.json({ reminders: results.map(reminderJson) });
});

api.get("/reminders/:id", async (c) => {
  const r = await getReminder(c.env, c.get("user").id, idParam(c));
  if (!r) return c.json({ error: "Напоминание не найдено" }, 404);
  return c.json(reminderJson(r));
});

api.post("/reminders", async (c) => {
  const u = c.get("user");
  const body = await c.req.json();
  const id = await saveReminder(c.env, u, await validateInput(c.env.DB, u.id, body), null);
  // Сохранили из формы, открытой кнопкой «Изменить» под разобранной фразой — закрываем черновик в чате
  if (body?.draftId) await closeDraft(c.env, u, Number(body.draftId));
  return c.json({ id });
});

api.put("/reminders/:id", async (c) => {
  const u = c.get("user");
  const id = await saveReminder(c.env, u, await validateInput(c.env.DB, u.id, await c.req.json()), idParam(c));
  return c.json({ id });
});

api.patch("/reminders/:id", async (c) => {
  const body = await c.req.json<{ enabled?: boolean }>();
  if (typeof body.enabled !== "boolean") throw new UserError("Нечего менять");
  await setEnabled(c.env, c.get("user"), idParam(c), body.enabled);
  return c.json({ ok: true });
});

api.delete("/reminders/:id", async (c) => {
  await deleteReminder(c.env, c.get("user"), idParam(c));
  return c.json({ ok: true });
});

/** Описание правила для предпросмотра в форме */
api.post("/rule/describe", async (c) => {
  const { rule } = await c.req.json<{ rule: Rule }>();
  return c.json({ text: describeRule(rule) });
});

// ---------- Календарь ----------

/** Срабатывания за местные дни [from, to): прошедшие — из истории, будущие — по правилам */
api.get("/calendar", async (c) => {
  const u = c.get("user");
  const fromDay = parseDate(c.req.query("from"));
  const toDay = parseDate(c.req.query("to"));
  if (fromDay === null || toDay === null || toDay <= fromDay || toDay - fromDay > 62) throw new UserError("Неверный период");
  const from = localToUtc(fromDay, 0, u.tz);
  const to = localToUtc(toDay, 0, u.tz);
  const now = Date.now();

  const { results: occs } = await c.env.DB.prepare(
    `SELECT o.reminder_id, o.due_at, o.state, o.done_at, r.title, r.category_id, r.rule FROM occurrences o JOIN reminders r ON r.id = o.reminder_id
     WHERE o.user_id = ?1 AND ((o.due_at >= ?2 AND o.due_at < ?3)
       OR (r.rule LIKE '%"carry":true%' AND ((?4 = 1 AND o.due_at < ?2 AND o.state IN ('pending','active','snoozed')) OR (o.state = 'done' AND o.done_at >= ?2 AND o.done_at < ?3)))) ORDER BY o.due_at LIMIT 3000`,
  )
    .bind(u.id, from, to, from <= now && now < to ? 1 : 0)
    .all<{ reminder_id: number; due_at: number; state: string; done_at: number | null; title: string; category_id: number | null; rule: string }>();
  await decReminders(c.env, occs, u.id);
  const allDay = (rule: string) => { const r = JSON.parse(rule); return !!(r.allDay || r.week); };
  // Дело «до отметки» — не в исходном дне, а на сегодня или в дне отметки, как в списке дня в чате
  const shownAt = (o: (typeof occs)[number]) => {
    if (!isCarry(o)) return o.due_at;
    const day = carryDay(o, now, u.tz);
    return day === localDay(o.due_at, u.tz) ? o.due_at : localToUtc(day, localMinutes(o.due_at, u.tz), u.tz);
  };
  const items = occs
    .map((o) => ({ reminderId: o.reminder_id, title: o.title, categoryId: o.category_id, at: shownAt(o), state: o.state, allDay: allDay(o.rule) }))
    .filter((i) => i.at >= from && i.at < to);
  const seen = new Set(occs.map((o) => `${o.reminder_id}:${o.due_at}`));

  if (to > now) {
    const { results: rems } = await c.env.DB.prepare(`SELECT * FROM reminders WHERE user_id = ?1 AND enabled = 1 AND deleted_at IS NULL`)
      .bind(u.id)
      .all<ReminderRow>();
    await decReminders(c.env, rems);
    for (const r of rems) {
      const whole = allDay(r.rule);
      // Дело без времени видно весь свой день, даже после утреннего сообщения
      for (const at of expand(JSON.parse(r.rule), u.tz, whole ? from : Math.max(from, now), to, 1000)) {
        if (!seen.has(`${r.id}:${at}`)) items.push({ reminderId: r.id, title: r.title, categoryId: r.category_id, at, state: "planned", allDay: whole });
      }
    }
  }
  items.sort((a, b) => a.at - b.at);
  return c.json({ items });
});

// ---------- Категории ----------

api.post("/categories", async (c) => {
  const u = c.get("user");
  const { name, color } = validateCategory(await c.req.json());
  const count = await c.env.DB.prepare(`SELECT COUNT(*) AS n, COALESCE(MAX(position), 0) AS p FROM categories WHERE user_id = ?1`).bind(u.id).first<{ n: number; p: number }>();
  if ((count?.n ?? 0) >= LIMITS.categories) throw new UserError(`Не больше ${LIMITS.categories} категорий`);
  const row = await c.env.DB.prepare(`INSERT INTO categories (user_id, name, color, position, created_at) VALUES (?1, ?2, ?3, ?4, ?5) RETURNING id`)
    .bind(u.id, await enc(c.env, u.id, name), color, (count?.p ?? 0) + 1, Date.now())
    .first<{ id: number }>();
  return c.json({ id: row!.id });
});

api.put("/categories/:id", async (c) => {
  const { name, color } = validateCategory(await c.req.json());
  const res = await c.env.DB.prepare(`UPDATE categories SET name = ?1, color = ?2 WHERE id = ?3 AND user_id = ?4`)
    .bind(await enc(c.env, c.get("user").id, name), color, idParam(c), c.get("user").id)
    .run();
  if (!res.meta.changes) throw new UserError("Категория не найдена");
  return c.json({ ok: true });
});

/** Напоминания из удалённой категории остаются, просто без категории */
api.delete("/categories/:id", async (c) => {
  const u = c.get("user");
  const id = idParam(c);
  const released = await deleteCategory(c.env.DB, u.id, id);
  return c.json({ ok: true, released });
});

// ---------- Срабатывания (экран «Отложить на своё время») ----------

async function ownOcc(c: Context<Ctx>) {
  const o = await getOcc(c.env, idParam(c));
  if (!o || o.user_id !== c.get("user").id) throw new UserError("Напоминание не найдено");
  return o;
}

api.get("/occurrences/:id", async (c) => {
  const o = await ownOcc(c);
  return c.json({ id: o.id, title: o.title, dueAt: o.due_at, state: o.state, fireAt: o.fire_at });
});

api.post("/occurrences/:id/snooze", async (c) => {
  const o = await ownOcc(c);
  const { until } = await c.req.json<{ until: number }>();
  await snooze(c.env, o, Math.floor(Number(until) / 60_000) * 60_000);
  return c.json({ ok: true });
});

api.post("/occurrences/:id/done", async (c) => {
  await markDone(c.env, await ownOcc(c), Date.now(), deferOf(c));
  return c.json({ ok: true });
});

// ---------- Замеры ----------

api.get("/metrics", async (c) => {
  const u = c.get("user");
  const metrics = await listMetrics(c.env, u.id);
  // Показатели могли появиться без приложения (перенос данных) — тогда заводим и напоминание о замере
  if (metrics.length) await ensureMeasureReminder(c.env, u);
  const points = await listMeasurements(c.env.DB, u.id);
  const today = fmtDay(localDay(Date.now(), u.tz));
  const out = {
    metrics: metrics.map((m) => ({ ...metricJson(m), auto: false })),
    points: points.map((p) => ({ id: p.id, metricId: p.metric_id, day: p.day, value: p.value })),
    today,
  };
  // Чтение — показатель, который считается сам: страницы за скользящие 7 дней
  const reading = weeklyPoints(await userLog(c.env.DB, u.id), today);
  if (reading.length) {
    out.metrics.push({ id: READING_METRIC, name: "Чтение", unit: "стр. за неделю", howto: "Считается само из трекера чтения", color: "#46a758", goal: u.reading_goal * 7, better: "more", auto: true });
    out.points.push(...reading.map((p, i) => ({ id: -1 - i, metricId: READING_METRIC, day: p.day, value: p.value })));
  }
  return c.json(out);
});

api.post("/metrics", async (c) => {
  const id = await createMetric(c.env, c.get("user"), await c.req.json());
  return c.json({ id });
});

api.put("/metrics/:id", async (c) => {
  const m = validateMetric(await c.req.json());
  const res = await c.env.DB.prepare(
    `UPDATE metrics SET name = ?1, unit = ?2, howto = ?3, color = ?4, goal = ?5, better = ?6 WHERE id = ?7 AND user_id = ?8 AND deleted_at IS NULL`,
  )
    .bind(await enc(c.env, c.get("user").id, m.name), await enc(c.env, c.get("user").id, m.unit), await enc(c.env, c.get("user").id, m.howto), m.color, m.goal, m.better, idParam(c), c.get("user").id)
    .run();
  if (!res.meta.changes) return c.json({ error: "Показатель не найден" }, 404);
  return c.json({ ok: true });
});

/** Мягкое удаление: история остаётся в базе, но больше не показывается */
api.delete("/metrics/:id", async (c) => {
  await c.env.DB.prepare(`UPDATE metrics SET deleted_at = ?1 WHERE id = ?2 AND user_id = ?3`).bind(Date.now(), idParam(c), c.get("user").id).run();
  return c.json({ ok: true });
});

/** Замер за день: {day, values: {metricId: число}, occ?} — occ закрывает напоминание о замере */
api.post("/measurements", async (c) => {
  const u = c.get("user");
  const body = await c.req.json<{ day?: string; values?: Record<string, unknown>; occ?: number }>();
  const day = String(body.day ?? "");
  if (day > fmtDay(localDay(Date.now(), u.tz))) throw new UserError("Замер не может быть из будущего");
  const saved = await saveMeasurements(c.env, u.id, day, body.values ?? {});
  await closeMeasureOcc(c.env, u.id, Number(body.occ) || null, Date.now(), deferOf(c));
  return c.json({ saved });
});

api.delete("/measurements/:id", async (c) => {
  await c.env.DB.prepare(`DELETE FROM measurements WHERE id = ?1 AND user_id = ?2`).bind(idParam(c), c.get("user").id).run();
  return c.json({ ok: true });
});

// ---------- Чтение ----------

/** id показателя «Чтение» в Замерах: его нет в базе, он считается из журнала чтения */
const READING_METRIC = -1;

api.get("/reading", async (c) => {
  const u = c.get("user");
  const [books, log] = await Promise.all([listBooks(c.env, u.id), listLog(c.env.DB, u.id)]);
  // Книги могли появиться без приложения (перенос данных) — тогда заводим и напоминание «Почитать»
  if (books.some((b) => b.status !== "done")) await ensureReadReminder(c.env, u);
  return c.json({
    books: books.map(bookJson),
    log: log.map((l) => ({ bookId: l.book_id, day: l.day, pages: l.pages })),
    goal: u.reading_goal,
    today: fmtDay(localDay(Date.now(), u.tz)),
  });
});

api.put("/reading/goal", async (c) => {
  const { goal } = await c.req.json<{ goal?: number }>();
  const g = Math.round(Number(goal));
  if (!(g >= 1 && g <= 1000)) throw new UserError("Цель — от 1 до 1000 страниц в день");
  await c.env.DB.prepare(`UPDATE users SET reading_goal = ?1 WHERE id = ?2`).bind(g, c.get("user").id).run();
  return c.json({ goal: g });
});

api.post("/books", async (c) => {
  const id = await createBook(c.env, c.get("user"), await c.req.json());
  return c.json({ id });
});

api.put("/books/:id", async (c) => {
  await updateBook(c.env, c.get("user"), idParam(c), await c.req.json());
  return c.json({ ok: true });
});

api.delete("/books/:id", async (c) => {
  await c.env.DB.prepare(`UPDATE books SET deleted_at = ?1 WHERE id = ?2 AND user_id = ?3`).bind(Date.now(), idParam(c), c.get("user").id).run();
  return c.json({ ok: true });
});

/** Остановились на странице: {page, occ?} — occ закрывает напоминание «Почитать» */
api.post("/books/:id/position", async (c) => {
  const u = c.get("user");
  const book = await getBook(c.env, u.id, idParam(c));
  if (!book) return c.json({ error: "Книга не найдена" }, 404);
  const body = await c.req.json<{ page?: number; occ?: number }>();
  const page = Number(body.page);
  if (!Number.isInteger(page) || page < 0) throw new UserError("Номер страницы — целое число");
  const res = await setPosition(c.env, u, book, page);
  if (res.delta > 0 || res.finished) await closeReadOcc(c.env, u.id, Number(body.occ) || null, Date.now(), deferOf(c));
  return c.json({ delta: res.delta, finished: res.finished, book: bookJson(res.book) });
});

// ---------- Черновики из фраз ----------

api.get("/drafts/:id", async (c) => {
  const row = await c.env.DB.prepare(`SELECT data FROM drafts WHERE id = ?1 AND user_id = ?2`).bind(idParam(c), c.get("user").id).first<{ data: string }>();
  if (!row) return c.json({ error: "Черновик не найден — возможно, он уже сохранён" }, 404);
  return c.json(await decJson(c.env, c.get("user").id, row.data));
});

async function closeDraft(env: Env, u: UserRow, id: number) {
  const row = await env.DB.prepare(`SELECT data, message_id FROM drafts WHERE id = ?1 AND user_id = ?2`).bind(id, u.id).first<{ data: string; message_id: number | null }>();
  if (!row) return;
  await env.DB.prepare(`DELETE FROM drafts WHERE id = ?1`).bind(id).run();
  if (row.message_id) await editMessage(env, u.id, row.message_id, `✅ <b>${esc((await decJson<{ title?: string }>(env, u.id, row.data))?.title ?? "")}</b>\n<i>Сохранено в приложении</i>`);
}
