import { decRows, decRowsSafe, enc } from "./crypto";
import { colorEmoji } from "../../shared/colors";
import { ALL_DAY_TIME, allDayLate, fmtDateRu, fmtDay, fmtMinutes, fmtWhen, localDay, localMinutes, localToUtc, nextFire, parseTime, type Rule } from "../../shared/schedule";
import { pluralRu } from "../../shared/reading";
import { computeOccMoney, fmtMoney, moneyLine, parseMoney, parseOccMoney } from "./money";
import { logEvent, openAllDay, UserError } from "./db";
import { deleteMessage, editMessage, esc, sendMessage, type Keyboard } from "./telegram";
import { praiseAfterDone } from "./praise";
import { shareButton, shareLine, shareOfRow, type ShareFields } from "./share";
import type { Defer, Env, OccState } from "./types";

/** Срабатывание вместе со всем, что нужно для сообщения */
export interface OccFull extends ShareFields {
  id: number;
  reminder_id: number;
  user_id: number;
  due_at: number;
  state: OccState;
  fire_at: number | null;
  nags: number;
  message_id: number | null;
  title: string;
  note: string;
  nag_every: number | null;
  nag_max: number | null;
  cat_name: string | null;
  cat_color: string | null;
  tz: string;
  blocked: number;
  /** task — обычное дело, measure — «пора сделать замер» */
  kind: string;
  /** JSON правила повтора */
  rule: string;
  /** Состоит ли человек хоть в одной команде — тогда в напоминании видно, что увидит команда */
  in_team: number;
  /** Деньги в деле (JSON Money) и в этом срабатывании (JSON OccMoney) */
  money: string | null;
  omoney: string | null;
}

const ruleOf = (o: Pick<OccFull, "rule">): Rule | null => {
  try {
    return JSON.parse(o.rule) as Rule;
  } catch {
    return null;
  }
};

/** Дело «до отметки»: не сгорает, каждое утро напоминает снова */
/** «· ждёт с 10 декабря · 2 дня» — пометка у дела «до отметки» с прошлых дней */
export const waitsSince = (due: number, now: number, tz: string) => {
  const day = localDay(due, tz);
  const late = localDay(now, tz) - day;
  return ` <i>· ждёт с ${fmtDateRu(day)} · ${late} ${pluralRu(late, ["день", "дня", "дней"])}</i>`;
};
/**
 * В каком дне показывать дело «до отметки»: отмеченное — в дне отметки, неотмеченное — на сегодня
 * (или в своём будущем дне). На исходном дне оно не остаётся.
 */
export const carryDay = (o: { due_at: number; state: string; done_at: number | null }, now: number, tz: string) =>
  o.state === "done" ? localDay(o.done_at ?? o.due_at, tz) : o.state === "missed" ? localDay(o.due_at, tz) : Math.max(localDay(o.due_at, tz), localDay(now, tz));

export const isCarry = (o: Pick<OccFull, "rule">) => !!ruleOf(o)?.carry;

/** Дело «в течение дня» (без времени) */
export const isAllDay = (o: Pick<OccFull, "rule">) => {
  try {
    return !!(JSON.parse(o.rule) as Rule).allDay;
  } catch {
    return false;
  }
};

const OCC_SELECT = `SELECT o.id, o.reminder_id, o.user_id, o.due_at, o.state, o.fire_at, o.nags, o.message_id,
  r.title, r.note, r.nag_every, r.nag_max, r.kind, r.rule, r.share_cat, r.share_title, r.share_hide, r.money, o.money AS omoney,
  c.name AS cat_name, c.color AS cat_color, u.tz, u.blocked,
  EXISTS (SELECT 1 FROM team_members m JOIN teams t ON t.id = m.team_id AND t.deleted_at IS NULL WHERE m.user_id = o.user_id) AS in_team
  FROM occurrences o JOIN reminders r ON r.id = o.reminder_id JOIN users u ON u.id = o.user_id
  LEFT JOIN categories c ON c.id = r.category_id`;

