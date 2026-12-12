/**
 * Карточка дела в чате: открывается в экране (screen.ts) на месте списка — плана на день, бэклога или /list.
 * Показывает все настройки дела и меняет их кнопками; «Закрыть» возвращает экран к списку.
 */
import { colorEmoji } from "../../shared/colors";
import { dayParts, describeRule, fmtDateRu, fmtDay, weekStart, fmtMinutes, fmtNext, localDay, localMinutes, localToUtc, parseDate, type Rule } from "../../shared/schedule";
import { dayPlan, openLink, takeParseQuota } from "./bot";
import { listView } from "./chat";
import { enc } from "./crypto";
import { decReminders, deleteReminder, getCategory, getReminder, listCategories, timeless, markOnceEarly, markWeekDone, saveReminder, setEnabled, UserError, weekDone } from "./db";
import { getOcc, canPostpone, isAllDay, markDone, postponeAllDay } from "./notify";
import { praiseAfterDone } from "./praise";
import { moneyLine, parseMoney } from "./money";
import { aiOn } from "./ai";
import { ruleOffline } from "./offline";
import { parseReminder } from "./parse";
import { nextShare, saveShare, shareButton, shareLine, shareOfRow, shareToast } from "./share";
import { ESTIMATES, estimateMark, fmtEstimate } from "./estimate";
import { deleteMessage, editMessage, esc, sendMessage, tg, type Keyboard } from "./telegram";
import { showScreen, tidy, withNotice } from "./screen";
import { LIMITS, NAG_DEFAULT, type Env, type ReminderRow, type UserRow } from "./types";

/** Сколько карточка ждёт ответ текстом (новое название, заметку, расписание) */
export const CARD_INPUT_MS = 15 * 60_000;
const TEXT_MODES = ["title", "rule"];

interface CardRow {
  id: number;
  user_id: number;
  reminder_id: number;
  message_id: number | null;
  list_message_id: number | null;
  /** backlog — экран «Бэклог», list_arg — backlogArg(категория, страница) */
  list_kind: "day" | "list" | "backlog";
  list_arg: number;
  mode: string | null;
  pending: string | null;
  mode_at: number | null;
}

type View = { text: string; keyboard: Keyboard };

// ---------- Список на день с кнопками ----------

/** Сколько кнопок-номеров в ряду */
const DAY_COLS = 5;

export async function dayView(env: Env, user: UserRow, now: number, day?: number): Promise<View> {
  const plan = await dayPlan(env, user, now, day, true);
  // Короткие кнопки-номера по 5 в ряд: список компактнее, чем кнопка на каждое дело
  const rows: unknown[][] = [];
  plan.items.forEach((i, n) => {
    if (n % DAY_COLS === 0) rows.push([]);
    rows.at(-1)!.push({ text: String(n + 1), callback_data: `O:${plan.day}:${i.id}` });
  });
  // Стрелки на вчера и завтра — листают дни в этом же сообщении
  const today = localDay(now, user.tz);
  const name = (d: number) => (d === today ? "Сегодня" : d === today - 1 ? "Вчера" : d === today + 1 ? "Завтра" : fmtDateRu(d, dayParts(d).y !== dayParts(today).y));
  rows.push([
    { text: `◀️ ${name(plan.day - 1)}`, callback_data: `D:${plan.day - 1}` },
    { text: `${name(plan.day + 1)} ▶️`, callback_data: `D:${plan.day + 1}` },
  ]);
  // «Бэклог» и «Дела на сегодня» — вкладками в нижней клавиатуре, под списком не дублируем
  const hint = plan.items.length ? "\n\n<i>Нажмите на номер дела, чтобы открыть его настройки.</i>" : "";
  return { text: plan.text + hint, keyboard: { inline_keyboard: rows } };
}

// ---------- Бэклог ----------

const BACKLOG_PAGE = 20;
/** Категория (0 — все, -1 — без категории) и страница экрана «Бэклог» — одним числом для кнопок и карточки */
const backlogArg = (cat: number, page: number) => page * 10_000_000 + cat + 1;
const fromBacklogArg = (arg: number) => ({ cat: (arg % 10_000_000) - 1, page: Math.floor(arg / 10_000_000) });

