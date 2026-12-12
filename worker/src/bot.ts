import { colorEmoji } from "../../shared/colors";
import { dayParts, describeRule, expand, weekStart, fmtDateRu, fmtDay, fmtMinutes, fmtNext, fmtWhen, isValidTz, localDay, localMinutes, localToUtc, parseDate, type Rule } from "../../shared/schedule";
import { dec, decJson, decRows, enc, encJson } from "./crypto";
import { askDeleteMe, handleDeleteMeButton, privacyText } from "./privacy";
import { getReminder, getUser, recomputeAll, saveReminder, upsertUser, UserError } from "./db";
import { importFile, isImportFile } from "./import";
import { rotateRing, showRing } from "./ring";
import { beginDialog, closeDialog, noteIncoming, screenId, showDialog, showScreen, showThinking, tidy, withNotice } from "./screen";
import { BACKLOG_MAX, backlogItem, backlogLines, categorize, insertBacklog, isBacklogItem, looksLikeList, pickCategory, sortableCategories, sortBacklog } from "./backlog";
import { backlogView, clearCardInput, dayView, handleCardButton, handleCardText, openCard } from "./cards";
import { fmtMoney, moneyLine, moneyShort, parseAmount, parseMoney, parseOccMoney } from "./money";
import { BTN_BACKLOG, BTN_FEEDBACK, BTN_SHOP, BTN_TODAY, feedbackState, handleAdminReply, handleReplyToAnswer, isAdmin, isBacklogButton, isFeedbackButton, isShopButton, isTodayButton, markKeyboard, relayFeedback, replyKeyboard, startFeedback, stopFeedback, type IncomingMessage } from "./feedback";
import { handleMeasureButton, handleMeasureText, startMeasure } from "./metrics";
import { handleReadButton, handleReadText, startReading } from "./reading";
import { carryDay, closeMessage, doneShareToast, getOcc, isCarry, waitsSince, mainKeyboard, markDone, postponeAllDay, reminderText, setPaid, snooze, snoozedView, snoozeKeyboard } from "./notify";
import { addToShop, handleShopButton, hasShopPrefix, leaveShop, openShop, shopOpen } from "./shopping";
import { estimateMark, estimateTotal } from "./estimate";
import { nextShare, saveShare, shareOfRow, shareToast } from "./share";
import { aiOn } from "./ai";
import { statsText } from "./stats";
import { parseOffline } from "./offline";
import { MAX_ITEMS, parseReminder, titleFromText, type ParseContext, type ParsedItem } from "./parse";
import { inviteText, joinTeam, memberCount, teamByInvite } from "./teams";
import { appButton, deleteMessage, editKeyboard, editMessage, esc, sendMessage, tg, type Keyboard } from "./telegram";
import { confirmView, handleCategoryButton, handleListButton, handleSettingsButton, knownFor, listView, readFromText, runAction, settingsView, toActionDraft, type ActionDraft } from "./chat";
import { LIMITS, NAG_DEFAULT, type Defer, type Env, type TgUser, type UserRow } from "./types";

export interface Update {
  update_id?: number;
  message?: IncomingMessage & { chat: { id: number; type: string }; from?: TgUser };
  callback_query?: { id: string; from: TgUser; data?: string; message?: { message_id: number; chat: { id: number } } };
}

/** Часовые пояса для быстрого выбора при первом запуске; остальные — в приложении */
export const QUICK_ZONES: [string, string][] = [
  ["Калининград", "Europe/Kaliningrad"],
  ["Москва", "Europe/Moscow"],
  ["Самара", "Europe/Samara"],
  ["Екатеринбург", "Asia/Yekaterinburg"],
  ["Омск", "Asia/Omsk"],
  ["Новосибирск", "Asia/Novosibirsk"],
  ["Красноярск", "Asia/Krasnoyarsk"],
  ["Иркутск", "Asia/Irkutsk"],
  ["Владивосток", "Asia/Vladivostok"],
  ["Минск", "Europe/Minsk"],
  ["Киев", "Europe/Kyiv"],
  ["Алматы", "Asia/Almaty"],
  ["Ташкент", "Asia/Tashkent"],
  ["Тбилиси", "Asia/Tbilisi"],
  ["Ереван", "Asia/Yerevan"],
  ["Берлин", "Europe/Berlin"],
];

const zoneName = (tz: string) => QUICK_ZONES.find(([, z]) => z === tz)?.[0] ?? tz;

const HELP = `Я напоминаю о делах и не даю о них забыть.

<b>Как добавить напоминание</b>
Просто напишите мне, например:
• завтра в 10 позвонить маме
• таблетки каждый день в 9 и 21
• полить цветы по субботам в 12
• пить воду каждые 2 часа с 10 до 18
• через 20 минут выключить духовку
• завтра в 9: оплатить счёт, записаться к врачу, купить подарок — можно сразу списком
• на этой неделе написать статью — дело на неделю, без напоминаний
• когда-нибудь починить велосипед — в бэклог

Если не назвать срок, я предложу кнопки: «Сегодня», «На этой неделе», «В бэклог» или «Отмена».

<b>Как изменить</b>
Тоже словами:
• перенеси таблетки на 10
• выключи полив цветов
• включи полив обратно
• удали напоминание про отчёт
• что у меня завтра?
Перед изменением я покажу, что именно поменяю, и спрошу подтверждение.

А можно кнопками: нажмите на дело в списке на сегодня или в /list — откроется его карточка со всеми настройками: название, расписание, категория, настойчивый режим, что видит команда, пауза («🔕 Не напоминать»). «Закрыть» уберёт карточку, список останется.

<b>Когда напоминание пришло</b>
✅ Сделано — отметить
⏰ Отложить — на 10 минут, час, до завтра или на своё время

В настойчивом режиме я повторяю напоминание, пока вы не нажмёте «Сделано».

<b>Замеры</b>
Можно отслеживать любые числа: письма в почте, фото на телефоне, вес, прочитанные страницы. Показатели заводятся в приложении, там же графики. Раз в неделю я напомню сделать замер, а внести его можно и в любой момент командой /measure.

<b>Чтение</b>
Напишите «начал читать «Мастера и Маргариту», 480 страниц» — и книга добавится. Каждый вечер я напомню почитать — нажмите «Записать» и пришлите страницу, на которой остановились. Записать можно и в любой момент: /read или словами — «дочитал до 312». Очередь, графики и прогноз — в приложении.

<b>Команды поддержки</b>
В приложении (/app) можно собрать команду из друзей или коллег: там видно выполненные дела друг друга, и можно поддержать реакцией. Пропуски не видны, рейтингов нет. Новые дела команда не видит, пока вы сами не откроете их кнопкой «👥 Команде» в карточке дела: только «дело сделано», с категорией или с названием.

<b>Кнопки внизу</b>
${BTN_TODAY} — что сегодня
${BTN_BACKLOG} — дела на когда-нибудь
${BTN_SHOP} — список для магазина: пишите, что купить, и отмечайте нажатием
${BTN_FEEDBACK} — написать разработчику: текстом, голосовым, со скриншотами. На его ответ можно ответить кнопкой «Ответить»
Приложение — командой /app.

<b>Команды бота</b>
/list — все напоминания и их настройки
/settings — ИИ, похвала, цель чтения, реакции, категории, часовой пояс
/measure — внести замер
/read — записать чтение
/ring — подключить кольцо Pebble Index 01
/app — открыть приложение
/privacy — как хранятся ваши данные
/delete_me — удалить все свои данные
/tz — часовой пояс
/keys — вернуть кнопки внизу, если пропали

💡 Совет: поставьте этому чату свой звук уведомления (профиль бота → Уведомления → Звук), тогда по звуку сразу будет понятно, что это напоминание.`;

/** Команды в меню бота. Меняете список — он сам уйдёт в Telegram при следующем запуске крона. */
export const COMMANDS = [
  { command: "list", description: "Все напоминания" },
  { command: "measure", description: "Внести замер" },
  { command: "read", description: "Записать чтение" },
  { command: "ring", description: "Кольцо Pebble Index 01" },
  { command: "app", description: "Открыть приложение" },
  { command: "settings", description: "Настройки" },
  { command: "privacy", description: "Приватность" },
  { command: "tz", description: "Часовой пояс" },
  { command: "keys", description: "Вернуть кнопки внизу" },
  { command: "help", description: "Что я умею" },
];