/** Расшифровать название, заметку и категорию у срабатываний */
const decOccs = (env: Env, rows: OccFull[]) => decRows(env, rows, ["title", "note", "cat_name", "money", "omoney"], (o) => o.user_id);
/** Для крона: нечитаемые срабатывания пропускаем, чтобы они не остановили рассылку остальным */
const decOccsSafe = (env: Env, rows: OccFull[]) => decRowsSafe(env, rows, ["title", "note", "cat_name", "money", "omoney"], (o) => o.user_id, "occurrences");

export const getOcc = async (env: Env, id: number) => {
  const o = await env.DB.prepare(`${OCC_SELECT} WHERE o.id = ?1`).bind(id).first<OccFull>();
  if (o) await decOccs(env, [o]);
  return o;
};

// ---------- Тексты и кнопки ----------

function body(o: OccFull): string {
  let text = `<b>${esc(o.title)}</b>`;
  const m = parseMoney(o.money);
  if (m) text += `\n${moneyLine(m, parseOccMoney(o.omoney))}`;
  if (o.note) text += `\n${esc(o.note)}`;
  if (o.cat_name) text += `\n${colorEmoji(o.cat_color)} ${esc(o.cat_name)}`;
  return text;
}

/** Видимость для команды показываем только у обычных дел и только участникам команд */
const showsShare = (o: Pick<OccFull, "kind" | "in_team">) => o.kind === "task" && !!o.in_team;
const catOf = (o: OccFull) => (o.cat_name ? { name: o.cat_name, color: o.cat_color } : null);

/** Строка «👥 Команда увидит: …» (или «видит» — у отмеченного дела) */
/** Что команда увидит об отмеченном деле — для всплывашки, когда само напоминание уже убрано */
export const doneShareToast = (o: OccFull) => (showsShare(o) ? shareLine(o.title, catOf(o), shareOfRow(o), false).replace(/<[^>]+>/g, "") : "");
const teamText = (o: OccFull, will = true) => (showsShare(o) ? `\n${shareLine(o.title, catOf(o), shareOfRow(o), will)}` : "");

/** Первый ряд кнопок — видимость для команды: её видно до «Сделано» */
const teamRow = (o: OccFull): unknown[][] => (showsShare(o) ? [[{ text: shareButton(o.title, catOf(o), shareOfRow(o)), callback_data: `w:${o.id}` }]] : []);

export function reminderText(o: OccFull, nag: number, now = Date.now()): string {
  // Дело «до отметки» напоминает каждое утро — пишем, с какого дня оно ждёт
  const since = isCarry(o) && localDay(o.due_at, o.tz) < localDay(now, o.tz) ? waitsSince(o.due_at, now, o.tz) : "";
  const repeat = since || (nag > 0 && o.nag_max ? ` <i>· повтор ${nag} из ${o.nag_max}</i>` : "");
  if (o.kind === "measure") return `📏${repeat}\n${body(o)}\n<i>Ввести значения можно здесь в чате по одному.</i>`;
  if (o.kind === "read") return `📖${repeat}\n${body(o)}\n<i>Почитали — нажмите «Записать» и пришлите страницу, на которой остановились.</i>`;
  if (isAllDay(o)) return `📌 <i>Сегодня, в течение дня</i>${repeat}\n${body(o)}${teamText(o)}`;
  return `🔔${repeat}\n${body(o)}${teamText(o)}`;
}

/** «На завтра» — только у разового дела «в течение дня»: у повторяющегося переносить нечего */
export const canPostpone = (o: Pick<OccFull, "rule">) => isAllDay(o) && ruleOf(o)?.type === "once" && !isCarry(o);

/** Последняя строка под напоминанием: убрать сообщение из чата, дело остаётся неотмеченным */
const withClose = (o: OccFull, kb: Keyboard): Keyboard => ({
  inline_keyboard: [...kb.inline_keyboard, [{ text: "✖️ Закрыть", callback_data: `q:${o.id}` }]],
});