export async function backlogView(env: Env, user: UserRow, arg = backlogArg(0, 0)): Promise<View> {
  const { cat, page } = fromBacklogArg(arg);
  const { results: all } = await env.DB.prepare(
    `SELECT id, title, category_id, estimate FROM reminders WHERE user_id = ?1 AND deleted_at IS NULL AND enabled = 1 AND rule LIKE '%"backlog":true%' ORDER BY COALESCE(backlog_at, created_at) DESC, id DESC`,
  )
    .bind(user.id)
    .all<{ id: number; title: string; category_id: number | null; estimate: number | null }>();
  await decReminders(env, all, user.id);
  const cats = (await listCategories(env, user.id)) as { id: number; name: string; color: string }[];
  const catOf = new Map(cats.map((c) => [c.id, c]));
  const rows: unknown[][] = [];
  if (!all.length) {
    return {
      text: "<b>🗂 Бэклог</b>\n\nПока пусто. Напишите «когда-нибудь …» или нажмите «🗂 В бэклог», когда бот спросит, когда напомнить.",
      keyboard: { inline_keyboard: [] },
    };
  }
  // Фильтры по категориям — только те, где есть дела
  const count = new Map<number, number>();
  for (const r of all) count.set(r.category_id && catOf.has(r.category_id) ? r.category_id : -1, (count.get(r.category_id && catOf.has(r.category_id) ? r.category_id : -1) ?? 0) + 1);
  const chips = [{ id: 0, label: `Все ${all.length}` }];
  for (const c of cats) if (count.get(c.id)) chips.push({ id: c.id, label: `${colorEmoji(c.color)} ${c.name} ${count.get(c.id)}` });
  if (count.get(-1) && chips.length > 1) chips.push({ id: -1, label: `Без категории ${count.get(-1)}` });
  if (chips.length > 2) {
    for (let i = 0; i < chips.length; i += 3) rows.push(chips.slice(i, i + 3).map((c) => ({ text: `${c.id === cat ? "✓ " : ""}${c.label}`.slice(0, 40), callback_data: `B:${backlogArg(c.id, 0)}` })));
  }
  const shown = all.filter((r) => cat === 0 || (cat === -1 ? !(r.category_id && catOf.has(r.category_id)) : r.category_id === cat));
  const pages = Math.max(1, Math.ceil(shown.length / BACKLOG_PAGE));
  const p = Math.max(0, Math.min(pages - 1, page));
  const slice = shown.slice(p * BACKLOG_PAGE, (p + 1) * BACKLOG_PAGE);
  const width = String(slice.length).length;
  const lines = slice.map((r, i) => {
    const c = r.category_id ? catOf.get(r.category_id) : undefined;
    return `${openLink(env, `y_${backlogArg(cat, p)}_${r.id}`, `${colorEmoji(c?.color)} <b>${String(i + 1).padStart(width, "\u2007")}.</b>`)} ${esc(r.title)}${estimateMark(r.estimate)}`;
  });
  const curArg = backlogArg(cat, p);
  slice.forEach((r, i) => {
    if (i % DAY_COLS === 0) rows.push([]);
    rows.at(-1)!.push({ text: String(i + 1), callback_data: `Y:${curArg}:${r.id}` });
  });
  // Листалка страниц — первой строкой кнопок, сразу под списком, над категориями
  if (pages > 1) {
    const nav: unknown[] = [];
    if (p > 0) nav.push({ text: "◀️", callback_data: `B:${backlogArg(cat, p - 1)}` });
    nav.push({ text: `${p + 1} / ${pages}`, callback_data: `B:${curArg}` });
    if (p < pages - 1) nav.push({ text: "▶️", callback_data: `B:${backlogArg(cat, p + 1)}` });
    rows.unshift(nav);
  }
  const filter = cat > 0 ? ` · ${esc(catOf.get(cat)?.name ?? "")}` : cat === -1 ? " · без категории" : "";
  const head = `<b>🗂 Бэклог</b> · ${shown.length}${filter}`;
  return {
    text: `${head}\n\n${lines.join("\n")}\n\n<i>Нажмите номер, чтобы взять дело на сегодня или на неделю.</i>`,
    keyboard: { inline_keyboard: rows },
  };
}

// ---------- Карточка ----------

const getCard = (env: Env, userId: number, id: number) => env.DB.prepare(`SELECT * FROM cards WHERE id = ?1 AND user_id = ?2`).bind(id, userId).first<CardRow>();

const setMode = (env: Env, id: number, mode: string | null, now: number, pending: unknown = null) =>
  env.DB.prepare(`UPDATE cards SET mode = ?1, pending = ?2, mode_at = ?3 WHERE id = ?4`)
    .bind(mode, pending === null ? null : JSON.stringify(pending), mode ? now : null, id)
    .run();

/** Сбросить ожидание ввода у всех карточек и закрыть карточки под списком — например, когда человек отправил команду */
export async function clearCardInput(env: Env, userId: number) {
  await env.DB.prepare(`UPDATE cards SET mode = NULL, pending = NULL, mode_at = NULL WHERE user_id = ?1 AND mode IS NOT NULL`).bind(userId).run();
  await closeCards(env, userId);
}

/** Карточка отдельным сообщением под списком (а не на месте списка) */
const separate = (card: CardRow) => !!card.message_id && !!card.list_message_id && card.list_message_id !== card.message_id;

/** Убрать карточку под списком: сообщение — из чата, а список снова последний в чате */
async function dropCardMessage(env: Env, userId: number, card: CardRow) {
  const res = await deleteMessage(env, userId, card.message_id!);
  if (!res.ok) await tg(env, "editMessageText", { chat_id: userId, message_id: card.message_id, text: "Закрыто", reply_markup: { inline_keyboard: [] } });
  await env.DB.prepare(`UPDATE users SET last_msg = ?1 WHERE id = ?2 AND last_msg = ?3`).bind(card.list_message_id, userId, card.message_id).run();
}

/** Закрыть все открытые карточки под списками — под списком одна карточка */
async function closeCards(env: Env, userId: number) {
  const { results } = await env.DB.prepare(
    `SELECT * FROM cards WHERE user_id = ?1 AND message_id IS NOT NULL AND list_message_id IS NOT NULL AND message_id != list_message_id`,
  )
    .bind(userId)
    .all<CardRow>();
  for (const c of results) {
    await dropCardMessage(env, userId, c);
    await env.DB.prepare(`DELETE FROM cards WHERE id = ?1`).bind(c.id).run();
  }
}

interface Context {
  r: ReminderRow;
  cat: { id: number; name: string; color: string } | null;
}

async function context(env: Env, user: UserRow, reminderId: number): Promise<Context | null> {
  const r = await getReminder(env, user.id, reminderId);
  if (!r) return null;
  const cat = r.category_id
    ? await getCategory(env, user.id, r.category_id)
    : null;
  return { r, cat };
}

/** Видимость дела для команды — общие функции из share.ts */
const visOf = (c: Context) => shareOfRow(c.r);
const teamLine = (c: Context) => shareLine(c.r.title, c.cat, visOf(c));
const teamButton = (c: Context) => shareButton(c.r.title, c.cat, visOf(c));

