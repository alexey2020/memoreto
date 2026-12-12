import { decRows, enc } from "./crypto";
import { COLORS } from "../../shared/colors";
import { fmtPct, fmtSigned, fmtValue, parseValue, pctChange, trend, type Better, type Point } from "../../shared/metrics";
import { fmtDay, localDay, normalizeRule, parseDate } from "../../shared/schedule";
import { logEvent, saveReminder, UserError } from "./db";
import { getOcc, markDone } from "./notify";
import { editKeyboard, esc, sendMessage, type Keyboard } from "./telegram";
import { LIMITS, type Defer, type Env, type UserRow } from "./types";

export interface MetricRow {
  id: number;
  user_id: number;
  name: string;
  unit: string;
  howto: string;
  color: string;
  goal: number | null;
  better: Better;
  sort: number;
}

export interface MeasurementRow {
  id: number;
  metric_id: number;
  day: string;
  value: number;
}

export const listMetrics = async (env: Env, userId: number) =>
  decRows(
    env,
    (await env.DB.prepare(`SELECT * FROM metrics WHERE user_id = ?1 AND deleted_at IS NULL ORDER BY sort, id`).bind(userId).all<MetricRow>()).results,
    ["name", "unit", "howto"],
    () => userId,
  );

export const listMeasurements = async (db: D1Database, userId: number) =>
  (
    await db
      .prepare(
        `SELECT m.id, m.metric_id, m.day, m.value FROM measurements m JOIN metrics x ON x.id = m.metric_id
         WHERE m.user_id = ?1 AND x.deleted_at IS NULL ORDER BY m.day`,
      )
      .bind(userId)
      .all<MeasurementRow>()
  ).results;

export const metricJson = (m: MetricRow) => ({ id: m.id, name: m.name, unit: m.unit, howto: m.howto, color: m.color, goal: m.goal, better: m.better });

export function validateMetric(raw: any): Omit<MetricRow, "id" | "user_id" | "sort"> {
  const name = String(raw?.name ?? "").trim();
  if (!name) throw new UserError("Нужно название");
  if (name.length > LIMITS.metricName) throw new UserError(`Название — не длиннее ${LIMITS.metricName} символов`);
  const unit = String(raw?.unit ?? "").trim().slice(0, LIMITS.metricUnit);
  const howto = String(raw?.howto ?? "").trim().slice(0, LIMITS.metricHowto);
  const color = COLORS.includes(raw?.color) ? raw.color : COLORS[0];
  const better: Better = raw?.better === "more" ? "more" : "less";
  let goal: number | null = null;
  if (raw?.goal !== null && raw?.goal !== undefined && raw?.goal !== "") {
    goal = typeof raw.goal === "number" ? raw.goal : parseValue(String(raw.goal));
    if (goal === null || !Number.isFinite(goal)) throw new UserError("Цель должна быть числом");
  }
  return { name, unit, howto, color, goal, better };
}

/**
 * Еженедельное напоминание «пора сделать замер» — обычное напоминание вида measure,
 * так его расписание можно менять, откладывать и видеть в календаре.
 * Создаём один раз: если человек его удалил, сами не возвращаем.
 */
export async function ensureMeasureReminder(env: Env, user: UserRow, now = Date.now()) {
  const exists = await env.DB.prepare(`SELECT id FROM reminders WHERE user_id = ?1 AND kind = 'measure' LIMIT 1`).bind(user.id).first();
  if (exists) return;
  const id = await saveReminder(
    env,
    user,
    { title: "Замер показателей", note: "", categoryId: null, rule: normalizeRule({ type: "weekly", days: [7], times: ["11:00"] }), nagEvery: null, nagMax: null, enabled: true },
    null,
    now,
  );
  await env.DB.prepare(`UPDATE reminders SET kind = 'measure' WHERE id = ?1`).bind(id).run();
}

export async function createMetric(env: Env, user: UserRow, raw: any, now = Date.now()): Promise<number> {
  const m = validateMetric(raw);
  const count = await env.DB.prepare(`SELECT COUNT(*) AS n, MAX(sort) AS s FROM metrics WHERE user_id = ?1 AND deleted_at IS NULL`).bind(user.id).first<{ n: number; s: number | null }>();
  if ((count?.n ?? 0) >= LIMITS.metrics) throw new UserError(`Не больше ${LIMITS.metrics} показателей`);
  const row = await env.DB.prepare(
    `INSERT INTO metrics (user_id, name, unit, howto, color, goal, better, sort, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9) RETURNING id`,
  )
    .bind(user.id, await enc(env, user.id, m.name), await enc(env, user.id, m.unit), await enc(env, user.id, m.howto), m.color, m.goal, m.better, (count?.s ?? 0) + 1, now)
    .first<{ id: number }>();
  await ensureMeasureReminder(env, user, now);
  return row!.id;
}