export const mainKeyboard = (env: Env, o: OccFull): Keyboard => withClose(o, actionKeyboard(o));

const actionKeyboard = (o: OccFull): Keyboard =>
  o.kind === "task" && canPostpone(o)
    ? {
        inline_keyboard: [
          ...teamRow(o),
          [
            { text: "✅ Сделано", callback_data: `d:${o.id}` },
            { text: "➡️ На завтра", callback_data: `n:${o.id}` },
          ],
        ],
      }
    : o.kind === "task" && isAllDay(o)
    ? { inline_keyboard: [...teamRow(o), [{ text: "✅ Сделано", callback_data: `d:${o.id}` }]] }
    : o.kind === "read"
    ? {
        inline_keyboard: [
          [
            { text: "📖 Записать", callback_data: `p:${o.id}` },
            { text: "⏰ Отложить", callback_data: `s:${o.id}` },
          ],
        ],
      }
    : o.kind === "measure"
    ? {
        inline_keyboard: [
          [{ text: "📝 Ввести в чате", callback_data: `m:${o.id}` }],
          [{ text: "⏰ Отложить", callback_data: `s:${o.id}` }],
        ],
      }
    : {
        inline_keyboard: [
          ...teamRow(o),
          [
            { text: "✅ Сделано", callback_data: `d:${o.id}` },
            { text: "⏰ Отложить", callback_data: `s:${o.id}` },
          ],
        ],
      };

export const SNOOZE_OPTIONS = [
  { label: "10 мин", minutes: 10 },
  { label: "30 мин", minutes: 30 },
  { label: "1 час", minutes: 60 },
  { label: "3 часа", minutes: 180 },
  { label: "Завтра", minutes: 1440 },
];

export const snoozeKeyboard = (env: Env, id: number): Keyboard => ({
  inline_keyboard: [
    SNOOZE_OPTIONS.slice(0, 3).map((o) => ({ text: o.label, callback_data: `z:${id}:${o.minutes}` })),
    SNOOZE_OPTIONS.slice(3).map((o) => ({ text: o.label, callback_data: `z:${id}:${o.minutes}` })),
    [{ text: "← Назад", callback_data: `b:${id}` }],
  ],
});

const doneKeyboard = (o: OccFull): Keyboard => ({ inline_keyboard: [...teamRow(o), [{ text: "✅ Сделано", callback_data: `d:${o.id}` }]] });

/** Отложенное напоминание: текст и кнопки */
export const snoozedView = (env: Env, o: OccFull, until: number, now: number): { text: string; keyboard: Keyboard } => ({
  text: `⏰ ${body(o)}${teamText(o)}\n<i>Отложено до ${fmtWhen(until, o.tz, now)}</i>`,
  keyboard: withClose(
    o,
    o.kind === "measure"
      ? { inline_keyboard: [[{ text: "📝 Ввести сейчас", callback_data: `m:${o.id}` }]] }
      : o.kind === "read"
        ? { inline_keyboard: [[{ text: "📖 Записать сейчас", callback_data: `p:${o.id}` }]] }
        : doneKeyboard(o),
  ),
});

const time = (ms: number, tz: string) => fmtMinutes(localMinutes(ms, tz));

/** Под отмеченным денежным делом — поправить сумму */
export const moneyKeyboard = (o: OccFull): Keyboard | undefined =>
  parseMoney(o.money) ? { inline_keyboard: [[{ text: "✏️ Другая сумма", callback_data: `$:${o.id}` }]] } : undefined;

/** Завтра в ALL_DAY_TIME по местному времени */
const nextMorning = (now: number, tz: string) => localToUtc(localDay(now, tz) + 1, parseTime(ALL_DAY_TIME)!, tz);