/** Дело на неделю, ещё не отмеченное: true. Не недельное — null. */
async function weekOpen(env: Env, user: UserRow, r: ReminderRow): Promise<boolean | null> {
  const rule = JSON.parse(r.rule) as Rule;
  if (!rule.week) return null;
  return !(await weekDone(env, r.id, localToUtc(parseDate(rule.date)!, 0, user.tz)));
}

function body(user: UserRow, c: Context, now: number, week: boolean | null = null): string {
  const { r } = c;
  // Заметка живёт только в приложении — в чате главное само дело
  const lines = [`<b>${esc(r.title)}</b>`, ""];
  lines.push(`🕐 ${esc(describeRule(JSON.parse(r.rule) as Rule))}`);
  const money = parseMoney(r.money);
  if (money) lines.push(moneyLine(money));
  // Бэклог и неделя уже названы в строке «🕐» — подсказок не нужно; у отмеченного дела недели — «Сделано»
  if ((JSON.parse(r.rule) as Rule).backlog) {
    /* ничего */
  } else if (week !== null) {
    if (!week) lines.push("✅ Сделано");
  }
  else if (!r.enabled) lines.push("🔕 Не напоминаю, пока не включите");
  // У разового дела дата уже в строке «🕐», а «Ближайшее» и «Больше не сработает» — только про повторы
  else if ((JSON.parse(r.rule) as Rule).type !== "once") {
    lines.push(r.next_at ? `⏭ Ближайшее: ${fmtNext(JSON.parse(r.rule) as Rule, r.next_at, user.tz, now)}` : "⏭ Больше не сработает");
  }
  lines.push(c.cat ? `🏷 ${colorEmoji(c.cat.color)} ${esc(c.cat.name)}` : "🏷 Без категории");
  if (!timeless(JSON.parse(r.rule) as Rule)) lines.push(r.nag_every ? `🔁 Настойчиво: каждые ${r.nag_every} мин, до ${r.nag_max} раз` : "🔁 Настойчивый режим выключен");
  if ((r.kind ?? "task") === "task") lines.push(teamLine(c));
  else lines.push(r.kind === "read" ? "📖 Напоминание трекера чтения" : "📏 Напоминание о замерах");
  return lines.join("\n");
}