export async function syncCommands(env: Env) {
  const value = JSON.stringify(COMMANDS);
  const row = await env.DB.prepare(`SELECT value FROM meta WHERE key = 'commands'`).first<{ value: string }>();
  if (row?.value === value) return;
  const res = await tg(env, "setMyCommands", { commands: COMMANDS });
  if (res.ok) await env.DB.prepare(`INSERT INTO meta (key, value) VALUES ('commands', ?1) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).bind(value).run();
}

function tzKeyboard() {
  const rows: unknown[][] = [];
  for (let i = 0; i < QUICK_ZONES.length; i += 3) {
    rows.push(QUICK_ZONES.slice(i, i + 3).map(([name, tz]) => ({ text: name, callback_data: `tz:${tz}` })));
  }
  return rows;
}

async function askTz(env: Env, user: UserRow, intro = "") {
  await sendMessage(env, user.id, `${intro}Выберите часовой пояс — от него зависит, во сколько приходят напоминания. Другой пояс можно выбрать в приложении (/app).\nСейчас: <b>${esc(zoneName(user.tz))}</b>`, {
    inline_keyboard: tzKeyboard(),
  });
}

// ---------- Сегодня ----------

const WD_RU = ["понедельник", "вторник", "среда", "четверг", "пятница", "суббота", "воскресенье"];

/** «Сегодня», «Завтра» или «Среда, 9 декабря» */
export function dayLabel(day: number, today: number): string {
  if (day === today) return "Сегодня";
  if (day === today + 1) return "Завтра";
  if (day === today - 1) return "Вчера";
  const wd = WD_RU[dayParts(day).wd - 1];
  return `${wd.charAt(0).toUpperCase()}${wd.slice(1)}, ${fmtDateRu(day)}`;
}

// ---------- Сколько заплатили на самом деле ----------

const MONEY_PENDING_MS = 15 * 60_000;
const setMoneyPending = (env: Env, userId: number, p: { occ: number; at: number } | null) =>
  env.DB.prepare(`UPDATE users SET money_pending = ?1 WHERE id = ?2`).bind(p ? JSON.stringify(p) : null, userId).run();

/** После «✏️ Другая сумма» бот ждёт число. Не число — забываем и разбираем сообщение как обычно. */
async function handleMoneyText(env: Env, user: UserRow, text: string, now: number): Promise<boolean> {
  if (!user.money_pending) return false;
  let p: { occ: number; at: number } | null = null;
  try {
    p = JSON.parse(user.money_pending);
  } catch {
    p = null;
  }
  await setMoneyPending(env, user.id, null);
  if (!p || now - p.at > MONEY_PENDING_MS) return false;
  const amount = parseAmount(text);
  if (amount === null) return false;
  const occ = await getOcc(env, p.occ);
  const m = occ && occ.user_id === user.id ? parseMoney(occ.money) : null;
  if (!occ || !m) return false;
  await setPaid(env, occ, amount);
  const om = parseOccMoney(occ.omoney)!;
  await sendMessage(env, user.id, `✅ Записал: ${m.dir === "pay" ? "заплачено" : "получено"} ${fmtMoney(amount, om.cur)} за «<b>${esc(occ.title)}</b>».`);
  return true;
}

/** План на день: прошедшее — из истории, будущее — по правилам. day — местный день, по умолчанию сегодня. */
export async function todayText(env: Env, user: UserRow, now = Date.now(), dayArg?: number): Promise<string> {
  return (await dayPlan(env, user, now, dayArg)).text;
}

/** План на день и дела в нём (по одному на напоминание, с первым временем) — для кнопок под списком */
/** numbered — пронумеровать дела в тексте: под списком кнопки с этими номерами */
/** Ссылка на бота с параметром /start — так текст в сообщении становится нажимаемым */
export const openLink = (env: Env, param: string, html: string) => `<a href="https://t.me/${env.BOT_USERNAME}?start=${param}">${html}</a>`;

export async function dayPlan(env: Env, user: UserRow, now = Date.now(), dayArg?: number, numbered = false): Promise<{ text: string; day: number; items: { id: number; at: number; title: string; allDay?: boolean }[] }> {
  const today = localDay(now, user.tz);
  const day = dayArg ?? today;
  const label = dayLabel(day, today);
  const from = localToUtc(day, 0, user.tz);
  const to = localToUtc(day + 1, 0, user.tz);

  const { results: occs } = await env.DB.prepare(
    // Дела «до отметки» живут не в исходном дне: неотмеченные — на сегодня, отмеченные — в дне отметки (carryDay)
    `SELECT o.reminder_id, o.due_at, o.state, o.done_at, o.fire_at, r.title, r.rule, r.kind, r.estimate, r.money, o.money AS omoney, c.color FROM occurrences o JOIN reminders r ON r.id = o.reminder_id
     LEFT JOIN categories c ON c.id = r.category_id
     WHERE o.user_id = ?1 AND r.deleted_at IS NULL AND ((o.due_at >= ?2 AND o.due_at < ?3)
       OR (r.rule LIKE '%"carry":true%' AND ((?4 = 1 AND o.due_at < ?2 AND o.state IN ('pending','active','snoozed')) OR (o.state = 'done' AND o.done_at >= ?2 AND o.done_at < ?3))))
     ORDER BY o.due_at`,
  )
    .bind(user.id, from, to, day === today ? 1 : 0)
    .all<{ reminder_id: number; due_at: number; state: string; done_at: number | null; fire_at: number | null; title: string; rule: string; kind: string | null; estimate: number | null; money: string | null; omoney: string | null; color: string | null }>();
  const { results: rems } = await env.DB.prepare(
    `SELECT r.id, r.title, r.rule, r.kind, r.estimate, r.money, c.color FROM reminders r LEFT JOIN categories c ON c.id = r.category_id
     WHERE r.user_id = ?1 AND r.enabled = 1 AND r.deleted_at IS NULL`,
  )
    .bind(user.id)
    .all<{ id: number; title: string; rule: string; kind: string | null; estimate: number | null; money: string | null; color: string | null }>();
  await decRows(env, occs, ["title", "money", "omoney"], () => user.id);
  await decRows(env, rems, ["title", "money"], () => user.id);
  /** Название, оценка времени и сумма: «Аренда · 15м · 💸 1 150 €» */
  const named = (title: string, estimate: number | null, money: string | null, omoney?: string | null) => {
    const m = parseMoney(money);
    return `${esc(title)}${estimateMark(estimate)}${m ? ` · ${moneyShort(m, parseOccMoney(omoney))}` : ""}`;
  };

  const colors = new Map(rems.map((r) => [r.id, r.color]));
  type Line = { at: number; lead: string; text: string; id: number; title: string; allDay?: boolean };
  // Оценки неотмеченных дел дня — для суммы в заголовке. Замеры и чтение не считаем
  const times: (number | null)[] = [];
  const count = (x: { kind: string | null; estimate: number | null }) => (x.kind ?? "task") === "task" && times.push(x.estimate);
  const lines: Line[] = [];
  // Дела «в течение дня» — отдельным блоком вверху, без времени
  const allDay: Line[] = [];
  // Отмеченные — отдельным разделом внизу
  const done: Line[] = [];
  const isAllDay = (rule: string) => { const x = JSON.parse(rule) as Rule; return !!(x.allDay || x.week); };
  const t = (ms: number) => fmtMinutes(localMinutes(ms, user.tz));
  const icon: Record<string, string> = { done: "✅", missed: "⏭", snoozed: "⏰", active: "🔔", pending: "🔔" };
  for (const o of occs) {
    if (isCarry(o) && carryDay(o, now, user.tz) !== day) continue;
    if (o.state === "done") {
      const whole = isAllDay(o.rule);
      const name = named(o.title, o.estimate, o.money, o.omoney);
      done.push({ at: o.due_at, lead: "✅", text: whole ? name : `${t(o.due_at)} ${name}`, id: o.reminder_id, title: o.title, allDay: whole });
      continue;
    }
    if (o.state !== "missed") count(o);
    // Дело «до отметки» с прошлых дней — в блоке «В течение дня», с датой, с которой оно ждёт
    if (o.due_at < from) {
      allDay.push({ at: o.due_at, lead: colorEmoji(o.color), text: `${named(o.title, o.estimate, o.money, o.omoney)}${waitsSince(o.due_at, now, user.tz)}`, id: o.reminder_id, title: o.title, allDay: true });
      continue;
    }
    if (isAllDay(o.rule)) {
      const mark = o.state === "done" ? "✅" : o.state === "missed" ? "⏭" : colorEmoji(o.color);
      allDay.push({ at: o.due_at, lead: mark, text: named(o.title, o.estimate, o.money, o.omoney), id: o.reminder_id, title: o.title, allDay: true });
      continue;
    }
    const extra = o.state === "snoozed" && o.fire_at ? ` <i>(отложено до ${t(o.fire_at)})</i>` : "";
    lines.push({ at: o.due_at, lead: icon[o.state] ?? "•", text: `${t(o.due_at)} ${named(o.title, o.estimate, o.money, o.omoney)}${extra}`, id: o.reminder_id, title: o.title });
  }
  const seen = new Set(occs.map((o) => `${o.reminder_id}:${o.due_at}`));
  for (const r of rems) {
    const whole = isAllDay(r.rule);
    // Дело без времени показываем весь день, даже до утреннего сообщения
    for (const at of expand(JSON.parse(r.rule) as Rule, user.tz, whole ? from : Math.max(from, now), to, 50)) {
      if (seen.has(`${r.id}:${at}`)) continue;
      count(r);
      if (whole) allDay.push({ at, lead: colorEmoji(colors.get(r.id)), text: named(r.title, r.estimate, r.money), id: r.id, title: r.title, allDay: true });
      else lines.push({ at, lead: colorEmoji(colors.get(r.id)), text: `${t(at)} ${named(r.title, r.estimate, r.money)}`, id: r.id, title: r.title });
    }
  }
  // Дела на неделю: неотмеченные с этой и прошлых недель. Прошедшие недели не показываем —
  // там дела уже переехали дальше
  const week: Line[] = [];
  const monday = weekStart(day);
  if (monday >= weekStart(today)) {
    const weekRems = rems
      .map((r) => ({ r, rule: JSON.parse(r.rule) as Rule }))
      .filter(({ rule }) => rule.week && parseDate(rule.date)! <= monday)
      .sort((a, b) => a.rule.date!.localeCompare(b.rule.date!) || a.r.id - b.r.id);
    if (weekRems.length) {
      const { results: doneRows } = await env.DB.prepare(
        `SELECT reminder_id, MIN(due_at) AS at FROM occurrences WHERE user_id = ?1 AND state = 'done' AND reminder_id IN (${weekRems.map((x) => x.r.id).join(",")}) GROUP BY reminder_id`,
      )
        .bind(user.id)
        .all<{ reminder_id: number; at: number }>();
      const doneAt = new Map(doneRows.map((d) => [d.reminder_id, d.at]));
      for (const { r, rule } of weekRems) {
        const since = parseDate(rule.date)!;
        const at = doneAt.get(r.id);
        if (at !== undefined && at >= localToUtc(since, 0, user.tz)) continue;
        const waits = monday - since === 7 ? "с прошлой недели" : `с недели ${fmtDateRu(since)}`;
        const ago = since < monday ? ` <i>· ${waits}</i>` : "";
        week.push({ at: localToUtc(since, 0, user.tz), lead: colorEmoji(colors.get(r.id)), text: `${named(r.title, r.estimate, r.money)}${ago}`, id: r.id, title: r.title, allDay: true });
      }
    }
  }
  lines.sort((a, b) => a.at - b.at);
  done.sort((a, b) => a.at - b.at);
  if (!lines.length && !allDay.length && !week.length && !done.length) return { text: `<b>${label}</b>\nНапоминаний нет.`, day, items: [] };

  // Кнопки — только для дел, которые ещё существуют (в истории могут быть удалённые).
  // Дела без времени — первыми, как и в тексте. У дела, что встречается за день несколько раз, один номер.
  const alive = new Set(rems.map((r) => r.id));
  const { results: off } = await env.DB.prepare(`SELECT id FROM reminders WHERE user_id = ?1 AND enabled = 0 AND deleted_at IS NULL`).bind(user.id).all<{ id: number }>();
  for (const r of off) alive.add(r.id);
  const items: { id: number; at: number; title: string; allDay?: boolean }[] = [];
  const num = new Map<number, number>();
  // Нумерация сквозная: в течение дня → по времени → на неделе → готовые
  for (const l of [...allDay, ...lines, ...week, ...done]) {
    if (num.has(l.id) || !alive.has(l.id) || items.length >= DAY_BUTTONS) continue;
    items.push({ id: l.id, at: l.at, title: l.title, allDay: l.allDay });
    num.set(l.id, items.length);
  }
  // Значок первым, затем номер: в Telegram Desktop шрифт пропорциональный, и так строки
  // не «гуляют». Однозначные номера добиваем цифровым пробелом (U+2007) — он шириной с цифру.
  const width = String(items.length).length;
  const render = (l: Line) => {
    if (!numbered) return `${l.lead} ${l.text}`;
    const n = num.get(l.id);
    // Без кнопки (удалённое дело) — пустое место той же ширины, что и номер
    if (!n) return `${l.lead} ${"\u2007".repeat(width)}\u2008 ${l.text}`;
    // Значок и номер — ссылка на карточку: по нажатию Telegram пришлёт /start o_<день>_<дело>
    return `${openLink(env, `o_${day}_${l.id}`, `${l.lead} <b>${String(n).padStart(width, "\u2007")}.</b>`)} ${l.text}`;
  };

  const sections: string[][] = [];
  if (allDay.length) sections.push([`<b>В течение дня</b>`, ...allDay.slice(0, 30).map(render)]);
  if (lines.length) sections.push([`<b>По времени</b>`, ...lines.slice(0, 60).map(render), ...(lines.length > 60 ? [`…и ещё ${lines.length - 60}`] : [])]);
  if (week.length) sections.push([`<b>На неделе</b>`, ...week.slice(0, 30).map(render)]);
  if (done.length) sections.push([`<b>Готово</b>`, ...done.slice(0, 60).map(render), ...(done.length > 60 ? [`…и ещё ${done.length - 60}`] : [])]);
  // Сколько времени ещё нужно на дела дня; «На неделе» — не обязательно сегодня, поэтому не в счёт
  const total = day >= today ? estimateTotal(times) : "";
  return { text: `<b>${label}</b>${total ? ` · ⏱ ${total}` : ""}\n\n${sections.map((x) => x.join("\n")).join("\n\n")}`, day, items };
}

/** План на сегодня отдельным сообщением — с кнопками-номерами, как у «📋 Дела на сегодня» */
async function sendDayList(env: Env, user: UserRow, now: number) {
  await clearCardInput(env, user.id);
  await showScreen(env, user.id, await dayView(env, user, now));
}

/** Кнопка возврата к списку дня — для экранов-сообщений без своих кнопок */
const BACK_TODAY = [{ text: "📋 Дела на сегодня", callback_data: "tdl" }];
/** Короткое сообщение в экране (вопрос, ошибка) — с кнопкой назад к списку дня */
const screenNote = (env: Env, userId: number, text: string, rows: unknown[][] = [], back = true) =>
  showScreen(env, userId, { text, keyboard: { inline_keyboard: back ? [...rows, BACK_TODAY] : rows } });

/** Короткое сообщение-диалог под экраном (ошибка, вопрос) — с кнопкой «Закрыть»; список дня не трогаем */
const DIALOG_CLOSE = [{ text: "✖️ Закрыть", callback_data: "dlx" }];
const dialogNote = (env: Env, userId: number, text: string, rows: unknown[][] = []) =>
  showDialog(env, userId, { text, keyboard: { inline_keyboard: [...rows, DIALOG_CLOSE] } });
/** Кнопки под вопросом «когда?» для дел без срока; «Отмена» — тот же «Закрыть» */
const WHEN_ROWS = [
  [
    { text: "📌 Сегодня", callback_data: "tdy" },
    { text: "🗓 На этой неделе", callback_data: "twk" },
  ],
  [
    { text: "🗂 В бэклог", callback_data: "tbl" },
    { text: "✖️ Отмена", callback_data: "dlx" },
  ],
];
/** Слова, по которым дело сразу идёт в бэклог; без них Claude не решает за человека, а бот спрашивает «когда?» */
const BACKLOG_WORDS = /бэклог|беклог|backlog|когда[-\s]?нибудь|как[-\s]?нибудь|свободное время|не срочно/i;

/** Сколько дел дня получают кнопки-номера */
export const DAY_BUTTONS = 40;

// ---------- Разбор фраз ----------

export async function takeParseQuota(env: Env, user: UserRow, now: number): Promise<boolean> {
  const today = fmtDay(localDay(now, user.tz));
  const count = user.parse_day === today ? user.parse_count : 0;
  if (count >= LIMITS.parsesPerDay) return false;
  await env.DB.prepare(`UPDATE users SET parse_day = ?1, parse_count = ?2 WHERE id = ?3`).bind(today, count + 1, user.id).run();
  return true;
}

/** Сколько бот помнит свой уточняющий вопрос и исходное сообщение */
const PENDING_MS = 15 * 60_000;

/** Черновик в базе: одно напоминание (форма в приложении умеет открывать только его) или список */
/** Черновик в базе: одно или несколько новых напоминаний, либо изменение, ждущее подтверждения */
type DraftData = ParsedItem | { items: ParsedItem[] } | ActionDraft;
const isAction = (d: DraftData): d is ActionDraft => "action" in d;
export const draftItems = (d: DraftData): ParsedItem[] => (isAction(d) ? [] : "items" in d ? d.items : [d]);
const draftData = (items: ParsedItem[]): DraftData => (items.length === 1 ? items[0] : { items });

const nagLine = `🔁 Настойчиво: повторять каждые ${NAG_DEFAULT.every} мин, пока не отмечу`;

function plural(n: number, forms: [string, string, string]) {
  const a = n % 100;
  const b = n % 10;
  if (a > 10 && a < 20) return forms[2];
  if (b === 1) return forms[0];
  if (b >= 2 && b <= 4) return forms[1];
  return forms[2];
}
const remindersWord = (n: number) => `${n} ${plural(n, ["напоминание", "напоминания", "напоминаний"])}`;

/** Пункты черновика, которые можно убрать кнопкой с номером (больше — клавиатура слишком большая) */
const REMOVE_BUTTONS_MAX = 30;
const catTag = (d: ParsedItem) => (d.categoryName ? ` · 🏷 ${esc(d.categoryName)}` : "");

/** Черновик дел для бэклога: список с категориями */
function backlogDraftText(items: ParsedItem[], extra = ""): string {
  if (items.length === 1) return `Понял так — в бэклог:\n\n<b>${esc(items[0].title)}</b>${catTag(items[0])}${extra}`;
  const lines: string[] = [];
  let len = 0;
  for (const [i, d] of items.entries()) {
    const line = `${i + 1}. <b>${esc(d.title)}</b>${catTag(d)}`;
    // Сообщение Telegram — до 4096 символов
    if (len + line.length > 3300) {
      lines.push(`<i>… и ещё ${items.length - i}</i>`);
      break;
    }
    lines.push(line);
    len += line.length + 1;
  }
  let text = `Понял так — в бэклог ${items.length} ${plural(items.length, ["дело", "дела", "дел"])}:\n\n${lines.join("\n")}${extra}`;
  if (items.length <= REMOVE_BUTTONS_MAX) text += "\n\n<i>Лишнее можно убрать кнопкой с его номером.</i>";
  return text;
}

export function draftText(items: ParsedItem[], truncated = false): string {
  if (items.length && items.every(isBacklogItem)) return backlogDraftText(items);
  if (items.length === 1) {
    const d = items[0];
    return `Понял так:\n\n<b>${esc(d.title)}</b>${catTag(d)}\n${esc(describeRule(d.rule))}${d.money ? `\n${moneyLine(d.money)}` : ""}${d.persistent ? `\n${nagLine}` : ""}`;
  }
  const rules = items.map((d) => describeRule(d.rule));
  const same = rules.every((r) => r === rules[0]);
  const lines = items.map((d, i) => `${i + 1}. <b>${esc(d.title)}</b>${catTag(d)}${same ? "" : ` — ${esc(rules[i])}`}${d.money ? ` · ${moneyShort(d.money)}` : ""}${d.persistent ? " 🔁" : ""}`);
  let text = `Понял так — ${remindersWord(items.length)}${same ? `, ${esc(rules[0].charAt(0).toLowerCase() + rules[0].slice(1))}` : ""}:\n\n${lines.join("\n")}`;
  if (items.some((d) => d.persistent)) text += `\n\n🔁 — настойчиво: повторять каждые ${NAG_DEFAULT.every} мин, пока не отмечу`;
  if (truncated) text += `\n\n<i>За раз можно добавить не больше ${MAX_ITEMS} дел, остальные напишите отдельным сообщением.</i>`;
  text += "\n\n<i>Лишнее можно убрать кнопкой с его номером.</i>";
  return text;
}

function draftKeyboard(env: Env, id: number, items: ParsedItem[]) {
  if (items.length === 1) {
    return {
      inline_keyboard: [
        [
          { text: "✅ Сохранить", callback_data: `c:${id}` },
          { text: "✖️ Отмена", callback_data: `x:${id}` },
        ],
      ],
    };
  }
  const remove = items.map((_, i) => ({ text: `✖️ ${i + 1}`, callback_data: `r:${id}:${i}` }));
  const rows: unknown[][] = [
    [
      { text: `✅ Сохранить все (${items.length})`, callback_data: `c:${id}` },
      { text: "✖️ Отмена", callback_data: `x:${id}` },
    ],
  ];
  if (items.length <= REMOVE_BUTTONS_MAX) for (let i = 0; i < remove.length; i += 5) rows.push(remove.slice(i, i + 5));
  return { inline_keyboard: rows };
}

/** Бот переспросил: исходный текст, вопрос, когда, номер сообщения с вопросом и дела без дня (для «Сделать сегодня») */
type Pending = ParseContext & { at: number; msg?: number; undated?: string[] };

async function readPending(env: Env, user: UserRow, now: number): Promise<Pending | null> {
  if (!user.parse_pending) return null;
  try {
    const p = (await decJson<Pending>(env, user.id, user.parse_pending))!;
    return now - p.at <= PENDING_MS && p.text && p.question ? p : null;
  } catch {
    return null;
  }
}

const setPending = async (env: Env, userId: number, value: Pending | null) =>
  env.DB.prepare(`UPDATE users SET parse_pending = ?1 WHERE id = ?2`).bind(value ? await encJson(env, userId, value) : null, userId).run();

/** Записывает черновик в базу и показывает его с кнопками «Сохранить / Отмена» */
async function showDraft(env: Env, user: UserRow, fullText: string, items: ParsedItem[], view: (id: number) => { text: string; keyboard: Keyboard }, now: number) {
  const row = await env.DB.prepare(`INSERT INTO drafts (user_id, text, data, created_at) VALUES (?1, ?2, ?3, ?4) RETURNING id`)
    .bind(user.id, await enc(env, user.id, fullText), await encJson(env, user.id, draftData(items)), now)
    .first<{ id: number }>();
  const msg = await showDialog(env, user.id, view(row!.id));
  if (msg) await env.DB.prepare(`UPDATE drafts SET message_id = ?1 WHERE id = ?2`).bind(msg, row!.id).run();
}

/**
 * «В бэклог: …», «Добавь в бэклог …», «Когда-нибудь …» — дела сразу в бэклог, без вопроса «когда?».
 * Несколько строк — каждая строка дело. Одна строка с перечислением — делит Claude. Категории подбирает Claude.
 * Пока — через черновик с подтверждением.
 */
async function handleBacklogText(env: Env, user: UserRow, text: string, lines: string[], now: number) {
  // «Когда-нибудь» в ответ на вопрос «когда?» — в бэклог идут дела из того сообщения
  if (!lines.length) lines = (await readPending(env, user, now))?.undated ?? [];
  if (!lines.length) {
    await dialogNote(env, user.id, "Что добавить в бэклог? Напишите, например: «В бэклог: пригласить сестру в гости». Несколько дел — каждое с новой строки.");
    return;
  }
  if (user.parse_pending) await setPending(env, user.id, null);
  const truncated = lines.length > BACKLOG_MAX;
  lines = lines.slice(0, BACKLOG_MAX);
  const cats = await sortableCategories(env, user.id);
  const split = lines.length === 1 && looksLikeList(lines[0]);
  // Claude нужен, только чтобы разделить строку или подобрать категории; лимит фраз в день — общий
  let sorted: { title: string; category: string | null }[] | null = null;
  if (aiOn(env, user) && (split || cats.length) && (await takeParseQuota(env, user, now))) {
    await showThinking(env, user.id);
    sorted = await sortBacklog(env, user, lines, split, cats.map((c) => c.name));
  }
  const items = (sorted ?? lines.map((title) => ({ title, category: null }))).slice(0, BACKLOG_MAX).map((it) => backlogItem(it.title, pickCategory(cats, it.category)));
  const extra = truncated ? `\n\n<i>За раз — не больше ${BACKLOG_MAX} дел, остальные пришлите отдельным сообщением.</i>` : "";
  await showDraft(env, user, text, items, (id) => ({ text: draftText(items) + extra, keyboard: draftKeyboard(env, id, items) }), now);
}

/** Вопрос в диалоге под списком, ждёт ответа текстом. Дела без дня и времени (undated) можно одним нажатием добавить на сегодня («в течение дня»), на неделю или в бэклог */
async function askWhen(env: Env, user: UserRow, fullText: string, question: string, undated: string[], now: number) {
  // Вопрос о делах без срока бот пишет сам: человек видит ровно те названия, которые сохранятся
  if (undated.length) question = `Когда сделать?\n\n${undated.map((t) => `• ${t}`).join("\n")}`;
  const msg = undated.length
    ? await showDialog(env, user.id, { text: esc(question), keyboard: { inline_keyboard: WHEN_ROWS } })
    : await dialogNote(env, user.id, esc(question));
  await setPending(env, user.id, { text: fullText, question, at: now, msg: msg ?? undefined, undated: undated.length ? undated : undefined });
}

/**
 * Новое дело совпало с незакрытым: перенести старое (сегодня, на неделю), открыть его карточку
 * или всё же создать новое — тогда следом вопрос «Когда сделать?».
 */
async function askDuplicate(env: Env, user: UserRow, fullText: string, id: number, undated: string[], now: number) {
  const r = await getReminder(env, user.id, id);
  if (!r) return askWhen(env, user, fullText, "", undated, now);
  const rule = JSON.parse(r.rule) as Rule;
  const where = rule.backlog ? "в бэклоге" : esc(describeRule(rule).replace(/^./, (c) => c.toLowerCase()));
  const rows: unknown[][] = [];
  // Перенести можно только разовое дело; повторяющееся — открыть и поменять в карточке
  if (rule.type === "once") {
    rows.push([
      { text: "📌 Старое — на сегодня", callback_data: `dpt:${id}` },
      { text: "🗓 Старое — на неделю", callback_data: `dpw:${id}` },
    ]);
  }
  rows.push([
    { text: "📂 Открыть старое", callback_data: `dpo:${id}` },
    { text: "➕ Создать новое", callback_data: "dpn" },
  ]);
  rows.push([{ text: "✖️ Отмена", callback_data: "dlx" }]);
  const question = `Такое дело уже есть:\n\n<b>${esc(r.title)}</b> — ${where}`;
  const msg = await showDialog(env, user.id, { text: question, keyboard: { inline_keyboard: rows } });
  await setPending(env, user.id, { text: fullText, question: `Такое дело уже есть: ${r.title}`, at: now, msg: msg ?? undefined, undated: undated.length ? undated : [r.title] });
}

async function handleText(env: Env, user: UserRow, text: string, now: number) {
  const backlog = backlogLines(text);
  if (backlog) return handleBacklogText(env, user, text, backlog, now);
  const ai = aiOn(env, user);
  if (text.length > 1000) {
    await dialogNote(env, user.id, "Слишком длинно. Напишите коротко, о чём и когда напомнить.");
    return;
  }
  if (ai && !(await takeParseQuota(env, user, now))) {
    await dialogNote(env, user.id, `На сегодня лимит в ${LIMITS.parsesPerDay} фраз исчерпан. Добавить напоминание можно в приложении (/app).`);
    return;
  }
  if (ai) await showThinking(env, user.id);
  // Бот только что переспросил — разбираем ответ вместе с исходным сообщением
  const pending = await readPending(env, user, now);
  const res = ai ? await parseReminder(env, user, text, now, pending, await knownFor(env, user)) : parseOffline(text, user.tz, now, pending);
  const fullText = pending ? `${pending.text}\n${text}`.slice(-2000) : text;
  // Claude сам отправил дела в бэклог, хотя человек об этом не просил — спрашиваем «когда?», как у дел без срока
  if (res.ok && res.kind === "create" && res.items.length && res.items.every(isBacklogItem) && !BACKLOG_WORDS.test(fullText)) {
    // Одно дело одной фразой — название дословно, как написал человек
    const own = res.items.length === 1 && !pending ? titleFromText(text) : null;
    const titles = own ? [own] : res.items.map((d) => d.title);
    return askWhen(env, user, fullText, "", titles, now);
  }
  if (!res.ok && res.sameAs) return askDuplicate(env, user, fullText, res.sameAs, res.undated ?? [], now);
  if (!res.ok) return askWhen(env, user, fullText, res.message, res.undated ?? [], now);
  if (user.parse_pending) await setPending(env, user.id, null);

  // Вопросы и запись чтения — сразу, без подтверждения
  if (res.kind === "agenda") {
    const today = localDay(now, user.tz);
    const first = (res.date ? parseDate(res.date) : null) ?? today;
    // Один день — с кнопками дел; несколько — общим текстом
    await closeDialog(env, user.id);
    if (res.days <= 1) {
      await showScreen(env, user.id, await dayView(env, user, now, first));
      return;
    }
    const parts: string[] = [];
    for (let i = 0; i < res.days; i++) parts.push(await todayText(env, user, now, first + i));
    await screenNote(env, user.id, parts.join("\n\n"));
    return;
  }
  if (res.kind === "read") {
    await closeDialog(env, user.id);
    return readFromText(env, user, res.bookId, res.page, now);
  }

  const action = res.kind === "create" ? null : toActionDraft(res);
  // Делам бэклога («когда-нибудь …» внутри фразы) Claude подбирает категорию
  if (res.kind === "create") res.items = await categorize(env, user, res.items);
  const data: DraftData = action ?? draftData(res.kind === "create" ? res.items : []);
  const row = await env.DB.prepare(`INSERT INTO drafts (user_id, text, data, created_at) VALUES (?1, ?2, ?3, ?4) RETURNING id`)
    .bind(user.id, await enc(env, user.id, fullText), await encJson(env, user.id, data), now)
    .first<{ id: number }>();
  let view: { text: string; keyboard: Keyboard } | null;
  if (action) view = await confirmView(env, user, action, row!.id);
  else if (res.kind === "create") view = { text: draftText(res.items, res.truncated), keyboard: draftKeyboard(env, row!.id, res.items) };
  else view = null;
  if (!view) {
    await env.DB.prepare(`DELETE FROM drafts WHERE id = ?1`).bind(row!.id).run();
    await dialogNote(env, user.id, "Не нашёл такого напоминания. Список — /list.");
    return;
  }
  const msg = await showDialog(env, user.id, view);
  if (msg) await env.DB.prepare(`UPDATE drafts SET message_id = ?1 WHERE id = ?2`).bind(msg, row!.id).run();
}

/** Сохраняет напоминания из черновика. Ошибка в одном (например, время уже прошло) не мешает остальным. */
async function saveDraft(env: Env, user: UserRow, items: ParsedItem[], now: number) {
  const saved: { id: number; item: ParsedItem; next: number | null }[] = [];
  const failed: { item: ParsedItem; error: string }[] = [];
  for (const item of items) {
    try {
      const id = await saveReminder(
        env,
        user,
        {
          title: item.title,
          note: "",
          categoryId: item.categoryId ?? null,
          rule: item.rule,
          nagEvery: item.persistent ? NAG_DEFAULT.every : null,
          nagMax: item.persistent ? NAG_DEFAULT.max : null,
          enabled: true,
          money: item.money ?? null,
        },
        null,
        now,
      );
      const row = await env.DB.prepare(`SELECT next_at FROM reminders WHERE id = ?1`).bind(id).first<{ next_at: number | null }>();
      saved.push({ id, item, next: row?.next_at ?? null });
    } catch (e) {
      if (!(e instanceof UserError)) throw e;
      failed.push({ item, error: e.message });
    }
  }
  return { saved, failed };
}

// ---------- Приглашения в команды ----------

async function showInvite(env: Env, user: UserRow, code: string) {
  const team = await teamByInvite(env, code);
  if (!team) {
    await sendMessage(env, user.id, "Это приглашение больше не действует. Попросите у участников команды новую ссылку.");
    return;
  }
  const owner = await getUser(env.DB, team.owner_id);
  await sendMessage(env, user.id, inviteText(team, await memberCount(env.DB, team.id), owner?.first_name ?? "—"), {
    inline_keyboard: [
      [
        { text: "✅ Вступить", callback_data: `tj:${code}` },
        { text: "Не сейчас", callback_data: "tn" },
      ],
    ],
  });
}

// ---------- Обработка апдейтов ----------

export async function handleUpdate(env: Env, update: Update, now = Date.now(), defer?: Defer) {
  if (update.callback_query) return handleCallback(env, update.callback_query, now, defer);
  const msg = update.message;
  if (!msg?.from || msg.chat.type !== "private") return;
  const user = await upsertUser(env.DB, msg.from, now);
  const prevLast = await noteIncoming(env, user.id, msg.message_id);
  const text = (msg.text ?? "").trim();
  const cmd = /^\/(\w+)/.exec(text)?.[1]?.toLowerCase();
  const isButton = isTodayButton(text) || isBacklogButton(text) || isShopButton(text) || isFeedbackButton(text);

  // Ответы по обратной связи: разработчик отвечает на отзыв, пользователь — на ответ разработчика
  if (msg.reply_to_message && !cmd && !isButton) {
    if (await handleAdminReply(env, user, msg, now)) return;
    if (await handleReplyToAnswer(env, user, msg, now)) return;
  }

  // Файл переноса дел (memoreto-import*.json) — заводим дела, даже если включена обратная связь
  if (msg.document && isImportFile(msg.document.file_name)) {
    await tg(env, "sendChatAction", { chat_id: user.id, action: "typing" });
    return importFile(env, user, msg.document.file_id, now);
  }

  // Режим обратной связи: всё, кроме команд и нижних кнопок, уходит разработчику
  const fb = feedbackState(user, now);
  if (fb && !cmd && !isButton) return relayFeedback(env, user, fb, msg, now);
  if (user.feedback) await stopFeedbackSilently(env, user.id);

  if (!text) {
    await sendMessage(env, user.id, `Я понимаю только текст. Напишите, о чём и когда напомнить.\n\nГолосовое или скриншот для разработчика — через кнопку «${BTN_FEEDBACK}».`);
    return;
  }
  if (cmd || isButton) {
    await clearCardInput(env, user.id);
    await leaveShop(env, user);
    // Ответ в экране (список, карточка) — сообщение человека убираем заранее, чтобы экран поменялся на месте.
    // Остальные команды — когда ответ уже в чате: упала с ошибкой — сообщение остаётся
    const onScreen = isTodayButton(text) || isBacklogButton(text) || isShopButton(text) || CARD_LINK.test(text) || ["list", "settings"].includes(cmd ?? "");
    if (onScreen) await tidy(env, user.id, msg.message_id, prevLast);
    await runCommand(env, user, text, cmd, now);
    if (!onScreen) await tidy(env, user.id, msg.message_id, prevLast);
    return;
  }
  // Открыта вкладка «Покупки» — текст идёт в список (кроме явного «В бэклог: …»)
  if (shopOpen(user, now) && !backlogLines(text)) {
    await tidy(env, user.id, msg.message_id, prevLast);
    return addToShop(env, user.id, text, now);
  }
  if (await handleCardText(env, user, text, msg.message_id, prevLast, now)) return;
  if (await handleMoneyText(env, user, text, now)) return;
  if (await handleMeasureText(env, user, text, now, defer)) return;
  if (await handleReadText(env, user, text, now, defer)) return;
  // «В покупки: молоко, яйца» — с любого экрана
  if (hasShopPrefix(text)) {
    await tidy(env, user.id, msg.message_id, prevLast);
    return addToShop(env, user.id, text, now);
  }
  // Фраза остаётся в чате до ответа на черновик или вопрос — closeDialog уберёт её вместе с ними
  await beginDialog(env, user.id, msg.message_id, prevLast);
  await handleText(env, user, text, now);
}

/** Нажали на значок или номер дела в списке дня (o_<день>_<дело>) или в бэклоге (y_<арг>_<дело>) */
const CARD_LINK = /^\/start\s+([oy])_(\d+)_(\d+)$/;

/** /keys: вернуть нижние кнопки короткой строкой. Строка остаётся в чате — без неё кнопки могут пропасть; прежнюю убираем */
async function sendKeys(env: Env, user: UserRow) {
  const res = await sendMessage(env, user.id, "⌨️ Кнопки на месте. Не удаляйте это сообщение, иначе они пропадут.", replyKeyboard(), true);
  if (!res.ok) return;
  await markKeyboard(env, user.id);
  if (user.keys_msg) await deleteMessage(env, user.id, user.keys_msg);
  await env.DB.prepare(`UPDATE users SET keys_msg = ?1 WHERE id = ?2`).bind(res.result!.message_id, user.id).run();
}

/** Команда или нажатие нижней кнопки */
async function runCommand(env: Env, user: UserRow, text: string, cmd: string | undefined, now: number) {
  if (isTodayButton(text)) {
    await showScreen(env, user.id, await dayView(env, user, now));
    return;
  }
  if (isShopButton(text)) return openShop(env, user.id, now);
  if (isFeedbackButton(text)) return startFeedback(env, user, now);

  if (cmd === "start") {
    const link = CARD_LINK.exec(text);
    if (link) {
      const id = Number(link[3]);
      if (!(await getReminder(env, user.id, id))) {
        await showScreen(env, user.id, withNotice(await dayView(env, user, now), "<i>Этого дела больше нет.</i>"));
        return;
      }
      await openCard(env, user, id, await screenId(env, user.id), link[1] === "o" ? "day" : "backlog", Number(link[2]), now);
      return;
    }
    const invite = /^\/start\s+team_([A-Za-z0-9]+)/.exec(text)?.[1];
    if (invite) return showInvite(env, user, invite);
    const hello = `Привет, ${esc(user.first_name)}! 👋\n\n`;
    if (!user.tz_set) return askTz(env, user, hello);
    // Приложение — кнопкой меню, а под полем ввода — постоянные кнопки
    const res = await sendMessage(env, user.id, `${hello}${HELP}`, replyKeyboard());
    if (res.ok) await markKeyboard(env, user.id);
    return;
  }
  if (cmd === "help") {
    await sendMessage(env, user.id, HELP);
    return;
  }
  if (isBacklogButton(text)) {
    await showScreen(env, user.id, await backlogView(env, user));
    return;
  }
  if (cmd === "list") {
    await showScreen(env, user.id, await listView(env, user, 0));
    return;
  }
  if (cmd === "settings") {
    await showScreen(env, user.id, settingsView(env, user));
    return;
  }
  if (cmd === "ring") return showRing(env, user);
  if (cmd === "app") {
    await sendMessage(env, user.id, "Календарь, список напоминаний и настройки:", { inline_keyboard: [[appButton(env, "📱 Открыть приложение")]] });
    return;
  }
  if (cmd === "privacy") {
    await sendMessage(env, user.id, privacyText(env));
    return;
  }
  if (cmd === "delete_me") return askDeleteMe(env, user);
  if (cmd === "tz") return askTz(env, user);
  if (cmd === "measure") return startMeasure(env, user, null, now);
  if (cmd === "read") return startReading(env, user, null, now);
  if (cmd === "keys") return sendKeys(env, user);
  if (cmd === "stats" && isAdmin(env, user.id)) {
    await sendMessage(env, user.id, await statsText(env, now));
    return;
  }
  // Сама команда исчезнет из чата — показываем, что было набрано
  if (cmd) await sendMessage(env, user.id, `Не знаю команды /${esc(cmd.slice(0, 40))}. /help — что я умею, /keys — вернуть кнопки внизу.`);
}

const stopFeedbackSilently = (env: Env, userId: number) => env.DB.prepare(`UPDATE users SET feedback = NULL WHERE id = ?1`).bind(userId).run();

type Callback = NonNullable<Update["callback_query"]>;

async function handleCallback(env: Env, cb: Callback, now: number, defer?: Defer) {
  const answer = (text?: string) => tg(env, "answerCallbackQuery", { callback_query_id: cb.id, ...(text ? { text } : {}) });
  const data = cb.data ?? "";
  const chatId = cb.message?.chat.id;
  const messageId = cb.message?.message_id;
  const user = await upsertUser(env.DB, cb.from, now);

  try {
    // Покупки: отметить, снять отметку, убрать купленное
    if (/^H:(\d+|x)$/.test(data)) {
      await handleShopButton(env, user, data, messageId, now);
      return answer();
    }
    // Нажали что-то ещё — текст больше не покупки. Не мешают только кнопки под напоминанием, которые ничего не спрашивают
    if (!/^[qwsbnz]:/.test(data)) await leaveShop(env, user);

    // Часовой пояс
    if (data.startsWith("tz:")) {
      const tz = data.slice(3);
      if (!isValidTz(tz)) return answer("Неизвестный пояс");
      await env.DB.prepare(`UPDATE users SET tz = ?1, tz_set = 1 WHERE id = ?2`).bind(tz, user.id).run();
      await recomputeAll(env, { ...user, tz }, now);
      if (chatId && messageId) await editMessage(env, chatId, messageId, `Часовой пояс: <b>${esc(zoneName(tz))}</b> ✅`);
      if (!user.tz_set) {
        const res = await sendMessage(env, user.id, HELP, replyKeyboard());
        if (res.ok) await markKeyboard(env, user.id);
      }
      return answer();
    }

    // Удаление всех данных
    if (data === "dm:y" || data === "dm:n") {
      await handleDeleteMeButton(env, user, data, chatId, messageId, now);
      return answer();
    }

    // Обратная связь: «Готово»
    if (data === "fb:done") {
      await stopFeedback(env, user, chatId, messageId);
      return answer();
    }

    // Приглашение в команду
    if (data.startsWith("tj:") || data === "tn") {
      if (data === "tn") {
        if (chatId && messageId) await editMessage(env, chatId, messageId, "Хорошо, не вступаю. Ссылка останется рабочей, если передумаете.");
        return answer();
      }
      const team = await teamByInvite(env, data.slice(3));
      if (!team) {
        if (chatId && messageId) await editMessage(env, chatId, messageId, "Это приглашение больше не действует.");
        return answer("Приглашение устарело");
      }
      const res = await joinTeam(env, user, team, now);
      if (chatId && messageId) {
        await editMessage(env, chatId, messageId, res === "already" ? `Вы уже в команде <b>${esc(team.name)}</b>.` : `👥 Вы в команде <b>${esc(team.name)}</b> ✅\nНовые дела она не видит. Открыть дело команде — кнопкой «👥 Команде» в его карточке (нажмите номер дела в «📋 Дела на сегодня»). Лента команды — в приложении (/app).`);
      }
      if (res === "joined" && !user.tz_set) await askTz(env, user);
      return answer(res === "already" ? "Вы уже в команде" : "Готово");
    }

    // Черновик из фразы: сохранить / отменить / убрать пункт из списка
    const draftMatch = /^([cxr]):(\d+)(?::(\d+))?$/.exec(data);
    if (draftMatch) {
      const row = await env.DB.prepare(`SELECT id, data FROM drafts WHERE id = ?1 AND user_id = ?2`).bind(Number(draftMatch[2]), user.id).first<{ id: number; data: string }>();
      if (!row) {
        if (chatId && messageId) await editKeyboard(env, chatId, messageId, { inline_keyboard: [] });
        return answer("Уже обработано");
      }
      const parsedData = (await decJson<DraftData>(env, user.id, row.data))!;
      if (isAction(parsedData)) {
        if (draftMatch[1] === "r") return answer();
        await env.DB.prepare(`DELETE FROM drafts WHERE id = ?1`).bind(row.id).run();
        await closeDialog(env, user.id);
        if (draftMatch[1] === "x") {
          await sendDayList(env, user, now);
          return answer("Отменено, ничего не меняю");
        }
        const fresh = (await getUser(env.DB, user.id))!;
        const done = await runAction(env, fresh, parsedData, now);
        // Подтверждение убрано, итог — коротко над обновлённым списком дня
        await clearCardInput(env, user.id);
        await showScreen(env, user.id, withNotice(await dayView(env, fresh, now), done.text.split("\n\n")[0]));
        return answer(done.toast);
      }
      const items = draftItems(parsedData);

      if (draftMatch[1] === "r") {
        const idx = Number(draftMatch[3]);
        if (!(idx >= 0 && idx < items.length)) return answer();
        const [removed] = items.splice(idx, 1);
        if (!items.length) {
          await env.DB.prepare(`DELETE FROM drafts WHERE id = ?1`).bind(row.id).run();
          await closeDialog(env, user.id);
          await sendDayList(env, user, now);
          return answer("Все пункты убраны, ничего не сохранено");
        }
        await env.DB.prepare(`UPDATE drafts SET data = ?1 WHERE id = ?2`).bind(await encJson(env, user.id, draftData(items)), row.id).run();
        if (chatId && messageId) await editMessage(env, chatId, messageId, draftText(items), draftKeyboard(env, row.id, items));
        return answer(`Убрано: ${removed.title}`.slice(0, 190));
      }

      await env.DB.prepare(`DELETE FROM drafts WHERE id = ?1`).bind(row.id).run();
      // Черновик убираем из чата; список дня обновляется на месте
      await closeDialog(env, user.id);
      if (draftMatch[1] === "x") {
        await sendDayList(env, user, now);
        return answer("Отменено, ничего не сохранил");
      }

      const fresh = (await getUser(env.DB, user.id))!;
      if (items.every(isBacklogItem)) {
        const { saved, skipped, left } = await insertBacklog(env, fresh, items, now);
        // Экран — бэклог; о пропущенных повторах и лимите говорим всплывашкой
        await showScreen(env, user.id, await backlogView(env, fresh));
        const notes = [saved.length ? `🗂 В бэклог: ${saved.length} ${plural(saved.length, ["дело", "дела", "дел"])}` : "Ничего не добавлено"];
        if (skipped.length) notes.push(`уже были: ${skipped.length}`);
        if (left > 0) notes.push(`не поместились (лимит ${LIMITS.reminders}): ${left}`);
        return answer(notes.join(", "));
      }
      const { saved, failed } = await saveDraft(env, fresh, items, now);
      // Сохранили — экран снова показывает список дня, а что и когда сохранено, видно во всплывашке
      if (failed.length) {
        const failText = failed.map((f) => `⚠️ <b>${esc(f.item.title)}</b>: ${esc(f.error.toLowerCase())}`).join("\n");
        await screenNote(env, user.id, `${saved.length ? `✅ Сохранено ${saved.length} из ${items.length}` : "Ничего не сохранено"}\n\n${failText}`);
      } else {
        await sendDayList(env, fresh, now);
      }
      if (!saved.length) return answer(failed[0]?.error.slice(0, 190) ?? "Не сохранено");
      const when = (item: ParsedItem, next: number | null) => (next ? fmtNext(item.rule, next, fresh.tz, now) : describeRule(item.rule));
      if (saved.length === 1 && !failed.length) return answer(`✅ ${saved[0].item.title} — ${when(saved[0].item, saved[0].next)}`.slice(0, 190));
      return answer(failed.length ? `Сохранено ${saved.length} из ${items.length}` : `✅ Сохранено: ${remindersWord(saved.length)}`);
    }

    if (data === "ringnew") {
      if (chatId && messageId) await rotateRing(env, user, chatId, messageId);
      return answer("Новая ссылка готова — вставьте её в приложении Pebble");
    }

    // «✖️ Закрыть» под диалогом (ошибка, вопрос «когда?»): убрать его, список дня остаётся
    if (data === "dlx") {
      await closeDialog(env, user.id);
      const pending = await readPending(env, user, now);
      if (pending?.msg === messageId) await setPending(env, user.id, null);
      return answer();
    }

    // «📋 Дела на сегодня» под сообщением «Добавил на сегодня» — тот же список, что у кнопки под полем ввода
    if (data === "tdl") {
      await sendDayList(env, user, now);
      return answer();
    }

    // Вопрос про дубль: перенести старое, открыть его или создать новое
    const dup = /^dp([twon])(?::(\d+))?$/.exec(data);
    if (dup) {
      const pending = await readPending(env, user, now);
      if (!pending?.undated?.length || pending.msg !== messageId) {
        if (chatId && messageId) await editKeyboard(env, chatId, messageId, { inline_keyboard: [] });
        return answer("Этот вопрос устарел — напишите дело заново");
      }
      const op = dup[1];
      // «Создать новое» — тот же вопрос «Когда сделать?», что у дел без срока, на месте этого
      if (op === "n") {
        await askWhen(env, user, pending.text, "", pending.undated, now);
        return answer();
      }
      const id = Number(dup[2]);
      const r = await getReminder(env, user.id, id);
      await setPending(env, user.id, null);
      await closeDialog(env, user.id);
      if (!r) return answer("Этого дела больше нет");
      if (op === "o") {
        await openCard(env, user, id, null, "day", 0, now);
        return answer();
      }
      const today = localDay(now, user.tz);
      const next: Rule = op === "t" ? { type: "once", date: fmtDay(today), allDay: true } : { type: "once", date: fmtDay(weekStart(today)), week: true };
      await saveReminder(env, user, { title: r.title, note: r.note, categoryId: r.category_id, rule: next, nagEvery: r.nag_every, nagMax: r.nag_max, enabled: true }, r.id, now);
      await sendDayList(env, (await getUser(env.DB, user.id))!, now);
      return answer(op === "t" ? "Взято на сегодня 📌" : "Взято на неделю 🗓");
    }

    // «Сделать сегодня» / «Сделать на этой неделе» под вопросом «Когда напомнить?»
    if (data === "tdy" || data === "twk" || data === "tbl") {
      const toWeek = data === "twk";
      const toBacklog = data === "tbl";
      const pending = await readPending(env, user, now);
      if (!pending?.undated?.length || pending.msg !== messageId) {
        if (chatId && messageId) await editKeyboard(env, chatId, messageId, { inline_keyboard: [] });
        return answer("Этот вопрос устарел — напишите дела заново");
      }
      await setPending(env, user.id, null);
      await closeDialog(env, user.id);
      const fresh = (await getUser(env.DB, user.id))!;
      const date = fmtDay(localDay(now, fresh.tz));
      const rule: Rule = toBacklog ? { type: "once", backlog: true } : toWeek ? { type: "once", date: fmtDay(weekStart(localDay(now, fresh.tz))), week: true } : { type: "once", date, allDay: true };
      let items: ParsedItem[] = pending.undated.map((title) => ({ title, rule, persistent: false }));
      if (toBacklog) items = await categorize(env, fresh, items);
      const { saved, failed } = await saveDraft(env, fresh, items, now);
      // Вопрос в экране сменяется списком дня (или бэклогом), а итог — всплывашкой
      if (failed.length) {
        const failText = failed.map((f) => `⚠️ <b>${esc(f.item.title)}</b>: ${esc(f.error.toLowerCase())}`).join("\n");
        await screenNote(env, user.id, `${saved.length ? `✅ Добавлено ${saved.length} из ${items.length}` : "Ничего не добавлено"}\n\n${failText}`);
      } else if (toBacklog) {
        await showScreen(env, user.id, await backlogView(env, fresh));
      } else {
        await sendDayList(env, fresh, now);
      }
      if (!saved.length) return answer(failed[0]?.error.slice(0, 190) ?? "Не добавлено");
      return answer(toBacklog ? "Добавлено в бэклог 🗂" : toWeek ? "Добавлено на неделю 🗓" : "Добавлено на сегодня 📌");
    }

    // Карточки дел: открыть из списка и действия в карточке
    // «✏️ Другая сумма» под отмеченным денежным делом: ждём число сообщением
    const paid = /^\$:(\d+)$/.exec(data);
    if (paid) {
      const occ = await getOcc(env, Number(paid[1]));
      const m = occ && occ.user_id === user.id ? parseMoney(occ.money) : null;
      if (!occ || !m) return answer("Напоминание не найдено");
      await setMoneyPending(env, user.id, { occ: occ.id, at: now });
      const om = parseOccMoney(occ.omoney);
      const expected = om?.paid ?? om?.amount ?? (m.to ? null : m.amount);
      const cur = om?.cur ?? m.to ?? m.cur;
      await sendMessage(
        env,
        user.id,
        `${m.dir === "pay" ? "Сколько заплатили" : "Сколько получили"} за «<b>${esc(occ.title)}</b>»?${expected ? ` Сейчас записано ${fmtMoney(expected, cur)}.` : ""}\nПришлите число, например <code>1200</code> или <code>1200,50</code>.`,
        { inline_keyboard: [[{ text: "✖️ Отмена", callback_data: "$c" }]] },
      );
      return answer();
    }
    if (data === "$c") {
      await setMoneyPending(env, user.id, null);
      if (chatId && messageId) await editMessage(env, chatId, messageId, "Хорошо, сумму не меняю.");
      return answer();
    }

    // Стрелки под списком дня: соседний день в том же сообщении
    const nav = /^D:(\d+)$/.exec(data);
    if (nav) {
      const v = await dayView(env, user, now, Number(nav[1]));
      if (chatId && messageId) await editMessage(env, chatId, messageId, v.text, v.keyboard);
      return answer();
    }

    if (/^[OVKCBY]:/.test(data) || data === "bl") {
      const res = await handleCardButton(env, user, data, chatId, messageId, now);
      if (res !== null) return answer(res);
    }
    // Список дел и настройки прямо в чате
    if (/^[LVTXYZ]:/.test(data)) {
      if (!chatId || !messageId) return answer();
      return answer(await handleListButton(env, user, data, chatId, messageId, now));
    }
    if (data.startsWith("G:")) {
      if (!chatId || !messageId) return answer();
      const res = await handleCategoryButton(env, user, data, chatId, messageId);
      if (res !== "settings") return answer(res);
      const v = settingsView(env, (await getUser(env.DB, user.id))!);
      await editMessage(env, chatId, messageId, v.text, v.keyboard);
      return answer();
    }
    if (data.startsWith("S:")) {
      const res = await handleSettingsButton(env, user, data);
      if (res === "tz") {
        await askTz(env, user);
        return answer();
      }
      const fresh = (await getUser(env.DB, user.id))!;
      const v = settingsView(env, fresh);
      if (chatId && messageId) await editMessage(env, chatId, messageId, v.text, v.keyboard);
      return answer(res);
    }

    // Ввод замеров в чате
    if (data === "mk" || data === "mf") return answer(await handleMeasureButton(env, user, data, now, defer));

    // Запись чтения в чате: выбор книги, быстрый ответ страницей, отмена
    if (/^r[bac](:|$)/.test(data)) {
      if (chatId && messageId) await editKeyboard(env, chatId, messageId, { inline_keyboard: [] });
      return answer(await handleReadButton(env, user, data, now, defer));
    }

    // Действия с пришедшим напоминанием
    const m = /^([dsbzmpnwq]):(\d+)(?::(\d+))?$/.exec(data);
    if (!m) return answer();
    const occ = await getOcc(env, Number(m[2]));
    if (!occ || occ.user_id !== user.id) {
      // Дело удалили или перенесли, а сообщение осталось — закрыть его всё равно можно
      if (m[1] === "q" && chatId && messageId) {
        const r = await deleteMessage(env, chatId, messageId);
        if (!r.ok) await editKeyboard(env, chatId, messageId, { inline_keyboard: [] });
        return answer();
      }
      return answer("Напоминание не найдено");
    }

    switch (m[1]) {
      case "d": {
        // Напоминание убирается из чата, а похвала (если будет) появится над списком в экране
        // Похвала ждёт, пока экран покажет список, — иначе список её затрёт
        let listShown!: () => void;
        const ready = new Promise<void>((r) => (listShown = r));
        const onPraise = async (p: string) => {
          await ready;
          await showScreen(env, user.id, withNotice(await dayView(env, user, Date.now()), `✅ ${esc(occ.title)}\n<i>${esc(p)}</i>`));
        };
        let job: Promise<unknown> | null = null;
        const res = await markDone(env, occ, now, (j) => (job = j), { remove: true, onPraise });
        // Следом — свежий список на сегодня: главный экран, где видно, что осталось
        if (res === "done") await sendDayList(env, user, now);
        listShown();
        if (job) {
          if (defer) defer(job);
          else await job;
        }
        const share = doneShareToast(occ);
        return answer(res === "done" ? `Отмечено ✅${share ? `\n${share}` : ""}`.slice(0, 190) : "Уже закрыто");
      }
      case "w": {
        // Видимость для команды прямо в напоминании — следующий вариант по кругу
        if (!["pending", "active", "snoozed"].includes(occ.state)) return answer("Напоминание уже закрыто — видимость можно поменять в карточке дела");
        const n = nextShare(shareOfRow(occ), !!occ.cat_name);
        await saveShare(env.DB, occ.reminder_id, n);
        Object.assign(occ, { share_hide: n.hide, share_cat: n.cat, share_title: n.title });
        if (chatId && messageId) {
          const v =
            occ.state === "snoozed" && occ.fire_at
              ? snoozedView(env, occ, occ.fire_at, now)
              : { text: reminderText(occ, occ.nags), keyboard: mainKeyboard(env, occ) };
          await editMessage(env, chatId, messageId, v.text, v.keyboard);
        }
        return answer(shareToast(occ.title, occ.cat_name ? { name: occ.cat_name, color: occ.cat_color } : null, shareOfRow(occ)));
      }
      case "q":
        if (messageId) await closeMessage(env, occ, messageId);
        return answer();
      case "n":
        await postponeAllDay(env, occ, now, { remove: true });
        return answer("Перенесено на завтра ➡️");
      case "s":
        if (chatId && messageId) await editKeyboard(env, chatId, messageId, snoozeKeyboard(env, occ.id));
        return answer();
      case "b":
        if (chatId && messageId) await editKeyboard(env, chatId, messageId, mainKeyboard(env, occ));
        return answer();
      case "m":
        if (occ.state === "done") return answer("Этот замер уже внесён");
        if (chatId && messageId) await editKeyboard(env, chatId, messageId, { inline_keyboard: [] });
        await startMeasure(env, user, occ.id, now);
        return answer();
      case "p":
        if (chatId && messageId) await editKeyboard(env, chatId, messageId, { inline_keyboard: [] });
        await startReading(env, user, occ.id, now);
        return answer();
      case "z": {
        const minutes = Number(m[3]);
        if (!(minutes > 0 && minutes <= 7 * 1440)) return answer();
        // Отсчитываем от текущей минуты, без секунд
        const until = Math.floor(now / 60_000) * 60_000 + minutes * 60_000;
        await snooze(env, occ, until, now, { remove: true });
        return answer(`Отложено на ${minutes >= 1440 ? "сутки" : minutes >= 60 ? `${minutes / 60} ч` : `${minutes} мин`}`);
      }
    }
    return answer();
  } catch (e) {
    if (e instanceof UserError) return answer(e.message);
    console.error("callback failed", data, e);
    return answer("Что-то пошло не так");
  }
}