/** Посчитать сумму этого раза (пересчёт по курсу) и сохранить в срабатывании */
async function fillOccMoney(env: Env, o: OccFull) {
  const m = parseMoney(o.money);
  if (!m?.to) return;
  const om = await computeOccMoney(m);
  if (!om) return;
  const json = JSON.stringify(om);
  o.omoney = json;
  await env.DB.prepare(`UPDATE occurrences SET money = ?1 WHERE id = ?2`).bind(await enc(env, o.user_id, json), o.id).run();
}

/** Записать, сколько заплатили на самом деле, и обновить отмеченное напоминание */
export async function setPaid(env: Env, o: OccFull, paid: number) {
  const m = parseMoney(o.money);
  if (!m) return;
  const om = parseOccMoney(o.omoney) ?? (m.to ? { amount: paid, cur: m.to } : { amount: m.amount, cur: m.cur });
  om.paid = paid;
  const json = JSON.stringify(om);
  o.omoney = json;
  await env.DB.prepare(`UPDATE occurrences SET money = ?1 WHERE id = ?2`).bind(await enc(env, o.user_id, json), o.id).run();
  if (o.message_id) {
    const word = m.dir === "pay" ? "Заплачено" : "Получено";
    await editMessage(env, o.user_id, o.message_id, `✅ ${body(o)}\n<i>${word}: ${fmtMoney(paid, om.cur)}</i>`, moneyKeyboard(o));
  }
}

// ---------- Действия ----------

const OPEN: OccState[] = ["pending", "active", "snoozed"];
const canAct = (o: OccFull, opts: ActOpts) => OPEN.includes(o.state) || (!!opts.late && o.state === "missed");

/**
 * Как обойтись с пришедшим напоминанием после нажатия: remove — убрать его из чата (кнопки в боте:
 * в чате остаётся только экран), иначе — переписать на месте. onPraise — куда показать похвалу,
 * когда самого сообщения уже нет.
 */
export interface ActOpts {
  remove?: boolean;
  /** Можно закрыть и пропущенное срабатывание (просроченное дело из карточки) */
  late?: boolean;
  /** Перенести на этот местный день (по умолчанию — на завтра) */
  day?: number;
  onPraise?: (praise: string) => Promise<unknown>;
}

/** Убрать напоминание из чата; старше 48 часов Telegram не даст — тогда переписываем текстом */
async function dropMessage(env: Env, o: OccFull, fallback: string) {
  if (!o.message_id) return;
  const r = await deleteMessage(env, o.user_id, o.message_id);
  if (!r.ok) await editMessage(env, o.user_id, o.message_id, fallback);
}

/**
 * «✖️ Закрыть»: убрать сообщение из чата, само дело не трогаем — ни состояние, ни повторы.
 * Ссылку на сообщение забываем, чтобы потом не править удалённое.
 */
export async function closeMessage(env: Env, o: OccFull, messageId: number) {
  await dropMessage(env, { ...o, message_id: messageId }, body(o));
  await env.DB.prepare(`UPDATE occurrences SET message_id = NULL WHERE id = ?1 AND message_id = ?2`).bind(o.id, messageId).run();
}