async function cardView(env: Env, user: UserRow, card: CardRow, now: number, notice = ""): Promise<View> {
  const c = await context(env, user, card.reminder_id);
  const k = (op: string) => `K:${card.id}:${op}`;
  if (!c) return { text: "Этого напоминания больше нет.", keyboard: { inline_keyboard: [[{ text: "✖️ Закрыть", callback_data: k("x") }]] } };
  const week = await weekOpen(env, user, c.r);
  const pend = await pendingOcc(env, c.r.id, now);
  const late = pend?.late ? `\n⏰ Не отмечено ${fmtDateRu(localDay(pend.due, user.tz))} — можно закрыть сейчас` : "";
  const base = body(user, c, now, week) + late + (notice ? `\n\n⚠️ ${notice}` : "");
  const back = { text: "← Назад", callback_data: k("v") };
  // Из настроек дела — назад в окно «Изменить»
  const toEdit = { text: "← Назад", callback_data: k("em") };
  const cancel = { text: "✖️ Отмена", callback_data: k("em") };

  switch (card.mode) {
    case "edit": {
      const rows: unknown[][] = [
        [
          { text: "✏️ Название", callback_data: k("t") },
          { text: "🕐 Расписание", callback_data: k("s") },
        ],
        [{ text: "🏷 Категория", callback_data: k("c") }],
      ];
      // Отдельной строкой на всю ширину: в половине строки Telegram Desktop обрезает надпись. У дел без времени — не нужен
      if (!timeless(JSON.parse(c.r.rule) as Rule)) rows.push([{ text: c.r.nag_every ? "🔁 Настойчивый режим: вкл" : "🔁 Настойчивый режим: выкл", callback_data: k("p") }]);
      // Переносы (Сегодня, Завтра, Неделя, Бэклог) — в самой карточке
      // Пауза имеет смысл, только пока дело ещё может прийти
      const finished = c.r.enabled && !c.r.next_at;
      if (!c.r.enabled) rows.push([{ text: "🔔 Напоминать снова", callback_data: k("e") }]);
      else if (!finished) rows.push([{ text: "🔕 Не напоминать", callback_data: k("e") }]);
      rows.push([back]);
      return { text: `${base}\n\n✏️ <b>Что изменить?</b>`, keyboard: { inline_keyboard: rows } };
    }
    case "title":
      return { text: `${base}\n\n✏️ <b>Пришлите новое название</b> одним сообщением.`, keyboard: { inline_keyboard: [[cancel]] } };
    case "rule":
      return {
        text: `${base}\n\n🕐 <b>Напишите новое расписание словами</b>, например: «по будням в 8», «каждый день в 9 и 21», «завтра в 15:30».`,
        keyboard: { inline_keyboard: [[cancel]] },
      };
    case "confirm": {
      const rule = (JSON.parse(card.pending ?? "{}") as { rule?: Rule }).rule;
      if (!rule) break;
      return {
        text: `${base}\n\nИзменить расписание?\nБыло: ${esc(describeRule(JSON.parse(c.r.rule) as Rule))}\nСтанет: <b>${esc(describeRule(rule))}</b>`,
        keyboard: {
          inline_keyboard: [
            [
              { text: "✅ Изменить", callback_data: k("sy") },
              cancel,
            ],
          ],
        },
      };
    }
    case "cat": {
      const cats = await listCategories(env, user.id);
      const btns = cats.map((x) => ({ text: `${x.id === c.r.category_id ? "✓ " : ""}${colorEmoji(x.color)} ${x.name}`.slice(0, 40), callback_data: k(`cs:${x.id}`) }));
      const rows: unknown[][] = [];
      for (let i = 0; i < btns.length; i += 2) rows.push(btns.slice(i, i + 2));
      rows.push([{ text: `${c.r.category_id ? "" : "✓ "}Без категории`, callback_data: k("cs:0") }]);
      rows.push([toEdit]);
      return { text: `${base}\n\n🏷 <b>Выберите категорию</b>${cats.length ? "" : "\nКатегорий пока нет — их можно завести в приложении (/app)."}`, keyboard: { inline_keyboard: rows } };
    }
  }

  const rows: unknown[][] = [];
  const task = (c.r.kind ?? "task") === "task";
  // Видимость — первой: перед «Сделано» её видно и не пропустишь
  if (task) {
    rows.push([{ text: teamButton(c), callback_data: k("vs") }]);
    // Оценка времени; ничего не отмечено — ещё не оценили
    rows.push(ESTIMATES.map((m) => ({ text: `${c.r.estimate === m ? "✓ " : ""}${fmtEstimate(m)}`, callback_data: k(`es:${m}`) })));
  }
  const rule = JSON.parse(c.r.rule) as Rule;
  // Что отмечает «Сделано»: дело бэклога, недели, пришедшее напоминание или разовое, которое ещё не пришло
  const doneOp = !task ? null : rule.backlog ? "bd" : week !== null ? (week ? "wd" : null) : pend ? "ok" : c.r.enabled && c.r.next_at && rule.type === "once" ? "ea" : null;
  // Переносы между списками — у разовых дел, пока они не закрыты. Надписи с предлогами («В бэклог»), чтобы не путать с вкладкой «Бэклог»
  if (task && rule.type === "once" && (rule.backlog || week || doneOp)) {
    const today = localDay(now, user.tz);
    if (rule.backlog || rule.week) {
      rows.push([
        { text: "📌 На сегодня", callback_data: k("gt") },
        { text: "➡️ На завтра", callback_data: k("gm") },
        rule.backlog ? { text: "🗓 На неделю", callback_data: k("gw") } : { text: "🗂 В бэклог", callback_data: k("gb") },
      ]);
    } else {
      // «Завтра» — следующий день после даты дела; у забытого вчерашнего это «Сегодня»
      const target = shiftTarget(user, rule, now, pend?.late ? localDay(pend.due, user.tz) : undefined);
      const label = target === today ? "📌 На сегодня" : target === today + 1 ? "➡️ На завтра" : `➡️ На ${fmtDateRu(target)}`;
      rows.push([
        { text: label, callback_data: k("gm") },
        { text: "🗓 На неделю", callback_data: k("gw") },
        { text: "🗂 В бэклог", callback_data: k("gb") },
      ]);
    }
  }
  // Название, расписание, категория, настойчивый режим и пауза — в окне «Изменить»
  rows.push([
    { text: "✏️ Изменить", callback_data: k("em") },
    // Подтверждение — на той же кнопке: карточка не меняется, второе нажатие удаляет
    card.mode === "del" ? { text: "❗ Точно удалить?", callback_data: k("dy") } : { text: "🗑 Удалить", callback_data: k("d") },
  ]);
  // «Сделано» — внизу, рядом с «Закрыть»
  rows.push(doneOp ? [{ text: "✅ Сделано", callback_data: k(doneOp) }, { text: "✖️ Закрыть", callback_data: k("x") }] : [{ text: "✖️ Закрыть", callback_data: k("x") }]);
  return { text: base, keyboard: { inline_keyboard: rows } };
}

async function showCard(env: Env, user: UserRow, card: CardRow, now: number, notice = "") {
  if (!card.message_id) return;
  const v = await cardView(env, user, card, now, notice);
  await editMessage(env, user.id, card.message_id, v.text, v.keyboard);
}

/** Обновить список, под которым открыта карточка */
async function refreshList(env: Env, user: UserRow, card: CardRow, now: number) {
  // Карточка открыта в экране на месте списка — список перерисуется, когда карточку закроют
  if (!card.list_message_id || card.list_message_id === card.message_id) return;
  await editMessage(env, user.id, card.list_message_id, ...viewArgs(await listFor(env, user, card, now)));
}

const viewArgs = (v: View) => [v.text, v.keyboard] as const;

/** Список, из которого открыли карточку (без списка — план на сегодня) */
async function listFor(env: Env, user: UserRow, card: CardRow, now: number): Promise<View> {
  if (!card.list_message_id) return dayView(env, user, now);
  if (card.list_kind === "backlog") return backlogView(env, user, card.list_arg);
  if (card.list_kind === "list") return listView(env, user, card.list_arg);
  return dayView(env, user, now, card.list_arg);
}

/** Показать список, из которого открыли карточку (с заметкой сверху): на месте, если карточка была под ним */
async function showList(env: Env, user: UserRow, card: CardRow, now: number, notice = "") {
  const v = await listFor(env, user, card, now);
  const view = notice ? withNotice(v, notice) : v;
  if (separate(card)) {
    const r = await editMessage(env, user.id, card.list_message_id!, view.text, view.keyboard);
    if (r.ok || /not modified/.test(r.description ?? "")) return;
  }
  await showScreen(env, user.id, view);
}

/** Заметка над списком: что сделали с делом */
const didNote = (title: string, what: string) => `<i>${esc(title)} — ${what}</i>`;