/** Сохраняет значения за день; повторный ввод за тот же день заменяет прежнее. Возвращает, сколько сохранено. */
export async function saveMeasurements(env: Env, userId: number, day: string, values: Record<string, unknown>, now = Date.now()): Promise<number> {
  if (parseDate(day) === null) throw new UserError("Неверная дата");
  const own = new Set((await listMetrics(env, userId)).map((m) => m.id));
  const stmts: D1PreparedStatement[] = [];
  for (const [key, raw] of Object.entries(values ?? {})) {
    const id = Number(key);
    if (!own.has(id)) continue;
    const value = typeof raw === "number" ? raw : parseValue(String(raw ?? ""));
    if (value === null || !Number.isFinite(value)) continue;
    stmts.push(
      env.DB.prepare(
        `INSERT INTO measurements (metric_id, user_id, day, value, created_at) VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT (metric_id, day) DO UPDATE SET value = excluded.value, created_at = excluded.created_at`,
      ).bind(id, userId, day, value, now),
    );
  }
  if (!stmts.length) throw new UserError("Заполните хотя бы одно значение");
  await env.DB.batch(stmts);
  await logEvent(env.DB, { userId, type: "measured", at: now, data: { day, count: stmts.length } });
  return stmts.length;
}

/** Если замер вносили по напоминанию — закрываем это напоминание как сделанное */
export async function closeMeasureOcc(env: Env, userId: number, occId: number | null | undefined, now: number, defer?: Defer) {
  if (!occId) return;
  const occ = await getOcc(env, occId);
  if (occ && occ.user_id === userId && occ.kind === "measure") await markDone(env, occ, now, defer);
}

// ---------- Итог замера ----------

/** Короткий итог по показателям, которые только что внесли: изменение с прошлого раза и за 30 дней */
export async function summaryText(env: Env, userId: number, metricIds: number[]): Promise<string> {
  const metrics = (await listMetrics(env, userId)).filter((m) => metricIds.includes(m.id));
  const all = await listMeasurements(env.DB, userId);
  let better = 0;
  let worse = 0;
  const lines = metrics.map((m) => {
    const pts: Point[] = all.filter((x) => x.metric_id === m.id).map((x) => ({ day: x.day, value: x.value }));
    const t = trend(pts, m.better);
    if (t.good === true) better++;
    if (t.good === false) worse++;
    const unit = m.unit ? ` ${esc(m.unit)}` : "";
    let line = `${t.good === true ? "🟢" : t.good === false ? "🔴" : "⚪"} <b>${esc(m.name)}</b>: ${fmtValue(t.last!.value)}${unit}`;
    if (t.prev) line += ` (${fmtSigned(t.last!.value - t.prev.value)})`;
    if (t.ref && t.delta !== null && t.ref !== t.prev) {
      const p = pctChange(t.ref.value, t.last!.value);
      line += `\n    за ${t.days} дн.: ${fmtSigned(t.delta)}${p !== null ? `, ${fmtPct(p)}` : ""}`;
    }
    return line;
  });
  let head = "📊 <b>Замер записан</b>";
  if (better || worse) head += `\nИдёт в нужную сторону: ${better} из ${better + worse}`;
  return `${head}\n\n${lines.join("\n")}`;
}

// ---------- Ввод в чате по одному ----------

interface Queue {
  ids: number[];
  i: number;
  day: string;
  occ: number | null;
  /** Сообщение с текущим вопросом — у него убираем кнопки, когда идём дальше */
  msg: number | null;
  at: number;
  saved: number[];
}

/** Сессия ввода живёт 3 часа: потом обычный текст снова воспринимается как новое напоминание */
const QUEUE_TTL = 3 * 3600_000;

const readQueue = (user: UserRow, now: number): Queue | null => {
  if (!user.measure_queue) return null;
  try {
    const q = JSON.parse(user.measure_queue) as Queue;
    return now - q.at < QUEUE_TTL ? q : null;
  } catch {
    return null;
  }
};