export async function markDone(env: Env, o: OccFull, now = Date.now(), defer?: Defer, opts: ActOpts = {}): Promise<"done" | "already"> {
  if (!canAct(o, opts)) return "already";
  await env.DB.prepare(`UPDATE occurrences SET state = 'done', done_at = ?1, fire_at = NULL WHERE id = ?2`).bind(now, o.id).run();
  await logEvent(env.DB, { userId: o.user_id, reminderId: o.reminder_id, occurrenceId: o.id, type: "done", at: now, data: { delayMin: Math.round((now - o.due_at) / 60000) } });
  // Денежное дело остаётся в чате: под ним «✏️ Другая сумма»
  // Похвала показывается в экране и тогда, когда сообщения-напоминания не было (дело без времени, отмеченное из карточки)
  if (opts.remove && (!o.message_id || !parseMoney(o.money))) {
    const doneText = `✅ ${body(o)}${teamText(o, false)}\n<i>Сделано в ${time(now, o.tz)}</i>`;
    await dropMessage(env, o, doneText);
    if (opts.onPraise) {
      const job = praiseAfterDone(env, o, doneText, now, Math.random(), undefined, opts.onPraise);
      if (defer) defer(job);
      else await job;
    }
    return "done";
  }
  if (o.message_id) {
    const doneText = `✅ ${body(o)}${teamText(o, false)}\n<i>Сделано в ${time(now, o.tz)}</i>`;
    // У денежного дела можно поправить сумму, если заплатили не столько
    const kb = moneyKeyboard(o);
    await editMessage(env, o.user_id, o.message_id, doneText, kb);
    // Похвала ждёт ответа Claude — не задерживаем ради неё ответ на кнопку
    const job = praiseAfterDone(env, o, doneText, now, Math.random(), kb);
    if (defer) defer(job);
    else await job;
  }
  return "done";
}

export async function snooze(env: Env, o: OccFull, until: number, now = Date.now(), opts: ActOpts = {}): Promise<void> {
  if (!OPEN.includes(o.state)) throw new UserError("Это напоминание уже закрыто");
  if (until <= now) throw new UserError("Выберите время в будущем");
  if (until - now > 366 * 86_400_000) throw new UserError("Можно отложить не больше чем на год");
  await env.DB.prepare(`UPDATE occurrences SET state = 'snoozed', fire_at = ?1, nags = 0 WHERE id = ?2`).bind(until, o.id).run();
  await logEvent(env.DB, { userId: o.user_id, reminderId: o.reminder_id, occurrenceId: o.id, type: "snoozed", at: now, data: { until } });
  if (o.message_id) {
    const v = snoozedView(env, o, until, now);
    // Отложенное придёт новым сообщением в своё время — старое можно убрать
    if (opts.remove) await dropMessage(env, o, v.text);
    else await editMessage(env, o.user_id, o.message_id, v.text, v.keyboard);
  }
}

/** Дело «в течение дня» переносится на завтра: меняется дата в правиле, сегодняшнее срабатывание убирается. */
export async function postponeAllDay(env: Env, o: OccFull, now = Date.now(), opts: ActOpts = {}): Promise<string> {
  if (!canAct(o, opts)) throw new UserError("Это напоминание уже закрыто");
  if (!canPostpone(o)) throw new UserError("Перенести на завтра можно только разовое дело без времени");
  const tomorrow = localDay(now, o.tz) + 1;
  const day = opts.day ?? tomorrow;
  const rule: Rule = { ...(JSON.parse(o.rule) as Rule), date: fmtDay(day) };
  const next = nextFire(rule, o.tz, now);
  await env.DB.batch([
    env.DB.prepare(`UPDATE reminders SET rule = ?1, next_at = ?2, enabled = 1, updated_at = ?3 WHERE id = ?4`).bind(JSON.stringify(rule), next, now, o.reminder_id),
    env.DB.prepare(`DELETE FROM occurrences WHERE id = ?1`).bind(o.id),
  ]);
  // Перенесли на сегодня, а утреннее время уже прошло — дело сразу ждёт отметки в списке дня
  const late = allDayLate(rule, o.tz, now);
  if (late !== null) await openAllDay(env.DB, o.reminder_id, o.user_id, late, now);
  await logEvent(env.DB, { userId: o.user_id, reminderId: o.reminder_id, occurrenceId: o.id, type: "postponed", at: now, data: { to: rule.date } });
  const text = `➡️ ${body(o)}\n<i>Перенесено на ${day === tomorrow ? "завтра" : day === tomorrow - 1 ? "сегодня" : fmtDateRu(day)}</i>`;
  if (o.message_id) {
    if (opts.remove) await dropMessage(env, o, text);
    else await editMessage(env, o.user_id, o.message_id, text);
  }
  return text;
}