/** Карточка закрыта — карточка под списком уходит из чата, а список обновляется (с заметкой, что произошло) */
async function backToList(env: Env, user: UserRow, card: CardRow, now: number, notice = "") {
  await update(env, `DELETE FROM cards WHERE id = ?1`, card.id);
  if (separate(card)) await dropCardMessage(env, user.id, card);
  await showList(env, user, card, now, notice);
}

/** Дело закрыто на сегодня («Сделано», «На завтра», взято из бэклога) — экран возвращается к списку */
const closeToDayList = backToList;

/** Дело отмечено без пришедшего напоминания (на неделе, из бэклога): экран — к списку, похвала — над ним */
async function praiseAfterList(env: Env, user: UserRow, card: CardRow, title: string, occId: number | null, now: number, notice = "") {
  const o = occId ? await getOcc(env, occId) : null;
  const { listShown, onPraise } = praiseGate(env, user, card, title);
  const job = o ? praiseAfterDone(env, o, "", now, Math.random(), undefined, onPraise) : null;
  await closeToDayList(env, user, card, now, notice);
  listShown();
  if (job) await job;
}

export async function openCard(env: Env, user: UserRow, reminderId: number, listMessageId: number | null, kind: CardRow["list_kind"], arg: number, now: number) {
  // Под списком — одна карточка: прежняя закрывается
  await closeCards(env, user.id);
  // Старые карточки больше не нужны в базе — сообщения о них давно закрыты или ушли вверх
  await env.DB.prepare(`DELETE FROM cards WHERE user_id = ?1 AND created_at < ?2`).bind(user.id, now - 7 * 86_400_000).run();
  const row = await env.DB.prepare(
    `INSERT INTO cards (user_id, reminder_id, list_message_id, list_kind, list_arg, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6) RETURNING *`,
  )
    .bind(user.id, reminderId, listMessageId, kind, arg, now)
    .first<CardRow>();
  // Из списка дня и бэклога — отдельным сообщением под списком: список остаётся на месте
  if (listMessageId && (kind === "day" || kind === "backlog")) {
    const v = await cardView(env, user, row!, now);
    const sent = await sendMessage(env, user.id, v.text, v.keyboard, true);
    if (sent.ok) {
      await env.DB.prepare(`UPDATE cards SET message_id = ?1 WHERE id = ?2`).bind(sent.result!.message_id, row!.id).run();
      return;
    }
  }
  // Остальное (/list, карточка без списка) — в экране, на месте списка
  const msg = await showScreen(env, user.id, await cardView(env, user, row!, now));
  if (msg) await env.DB.prepare(`UPDATE cards SET message_id = ?1, list_message_id = CASE WHEN list_message_id IS NULL THEN NULL ELSE ?1 END WHERE id = ?2`).bind(msg, row!.id).run();
}

const update = (env: Env, sql: string, ...args: unknown[]) => env.DB.prepare(sql).bind(...args).run();

/** Последнее пришедшее, но не отмеченное срабатывание дела */
const openOcc = (env: Env, reminderId: number) =>
  env.DB.prepare(`SELECT id FROM occurrences WHERE reminder_id = ?1 AND state IN ('active','snoozed') ORDER BY due_at DESC LIMIT 1`)
    .bind(reminderId)
    .first<{ id: number }>();

/** Просроченное дело можно закрыть или перенести, если оно пропущено не раньше чем столько дней назад */
const LATE_DAYS = 7;

/**
 * Срабатывание, которое можно закрыть из карточки: пришедшее и не отмеченное,
 * а если такого нет — последнее, пропущенное за неделю (например, дело без времени, которое забыли отметить вчера).
 */
async function pendingOcc(env: Env, reminderId: number, now: number): Promise<{ id: number; late: boolean; due: number } | null> {
  const open = await openOcc(env, reminderId);
  if (open) return { id: open.id, late: false, due: 0 };
  const last = await env.DB.prepare(`SELECT id, state, due_at FROM occurrences WHERE reminder_id = ?1 ORDER BY due_at DESC LIMIT 1`)
    .bind(reminderId)
    .first<{ id: number; state: string; due_at: number }>();
  return last && last.state === "missed" && last.due_at >= now - LATE_DAYS * 86_400_000 ? { id: last.id, late: true, due: last.due_at } : null;
}

/**
 * Куда переносит «следующий день»: на день после даты дела, но не в прошлое.
 * Просроченное (7-е при сегодняшнем 8-м) → сегодня; сегодняшнее → завтра; будущее (20-е) → 21-е.
 * dueDay — день пропущенного срабатывания; без него — дата из расписания (у бэклога и недели — сегодня).
 */
function shiftTarget(user: UserRow, rule: Rule, now: number, dueDay?: number): number {
  const today = localDay(now, user.tz);
  const own = !rule.week && !rule.backlog && rule.date ? parseDate(rule.date) : null;
  return Math.max((dueDay ?? own ?? today) + 1, today);
}

/** Подпись кнопки и всплывашки по дню переноса */
function shiftLabel(user: UserRow, target: number, now: number): { button: string; toast: string } {
  const today = localDay(now, user.tz);
  if (target === today) return { button: "📌 На сегодня", toast: "Перенесено на сегодня 📌" };
  if (target === today + 1) return { button: "➡️ На завтра", toast: "Перенесено на завтра ➡️" };
  return { button: `➡️ На ${fmtDateRu(target)}`, toast: `Перенесено на ${fmtDateRu(target)} ➡️` };
}