const writeQueue = (env: Env, userId: number, q: Queue | null) =>
  env.DB.prepare(`UPDATE users SET measure_queue = ?1 WHERE id = ?2`).bind(q ? JSON.stringify(q) : null, userId).run();

const askKeyboard: Keyboard = {
  inline_keyboard: [
    [
      { text: "⏭ Пропустить", callback_data: "mk" },
      { text: "✖️ Закончить", callback_data: "mf" },
    ],
  ],
};

async function ask(env: Env, user: UserRow, q: Queue) {
  const metrics = await listMetrics(env, user.id);
  // Пропускаем показатели, которые успели удалить
  while (q.i < q.ids.length && !metrics.some((m) => m.id === q.ids[q.i])) q.i++;
  if (q.i >= q.ids.length) return finish(env, user, q);
  const m = metrics.find((x) => x.id === q.ids[q.i])!;
  const last = await env.DB.prepare(`SELECT day, value FROM measurements WHERE metric_id = ?1 ORDER BY day DESC LIMIT 1`).bind(m.id).first<{ day: string; value: number }>();
  let text = `📏 <b>${esc(m.name)}</b>${m.unit ? ` · ${esc(m.unit)}` : ""} <i>(${q.i + 1} из ${q.ids.length})</i>`;
  if (m.howto) text += `\nГде посмотреть: ${esc(m.howto)}`;
  if (last) text += `\nВ прошлый раз: ${fmtValue(last.value)} (${last.day.split("-").reverse().join(".")})`;
  text += "\n\nПришлите число.";
  const res = await sendMessage(env, user.id, text, askKeyboard);
  q.msg = res.ok ? res.result!.message_id : null;
  await writeQueue(env, user.id, q);
}

async function dropButtons(env: Env, user: UserRow, q: Queue) {
  if (q.msg) await editKeyboard(env, user.id, q.msg, { inline_keyboard: [] });
}

/** Начать ввод замеров в чате: по напоминанию (occ) или командой /measure */
export async function startMeasure(env: Env, user: UserRow, occ: number | null, now = Date.now()) {
  const metrics = await listMetrics(env, user.id);
  if (!metrics.length) {
    await sendMessage(env, user.id, "Пока нет ни одного показателя. Добавьте их в приложении (/app) — например, «Письма в почте» или «Фото на телефоне».");
    return;
  }
  const old = readQueue(user, now);
  if (old) await dropButtons(env, user, old);
  const q: Queue = { ids: metrics.map((m) => m.id), i: 0, day: fmtDay(localDay(now, user.tz)), occ, msg: null, at: now, saved: [] };
  await ask(env, user, q);
}

async function finish(env: Env, user: UserRow, q: Queue, now = Date.now(), defer?: Defer) {
  await writeQueue(env, user.id, null);
  if (!q.saved.length) {
    await sendMessage(env, user.id, "Хорошо, в этот раз ничего не записываю.");
    return;
  }
  await sendMessage(env, user.id, await summaryText(env, user.id, q.saved));
  await closeMeasureOcc(env, user.id, q.occ, now, defer);
}

/** Текст во время ввода замеров. true — сообщение обработано здесь. */
export async function handleMeasureText(env: Env, user: UserRow, text: string, now = Date.now(), defer?: Defer): Promise<boolean> {
  const q = readQueue(user, now);
  if (!q) return false;
  const value = parseValue(text);
  if (value === null) {
    await sendMessage(env, user.id, "Это не похоже на число. Пришлите число — или нажмите «Пропустить» либо «Закончить».", askKeyboard);
    return true;
  }
  const id = q.ids[q.i];
  await saveMeasurements(env, user.id, q.day, { [id]: value }, now);
  q.saved.push(id);
  q.i++;
  q.at = now;
  await dropButtons(env, user, q);
  if (q.i >= q.ids.length) await finish(env, user, q, now, defer);
  else await ask(env, user, q);
  return true;
}

/** Кнопки «Пропустить» (mk) и «Закончить» (mf) */
export async function handleMeasureButton(env: Env, user: UserRow, action: "mk" | "mf", now = Date.now(), defer?: Defer): Promise<string> {
  const q = readQueue(user, now);
  if (!q) return "Ввод замеров уже закончен";
  await dropButtons(env, user, q);
  if (action === "mf") {
    await finish(env, user, q, now, defer);
    return "Готово";
  }
  q.i++;
  q.at = now;
  if (q.i >= q.ids.length) await finish(env, user, q, now, defer);
  else await ask(env, user, q);
  return "Пропущено";
}