// ---------- Планировщик (крон раз в минуту) ----------

/** Срабатывания, опоздавшие больше чем на это время (например, сервис лежал), не отправляем. */
const STALE_MS = 30 * 60_000;

/** Создаёт срабатывания для напоминаний, чьё время пришло, и сдвигает next_at на следующее. */
export async function materialize(env: Env, now = Date.now()): Promise<number> {
  const { results } = await env.DB.prepare(
    `SELECT r.id, r.user_id, r.rule, r.next_at, u.tz FROM reminders r JOIN users u ON u.id = r.user_id
     WHERE r.enabled = 1 AND r.deleted_at IS NULL AND r.next_at IS NOT NULL AND r.next_at <= ?1 LIMIT 500`,
  )
    .bind(now)
    .all<{ id: number; user_id: number; rule: string; next_at: number; tz: string }>();

  const stmts: D1PreparedStatement[] = [];
  for (const r of results) {
    const rule = JSON.parse(r.rule) as Rule;
    // Если срабатывание сильно опоздало (сервис лежал), пропускаем его и берём ближайшее не устаревшее.
    let due: number | null = r.next_at;
    if (now - due > STALE_MS) due = nextFire(rule, r.tz, now - STALE_MS - 1);
    if (due !== null && due <= now) {
      stmts.push(
        env.DB.prepare(`INSERT OR IGNORE INTO occurrences (reminder_id, user_id, due_at, fire_at, created_at) VALUES (?1, ?2, ?3, ?3, ?4)`).bind(
          r.id,
          r.user_id,
          due,
          now,
        ),
      );
    }
    const next = due === null ? null : due <= now ? nextFire(rule, r.tz, due) : due;
    stmts.push(env.DB.prepare(`UPDATE reminders SET next_at = ?1 WHERE id = ?2 AND next_at = ?3`).bind(next, r.id, r.next_at));
  }
  if (stmts.length) await env.DB.batch(stmts);
  return results.length;
}

/** Отправляет сообщения: первые, повторы настойчивого режима и отложенные. */
export async function sendDue(env: Env, now = Date.now()): Promise<number> {
  const { results } = await env.DB.prepare(
    `${OCC_SELECT} WHERE o.fire_at IS NOT NULL AND o.fire_at <= ?1 AND o.state IN ('pending','active','snoozed') ORDER BY o.fire_at LIMIT 200`,
  )
    .bind(now)
    .all<OccFull>();

  let sent = 0;
  for (const o of await decOccsSafe(env, results)) {
    // Забираем срабатывание себе: если параллельный запуск крона уже взял его, пропускаем.
    const claim = await env.DB.prepare(`UPDATE occurrences SET fire_at = NULL WHERE id = ?1 AND fire_at = ?2`).bind(o.id, o.fire_at).run();
    if (!claim.meta.changes) continue;
    if (o.blocked) continue;

    const first = o.state === "pending";
    const nag = o.state === "active";
    // Повтор, который опоздал (сервис лежал), уже не к месту — просто прекращаем повторы.
    // Отложенное же отправляем в любом случае: о нём пользователь просил сам.
    if (nag && now - o.fire_at! > STALE_MS) continue;

    if (first) await closeEarlier(env, o, now);
    // Повтор настойчивого режима: старое сообщение убираем, чтобы в чате не копились одинаковые
    if (nag && o.message_id) await deleteMessage(env, o.user_id, o.message_id);

    const nags = nag ? o.nags + 1 : 0;
    // Перевод по курсу: сумму считаем, когда приходит первое напоминание
    if (first && !o.omoney) await fillOccMoney(env, o);
    const res = await sendMessage(env, o.user_id, reminderText(o, nags, now), mainKeyboard(env, o));
    if (!res.ok) {
      if (res.error_code === 403) {
        await env.DB.prepare(`UPDATE users SET blocked = 1 WHERE id = ?1`).bind(o.user_id).run();
      } else {
        // Временный сбой Telegram — попробуем ещё раз через пару минут
        await env.DB.prepare(`UPDATE occurrences SET fire_at = ?1 WHERE id = ?2`).bind(now + 2 * 60_000, o.id).run();
      }
      continue;
    }
    // Настойчивый режим — через nag_every минут; дело «до отметки» — снова завтра утром
    const nextNag = o.nag_every && nags < (o.nag_max ?? 0) ? now + o.nag_every * 60_000 : isCarry(o) ? nextMorning(now, o.tz) : null;
    await env.DB.prepare(`UPDATE occurrences SET state = 'active', message_id = ?1, sends = sends + 1, nags = ?2, fire_at = ?3 WHERE id = ?4`)
      .bind(res.result!.message_id, nags, nextNag, o.id)
      .run();
    await logEvent(env.DB, { userId: o.user_id, reminderId: o.reminder_id, occurrenceId: o.id, type: first ? "sent" : nag ? "nag" : "resent", at: now });
    sent++;
  }
  return sent;
}