/** Похвала над списком: ждёт, пока экран вернётся к списку, иначе список её перекроет */
function praiseGate(env: Env, user: UserRow, card: CardRow, title: string) {
  let listShown!: () => void;
  const ready = new Promise<void>((res) => (listShown = res));
  const onPraise = async (p: string) => {
    await ready;
    await showList(env, user, card, Date.now(), `✅ ${esc(title)}\n<i>${esc(p)}</i>`);
  };
  return { listShown, onPraise };
}

/**
 * Кнопки карточек: O:<день>:<дело> и V:<дело>:<страница> — открыть из списка, C:<дело> — просто открыть,
 * K:<карточка>:<действие> — действия в карточке. Возвращает текст всплывашки; null — не наша кнопка.
 */
export async function handleCardButton(env: Env, user: UserRow, data: string, chatId: number | undefined, messageId: number | undefined, now: number): Promise<string | undefined | null> {
  const open = /^([OV]):(\d+):(\d+)$/.exec(data);
  if (open) {
    const [kind, arg, id] = open[1] === "O" ? (["day", Number(open[2]), Number(open[3])] as const) : (["list", Number(open[3]), Number(open[2])] as const);
    if (!(await getReminder(env, user.id, id))) return "Этого напоминания больше нет";
    await openCard(env, user, id, messageId ?? null, kind, arg, now);
    return;
  }
  // B:<арг> — экран бэклога (фильтр, страница); Y:<арг>:<дело> — карточка из бэклога
  // bl — бэклог отдельным сообщением (из-под списка дня: сам список остаётся)
  if (data === "bl") {
    await clearCardInput(env, user.id);
    await showScreen(env, user.id, await backlogView(env, user));
    return;
  }
  const bl = /^B:(\d+)$/.exec(data);
  if (bl) {
    const v = await backlogView(env, user, Number(bl[1]));
    if (chatId && messageId) await editMessage(env, chatId, messageId, v.text, v.keyboard);
    return;
  }
  const fromBl = /^Y:(\d+):(\d+)$/.exec(data);
  if (fromBl) {
    const id = Number(fromBl[2]);
    if (!(await getReminder(env, user.id, id))) return "Этого напоминания больше нет";
    await openCard(env, user, id, messageId ?? null, "backlog", Number(fromBl[1]), now);
    return;
  }
  // C:<дело> — карточка без списка (например, из сообщения «✅ Изменено»)
  const solo = /^C:(\d+)$/.exec(data);
  if (solo) {
    const id = Number(solo[1]);
    if (!(await getReminder(env, user.id, id))) return "Этого напоминания больше нет";
    await openCard(env, user, id, null, "day", 0, now);
    return;
  }
  const m = /^K:(\d+):(\w+)(?::(\d+))?$/.exec(data);
  if (!m) return null;
  const card = await getCard(env, user.id, Number(m[1]));
  if (!card) {
    if (chatId && messageId) await editMessage(env, chatId, messageId, "Эта карточка устарела. Откройте дело заново из списка.");
    return;
  }
  if (!card.message_id && messageId) card.message_id = messageId;
  const op = m[2];
  const arg = m[3] === undefined ? null : Number(m[3]);

  if (op === "x") {
    await backToList(env, user, card, now);
    return;
  }

  const c = await context(env, user, card.reminder_id);
  if (!c) {
    await showCard(env, user, card, now);
    return "Этого напоминания больше нет";
  }
  const { r } = c;
  const redraw = async (mode: string | null, notice = "") => {
    await setMode(env, card.id, mode, now);
    card.mode = mode;
    await showCard(env, user, card, now, notice);
  };
  /** Изменили настройку — остаёмся в окне «Изменить» (или в главном виде карточки) */
  const changed = async (toast: string, mode: string | null = "edit") => {
    await redraw(mode);
    await refreshList(env, user, card, now);
    return toast;
  };

  switch (op) {
    case "v":
      await redraw(null);
      return;
    case "em":
      await redraw("edit");
      return;
    case "ok":
    case "nt": {
      const row = await pendingOcc(env, r.id, now);
      const o = row && (await getOcc(env, row.id));
      if (!o) return changed("Уже отмечено", null);
      // Пришедшее напоминание убирается из чата; похвала — над списком в экране
      const { listShown, onPraise } = praiseGate(env, user, card, r.title);
      let job: Promise<unknown> | null = null;
      const target = shiftTarget(user, JSON.parse(r.rule) as Rule, now, row.late ? localDay(row.due, user.tz) : undefined);
      if (op === "ok") await markDone(env, o, now, (j) => (job = j), { remove: true, onPraise, late: row.late });
      else await postponeAllDay(env, o, now, { remove: true, late: row.late, day: target });
      const toast = op === "ok" ? "Отмечено ✅" : shiftLabel(user, target, now).toast;
      await closeToDayList(env, user, card, now, didNote(r.title, toast.toLowerCase()));
      listShown();
      if (job) await job;
      return toast;
    }
    case "ea": {
      const doneId = await markOnceEarly(env, user.id, r.id, now);
      if (!doneId) return changed("Уже отмечено", null);
      await praiseAfterList(env, user, card, r.title, doneId, now, didNote(r.title, "отмечено ✅"));
      return "Отмечено ✅";
    }
    case "bt":
    case "bw":
    case "bd":
    case "wb": {
      const rule = JSON.parse(r.rule) as Rule;
      if (op === "wb" ? !rule.week : !rule.backlog) return changed("Уже перенесено", null);
      const today = localDay(now, user.tz);
      const thisWeek: Rule = { type: "once", date: fmtDay(weekStart(today)), week: true };
      const next: Rule = op === "bt" ? { type: "once", date: fmtDay(today), allDay: true } : op === "wb" ? { type: "once", backlog: true } : thisWeek;
      await saveReminder(env, user, { title: r.title, note: r.note, categoryId: r.category_id, rule: next, nagEvery: r.nag_every, nagMax: r.nag_max, enabled: true }, r.id, now);
      // Сделанное из бэклога — как дело этой недели, отмеченное сегодня: попадёт в «Готово»
      const doneId = op === "bd" ? await markWeekDone(env, user.id, r.id, localToUtc(weekStart(today), 0, user.tz), now) : null;
      const toast = { bt: "Взято на сегодня 📌", bw: "Взято на неделю 🗓", bd: "Отмечено ✅", wb: "Вернул в бэклог 🗂" }[op];
      await praiseAfterList(env, user, card, r.title, doneId, now, didNote(r.title, toast.toLowerCase()));
      return toast;
    }
    case "wd":
    case "wt": {
      const rule = JSON.parse(r.rule) as Rule;
      if (!rule.week || !(await weekOpen(env, user, r))) return changed("Уже отмечено", null);
      let doneId: number | null = null;
      if (op === "wd") {
        doneId = await markWeekDone(env, user.id, r.id, localToUtc(parseDate(rule.date)!, 0, user.tz), now);
      } else {
        const today: Rule = { type: "once", date: fmtDay(localDay(now, user.tz)), allDay: true };
        await saveReminder(env, user, { title: r.title, note: r.note, categoryId: r.category_id, rule: today, nagEvery: r.nag_every, nagMax: r.nag_max, enabled: true }, r.id, now);
      }
      const toast = op === "wd" ? "Отмечено ✅" : "Взято на сегодня 📌";
      await praiseAfterList(env, user, card, r.title, doneId, now, didNote(r.title, toast.toLowerCase()));
      return toast;
    }
    case "gw":
    case "gb": {
      // «Неделя» и «Бэклог»: разовое дело переезжает в другой список, пришедшее напоминание убираем из чата
      const rule = JSON.parse(r.rule) as Rule;
      if (rule.type !== "once") return changed("Повторяющееся дело так не переносится — поменяйте расписание", null);
      if (op === "gw" ? rule.week && (await weekOpen(env, user, r)) : rule.backlog) return changed(op === "gw" ? "Уже на неделе" : "Уже в бэклоге", null);
      const row = await pendingOcc(env, r.id, now);
      const o = row && (await getOcc(env, row.id));
      if (o?.message_id) await deleteMessage(env, user.id, o.message_id);
      const today = localDay(now, user.tz);
      const next: Rule = op === "gw" ? { type: "once", date: fmtDay(weekStart(today)), week: true } : { type: "once", backlog: true };
      await saveReminder(env, user, { title: r.title, note: r.note, categoryId: r.category_id, rule: next, nagEvery: r.nag_every, nagMax: r.nag_max, enabled: true }, r.id, now);
      const toast = op === "gw" ? "Перенесено на неделю 🗓" : "Перенесено в бэклог 🗂";
      await closeToDayList(env, user, card, now, didNote(r.title, toast.toLowerCase()));
      return toast;
    }
    case "tm":
    case "gt":
    case "gm": {
      // «Сегодня» и «Завтра» из карточки (tm — из старых карточек): без вопросов, разовое дело — на этот день
      const rule = JSON.parse(r.rule) as Rule;
      const row = await pendingOcc(env, r.id, now);
      const o = row && (await getOcc(env, row.id));
      let target = op === "gt" ? localDay(now, user.tz) : shiftTarget(user, rule, now, row?.late ? localDay(row.due, user.tz) : undefined);
      if (o && canPostpone(r)) await postponeAllDay(env, o, now, { remove: true, late: row.late, day: target });
      else if (rule.type === "once") {
        // Пришедшее напоминание с временем убираем из чата: оно переедет
        if (o?.message_id) await deleteMessage(env, user.id, o.message_id);
        const save = (day: number, whole = false) => {
          const next: Rule = { ...rule, date: fmtDay(day), week: undefined, backlog: undefined };
          if (whole) {
            delete next.times;
            delete next.interval;
          }
          if (!next.times?.length && !next.interval) next.allDay = true;
          return saveReminder(env, user, { title: r.title, note: r.note, categoryId: r.category_id, rule: next, nagEvery: r.nag_every, nagMax: r.nag_max, enabled: true }, r.id, now);
        };
        try {
          await save(target);
        } catch (e) {
          if (!(e instanceof UserError)) throw e;
          // Время дела сегодня уже прошло. Просили «на сегодня» — значит сегодня, в течение дня, без времени;
          // иначе (переносили на будущий день, а время всё равно прошло) — на день позже
          if (target === localDay(now, user.tz)) await save(target, true);
          else {
            target += 1;
            await save(target);
          }
        }
      } else return changed("Повторяющееся дело так не переносится — поменяйте расписание");
      await closeToDayList(env, user, card, now, didNote(r.title, shiftLabel(user, target, now).toast.toLowerCase()));
      return shiftLabel(user, target, now).toast;
    }
    case "t":
    case "s":
      await redraw(op === "t" ? "title" : "rule");
      return;
    case "c":
      await redraw("cat");
      return;
    case "d":
      await redraw("del");
      return;
    case "cs": {
      let catId: number | null = arg || null;
      if (catId && !(await env.DB.prepare(`SELECT 1 FROM categories WHERE id = ?1 AND user_id = ?2`).bind(catId, user.id).first())) catId = null;
      await update(env, `UPDATE reminders SET category_id = ?1, updated_at = ?2 WHERE id = ?3`, catId, now, r.id);
      return changed("Категория изменена");
    }
    case "es": {
      if (arg === null || !ESTIMATES.includes(arg)) return;
      // Нажали на выбранную — снять оценку
      await update(env, `UPDATE reminders SET estimate = ?1, updated_at = ?2 WHERE id = ?3`, r.estimate === arg ? null : arg, now, r.id);
      await redraw(null);
      await refreshList(env, user, card, now);
      return;
    }
    case "p": {
      if (timeless(JSON.parse(r.rule) as Rule)) return changed("У дела без времени настойчивого режима нет", null);
      const on = !r.nag_every;
      await update(env, `UPDATE reminders SET nag_every = ?1, nag_max = ?2, updated_at = ?3 WHERE id = ?4`, on ? NAG_DEFAULT.every : null, on ? NAG_DEFAULT.max : null, now, r.id);
      return changed(on ? "Настойчивый режим включён" : "Настойчивый режим выключен");
    }
    case "e":
      await setEnabled(env, user, r.id, !r.enabled, now);
      return changed(r.enabled ? "Не буду напоминать" : "Снова буду напоминать");
    case "dy":
      await deleteReminder(env, user, r.id, now);
      await backToList(env, user, card, now, didNote(r.title, "удалено 🗑"));
      return "Удалено";
    case "vs":
    case "vm": {
      // vm — кнопка из старых карточек, где видимость выбиралась в отдельном окне
      const n = nextShare(visOf(c), !!c.cat);
      await saveShare(env.DB, r.id, n);
      r.share_hide = n.hide;
      r.share_cat = n.cat;
      r.share_title = n.title;
      await redraw(null);
      return shareToast(r.title, c.cat, visOf(c));
    }
    case "sy": {
      const rule = (JSON.parse(card.pending ?? "{}") as { rule?: Rule }).rule;
      if (!rule) return redraw("edit").then(() => undefined);
      try {
        await saveReminder(
          env,
          user,
          { title: r.title, note: r.note, categoryId: r.category_id, rule, nagEvery: r.nag_every, nagMax: r.nag_max, enabled: !!r.enabled },
          r.id,
          now,
        );
      } catch (e) {
        if (!(e instanceof UserError)) throw e;
        await redraw("edit", esc(e.message));
        return e.message;
      }
      return changed("Расписание изменено");
    }
  }
  return;
}