/** Пришло новое срабатывание — неотмеченные прошлые того же напоминания считаем пропущенными. */
async function closeEarlier(env: Env, o: OccFull, now: number) {
  // Дело «до отметки» (аренда, долг) не сгорает: прошлый месяц так и ждёт оплаты
  if (isCarry(o)) return;
  const { results } = await env.DB.prepare(`${OCC_SELECT} WHERE o.reminder_id = ?1 AND o.id <> ?2 AND o.state = 'active'`)
    .bind(o.reminder_id, o.id)
    .all<OccFull>();
  for (const old of await decOccsSafe(env, results)) {
    await env.DB.prepare(`UPDATE occurrences SET state = 'missed', fire_at = NULL WHERE id = ?1`).bind(old.id).run();
    await logEvent(env.DB, { userId: old.user_id, reminderId: old.reminder_id, occurrenceId: old.id, type: "missed", at: now });
    if (old.message_id) await editMessage(env, old.user_id, old.message_id, `⏭ ${body(old)}\n<i>Не отмечено, ${fmtWhen(old.due_at, old.tz, now)}</i>`);
  }
}

/** Утреннее сообщение приходит в 9:00, день кончается в полночь — через 15 часов */
const ALL_DAY_LEFT_MS = 15 * 3_600_000;

/** День прошёл, а дело «в течение дня» так и не отметили — считаем пропущенным. */
export async function closeAllDay(env: Env, now = Date.now()): Promise<number> {
  const { results } = await env.DB.prepare(
    `${OCC_SELECT} WHERE o.state IN ('pending','active','snoozed') AND o.due_at <= ?1 AND r.rule LIKE '%"allDay":true%' AND r.rule NOT LIKE '%"carry":true%' LIMIT 100`,
  )
    .bind(now - ALL_DAY_LEFT_MS)
    .all<OccFull>();
  for (const o of await decOccsSafe(env, results)) {
    // Время полуночи у разных поясов и при переходе часов разное — проверяем по местной дате
    if (localDay(o.due_at, o.tz) >= localDay(now, o.tz)) continue;
    await env.DB.prepare(`UPDATE occurrences SET state = 'missed', fire_at = NULL WHERE id = ?1`).bind(o.id).run();
    await logEvent(env.DB, { userId: o.user_id, reminderId: o.reminder_id, occurrenceId: o.id, type: "missed", at: now });
    if (o.message_id) await editMessage(env, o.user_id, o.message_id, `⏭ ${body(o)}\n<i>Не отмечено</i>`);
  }
  return results.length;
}

/** Шаги крона независимы: сбой одного не отменяет остальные */
export async function tick(env: Env, now = Date.now()) {
  const steps = { materialize, sendDue, closeAllDay };
  for (const [name, step] of Object.entries(steps)) {
    try {
      await step(env, now);
    } catch (e) {
      console.error(`tick: ${name} failed`, e);
    }
  }
}