/** Ответ текстом на «Пришлите новое название / расписание». false — карточка ничего не ждёт. */
export async function handleCardText(env: Env, user: UserRow, text: string, userMessageId: number, prevLast: number | null, now: number): Promise<boolean> {
  const card = await env.DB.prepare(
    `SELECT * FROM cards WHERE user_id = ?1 AND mode IN ('title','rule') AND mode_at >= ?2 ORDER BY mode_at DESC LIMIT 1`,
  )
    .bind(user.id, now - CARD_INPUT_MS)
    .first<CardRow>();
  if (!card || !TEXT_MODES.includes(card.mode ?? "")) return false;
  // Ответ уже учтён в карточке — убираем его из чата, чтобы список и карточка остались рядом
  await tidy(env, user.id, userMessageId, prevLast);
  const r = await getReminder(env, user.id, card.reminder_id);
  if (!r) {
    await setMode(env, card.id, null, now);
    card.mode = null;
    await showCard(env, user, card, now);
    return true;
  }
  const done = async (toast: string | null, notice = "") => {
    card.mode = "edit";
    await setMode(env, card.id, "edit", now);
    await showCard(env, user, card, now, notice);
    if (toast) await refreshList(env, user, card, now);
  };

  if (card.mode === "title") {
    const title = text.trim();
    if (!title || title.length > LIMITS.title) {
      await showCard(env, user, card, now, `Название — от 1 до ${LIMITS.title} символов. Пришлите другое.`);
      return true;
    }
    await update(env, `UPDATE reminders SET title = ?1, updated_at = ?2 WHERE id = ?3`, await enc(env, user.id, title), now, r.id);
    await done("ok");
    return true;
  }
  let rule: Rule | null = null;
  let why = "Не понял расписание. Попробуйте сказать иначе.";
  if (!aiOn(env, user)) {
    rule = ruleOffline(text.slice(0, 300), user.tz, now);
    why = "Не понял расписание. Напишите проще, например «завтра в 10» или «каждый день в 9».";
  } else {
    // Расписание разбирает модель — это одно сообщение из дневного лимита
    if (!(await takeParseQuota(env, user, now))) {
      await done(null, `На сегодня лимит в ${LIMITS.parsesPerDay} сообщений исчерпан — расписание можно поменять в приложении (/app).`);
      return true;
    }
    await tg(env, "sendChatAction", { chat_id: user.id, action: "typing" });
    const ruleText = describeRule(JSON.parse(r.rule) as Rule);
    const res = await parseReminder(env, user, `Измени расписание напоминания «${r.title}» (#${r.id}): ${text.slice(0, 300)}`, now, null, {
      reminders: [{ id: r.id, title: r.title, ruleText, enabled: !!r.enabled }],
      books: [],
    });
    if (res.ok && res.kind === "update" && res.id === r.id) rule = res.rule;
    else if (res.ok && res.kind === "create" && res.items.length === 1) rule = res.items[0].rule;
    else if (!res.ok) why = esc(res.message);
  }
  if (!rule) {
    // Оставляем карточку в ожидании — можно сразу написать иначе
    await setMode(env, card.id, "rule", now);
    await showCard(env, user, card, now, why);
    return true;
  }
  card.mode = "confirm";
  card.pending = JSON.stringify({ rule });
  await setMode(env, card.id, "confirm", now, { rule });
  await showCard(env, user, card, now);
  return true;
}
