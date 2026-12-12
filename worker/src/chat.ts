/**
 * Всё, что раньше требовало приложения, — прямо в чате:
 * изменения словами с подтверждением, список дел кнопками (/list) и настройки (/settings).
 */
import { colorEmoji } from "../../shared/colors";
import { pluralRu } from "../../shared/reading";
import { describeRule, fmtNext, type Rule } from "../../shared/schedule";
import { byText } from "./crypto";
import { decReminders, deleteCategory, deleteReminder, getCategory, getReminder, listCategories, saveReminder, setEnabled, UserError } from "./db";
import type { Intent, ParseKnown } from "./parse";
import { setAi } from "./ai";
import { PRAISE_MODES, PRAISE_TONES } from "./praise";
import { createBook, getBook, listBooks, recordPage } from "./reading";
import { REACT_NOTIFY } from "./teams";
import { editMessage, esc, sendMessage, type Keyboard } from "./telegram";
import { NAG_DEFAULT, type Defer, type Env, type ReminderRow, type UserRow } from "./types";

// ---------- Что бот знает о делах и книгах (для разбора фраз) ----------

export async function knownFor(env: Env, user: UserRow): Promise<ParseKnown> {
  const { results } = await env.DB.prepare(`SELECT id, title, rule, enabled FROM reminders WHERE user_id = ?1 AND deleted_at IS NULL ORDER BY id DESC LIMIT 300`)
    .bind(user.id)
    .all<{ id: number; title: string; rule: string; enabled: number }>();
  await decReminders(env, results, user.id);
  const books = await listBooks(env, user.id);
  const status = await onceStatus(env, user.id);
  return {
    reminders: results.map((r) => {
      const rule = JSON.parse(r.rule) as Rule;
      return { id: r.id, title: r.title, ruleText: describeRule(rule), enabled: !!r.enabled, status: rule.type === "once" ? status.get(r.id) : undefined };
    }),
    books: books.map((b) => ({ id: b.id, title: b.title, pos: b.pos, lastPage: b.last_page, status: b.status })),
  };
}

/** Разовые дела, которые уже закрыты или прошли: без пометки модель принимает новое дело с тем же названием за перенос старого */
async function onceStatus(env: Env, userId: number): Promise<Map<number, "done" | "past">> {
  const { results } = await env.DB.prepare(
    `SELECT reminder_id AS id, MAX(state = 'done') AS done, MAX(state IN ('pending','active','snoozed')) AS open, MAX(state = 'missed') AS missed
       FROM occurrences WHERE user_id = ?1 GROUP BY reminder_id`,
  )
    .bind(userId)
    .all<{ id: number; done: number; open: number; missed: number }>();
  const out = new Map<number, "done" | "past">();
  for (const r of results) {
    if (r.open) continue;
    if (r.done) out.set(r.id, "done");
    else if (r.missed) out.set(r.id, "past");
  }
  return out;
}

// ---------- Изменения словами: черновик действия и его выполнение ----------

/** Действие, которое ждёт подтверждения кнопкой. Хранится в drafts.data. */
export type ActionDraft =
  | { action: "update"; id: number; title: string | null; rule: Rule | null; persistent: boolean | null }
  | { action: "toggle"; ids: number[]; enabled: boolean }
  | { action: "delete"; ids: number[] }
  | { action: "add_book"; title: string; author: string; firstPage: number; lastPage: number; queue: boolean };

export function toActionDraft(i: Intent): ActionDraft | null {
  switch (i.kind) {
    case "update":
      return { action: "update", id: i.id, title: i.title, rule: i.rule, persistent: i.persistent };
    case "toggle":
      return { action: "toggle", ids: i.ids, enabled: i.enabled };
    case "delete":
      return { action: "delete", ids: i.ids };
    case "add_book":
      return { action: "add_book", title: i.title, author: i.author, firstPage: i.firstPage, lastPage: i.lastPage, queue: i.queue };
    default:
      return null;
  }
}

async function titlesOf(env: Env, user: UserRow, ids: number[]) {
  const rows: ReminderRow[] = [];
  for (const id of ids) {
    const r = await getReminder(env, user.id, id);
    if (r) rows.push(r);
  }
  return rows;
}

/** Текст и кнопки подтверждения. null — подтверждать нечего (например, напоминание уже удалено). */
export async function confirmView(env: Env, user: UserRow, d: ActionDraft, draftId: number): Promise<{ text: string; keyboard: Keyboard } | null> {
  const buttons = (yes: string) => ({
    inline_keyboard: [
      [
        { text: yes, callback_data: `c:${draftId}` },
        { text: "✖️ Отмена", callback_data: `x:${draftId}` },
      ],
    ],
  });
  switch (d.action) {
    case "update": {
      const r = await getReminder(env, user.id, d.id);
      if (!r) return null;
      const lines = [`Изменить «<b>${esc(r.title)}</b>»?`, ""];
      if (d.title && d.title !== r.title) lines.push(`Название: ${esc(r.title)} → <b>${esc(d.title)}</b>`);
      if (d.rule) {
        lines.push(`Было: ${esc(describeRule(JSON.parse(r.rule)))}`);
        lines.push(`Станет: <b>${esc(describeRule(d.rule))}</b>`);
      }
      if (d.persistent !== null && d.persistent !== !!r.nag_every) {
        lines.push(d.persistent ? `🔁 Включить настойчивый режим: повторять каждые ${NAG_DEFAULT.every} мин` : "Выключить настойчивый режим");
      }
      if (lines.length === 2) lines.push("<i>Похоже, менять нечего — всё уже так.</i>");
      return { text: lines.join("\n"), keyboard: buttons("✅ Изменить") };
    }
    case "toggle":
    case "delete": {
      const rows = await titlesOf(env, user, d.ids);
      if (!rows.length) return null;
      const list = rows.map((r) => `• ${esc(r.title)}`).join("\n");
      if (d.action === "delete") return { text: `Удалить?\n\n${list}`, keyboard: buttons("🗑 Удалить") };
      return d.enabled
        ? { text: `Включить?\n\n${list}`, keyboard: buttons("▶️ Включить") }
        : { text: `Выключить? Напоминания перестанут приходить, пока не включите снова.\n\n${list}`, keyboard: buttons("⏸ Выключить") };
    }
    case "add_book": {
      const author = d.author ? `, ${esc(d.author)}` : "";
      return {
        text: `Понял так — новая книга:\n\n📚 <b>${esc(d.title)}</b>${author}\nСтраницы ${d.firstPage}–${d.lastPage} · ${d.queue ? "в очередь" : "читаю сейчас"}`,
        keyboard: buttons("✅ Добавить"),
      };
    }
  }
}

/** Выполняет подтверждённое действие. Возвращает текст итогового сообщения и кнопки. */
export async function runAction(env: Env, user: UserRow, d: ActionDraft, now: number): Promise<{ text: string; keyboard?: Keyboard; toast: string }> {
  switch (d.action) {
    case "update": {
      const r = await getReminder(env, user.id, d.id);
      if (!r) throw new UserError("Напоминание не найдено — возможно, его уже удалили");
      const nagOn = d.persistent === null ? !!r.nag_every : d.persistent;
      const id = await saveReminder(
        env,
        user,
        {
          title: d.title ?? r.title,
          note: r.note,
          categoryId: r.category_id,
          rule: d.rule ?? (JSON.parse(r.rule) as Rule),
          nagEvery: nagOn ? (r.nag_every ?? NAG_DEFAULT.every) : null,
          nagMax: nagOn ? (r.nag_max ?? NAG_DEFAULT.max) : null,
          enabled: !!r.enabled,
        },
        d.id,
        now,
      );
      const fresh = (await getReminder(env, user.id, id))!;
      return { text: `✅ Изменено\n\n${await cardBody(env, user, fresh, now)}`, keyboard: { inline_keyboard: [[{ text: "✏️ Открыть", callback_data: `C:${id}` }]] }, toast: "Изменено" };
    }
    case "toggle": {
      const rows = await titlesOf(env, user, d.ids);
      for (const r of rows) await setEnabled(env, user, r.id, d.enabled, now);
      const list = rows.map((r) => `• ${esc(r.title)}`).join("\n");
      return { text: `${d.enabled ? "▶️ Включено" : "⏸ Выключено"}\n\n${list}${d.enabled ? "" : "\n\n<i>Включить обратно: напишите «включи …» или откройте /list.</i>"}`, toast: d.enabled ? "Включено" : "Выключено" };
    }
    case "delete": {
      const rows = await titlesOf(env, user, d.ids);
      for (const r of rows) await deleteReminder(env, user, r.id, now);
      return { text: `🗑 Удалено\n\n${rows.map((r) => `<s>${esc(r.title)}</s>`).join("\n")}`, toast: "Удалено" };
    }
    case "add_book": {
      await createBook(env, user, { title: d.title, author: d.author, firstPage: d.firstPage, lastPage: d.lastPage, status: d.queue ? "queue" : "reading" }, now);
      const tail = d.queue ? "Книга в очереди." : "Каждый вечер я напомню почитать — в ответ пришлите страницу, на которой остановились. Или в любой момент: /read.";
      return { text: `📚 Добавлено: <b>${esc(d.title)}</b>, стр. ${d.firstPage}–${d.lastPage}\n\n${tail}`, toast: "Добавлено" };
    }
  }
}

/** «Дочитал до 312» — записываем сразу, без подтверждения: ошибку легко исправить следующей записью */
export async function readFromText(env: Env, user: UserRow, bookId: number | null, page: number, now: number, defer?: Defer) {
  const books = (await listBooks(env, user.id)).filter((b) => b.status !== "done");
  const book = bookId ? await getBook(env, user.id, bookId) : books.length === 1 ? books[0] : null;
  if (book) return recordPage(env, user, book, page, null, now, defer);
  if (!books.length) {
    await sendMessage(env, user.id, "Сейчас нет книги, которую вы читаете. Напишите, например: «начал читать «Мастера и Маргариту», 480 страниц».");
    return;
  }
  await sendMessage(env, user.id, `Какую книгу читали? Запишу стр. ${page}.`, {
    inline_keyboard: books.slice(0, 10).map((b) => [{ text: b.title.slice(0, 60), callback_data: `ra:${b.id}:${page}:0` }]),
  });
}

// ---------- Список дел (/list) ----------

const PAGE = 8;

async function cardBody(env: Env, user: UserRow, r: ReminderRow, now: number): Promise<string> {
  const cat = r.category_id ? await getCategory(env, user.id, r.category_id) : null;
  const lines = [`<b>${esc(r.title)}</b>`, esc(describeRule(JSON.parse(r.rule)))];
  if (r.note) lines.push(`<i>${esc(r.note)}</i>`);
  if (cat) lines.push(`${colorEmoji(cat.color)} ${esc(cat.name)}`);
  if (r.nag_every) lines.push(`🔁 Настойчиво: каждые ${r.nag_every} мин, до ${r.nag_max} раз`);
  if (!r.enabled) lines.push("⏸ Выключено");
  else if ((JSON.parse(r.rule) as Rule).type !== "once") {
    lines.push(r.next_at ? `Ближайшее: ${fmtNext(JSON.parse(r.rule) as Rule, r.next_at, user.tz, now)}` : "Больше не сработает");
  }
  return lines.join("\n");
}

export async function listView(env: Env, user: UserRow, page: number): Promise<{ text: string; keyboard: Keyboard }> {
  const { results } = await env.DB.prepare(
    // Бэклог — на своём экране «🗂 Бэклог», в общем списке он бы всё заслонил
    `SELECT * FROM reminders WHERE user_id = ?1 AND deleted_at IS NULL AND rule NOT LIKE '%"backlog":true%' ORDER BY enabled DESC, (next_at IS NULL), next_at`,
  )
    .bind(user.id)
    .all<ReminderRow>();
  // Названия зашифрованы — сортировку по названию делаем после расшифровки (порядок остального сохраняется)
  await decReminders(env, results, user.id);
  results.sort((a, b) => b.enabled - a.enabled || (a.next_at === null ? 1 : 0) - (b.next_at === null ? 1 : 0) || (a.next_at ?? 0) - (b.next_at ?? 0) || byText(a.title, b.title));
  if (!results.length) {
    return {
      text: "Напоминаний пока нет. Напишите, о чём и когда напомнить, например: «завтра в 10 позвонить маме».",
      keyboard: { inline_keyboard: [] },
    };
  }
  const pages = Math.ceil(results.length / PAGE);
  const p = Math.max(0, Math.min(pages - 1, page));
  const slice = results.slice(p * PAGE, p * PAGE + PAGE);
  const rows: unknown[][] = slice.map((r) => [{ text: `${r.enabled ? "" : "⏸ "}${r.title}`.slice(0, 60), callback_data: `V:${r.id}:${p}` }]);
  const nav: unknown[] = [];
  if (p > 0) nav.push({ text: "◀️", callback_data: `L:${p - 1}` });
  if (pages > 1) nav.push({ text: `${p + 1} из ${pages}`, callback_data: `L:${p}` });
  if (p < pages - 1) nav.push({ text: "▶️", callback_data: `L:${p + 1}` });
  if (nav.length) rows.push(nav);
  return {
    text: `<b>Напоминания</b> · ${results.length}\nНажмите на напоминание, чтобы открыть его настройки. Изменить можно и словами: «перенеси таблетки на 10».`,
    keyboard: { inline_keyboard: rows },
  };
}

async function cardView(env: Env, user: UserRow, id: number, page: number, now: number, ask = false): Promise<{ text: string; keyboard: Keyboard } | null> {
  const r = await getReminder(env, user.id, id);
  if (!r) return null;
  return {
    text: await cardBody(env, user, r, now),
    keyboard: {
      inline_keyboard: [
        [
          r.enabled ? { text: "⏸ Выключить", callback_data: `T:${id}:${page}` } : { text: "▶️ Включить", callback_data: `T:${id}:${page}` },
          // Подтверждение — на той же кнопке (Z: — не Y:, его занимает карточка бэклога)
          ask ? { text: "❗ Точно удалить?", callback_data: `Z:${id}:${page}` } : { text: "🗑 Удалить", callback_data: `X:${id}:${page}` },
        ],
        [{ text: "← К списку", callback_data: `L:${page}` }],
      ],
    },
  };
}

/** Кнопки списка: L — страница, V — карточка, T — вкл/выкл, X — спросить про удаление, Y — удалить. */
export async function handleListButton(env: Env, user: UserRow, data: string, chatId: number, messageId: number, now: number): Promise<string | undefined> {
  const m = /^([LVTXYZ]):(\d+)(?::(\d+))?$/.exec(data);
  if (!m) return;
  const id = Number(m[2]);
  const page = Number(m[3] ?? 0);
  const show = async (v: { text: string; keyboard: Keyboard } | null) => {
    if (!v) {
      const list = await listView(env, user, page);
      await editMessage(env, chatId, messageId, list.text, list.keyboard);
      return "Напоминание не найдено";
    }
    await editMessage(env, chatId, messageId, v.text, v.keyboard);
    return undefined;
  };
  switch (m[1]) {
    case "L": {
      const list = await listView(env, user, id);
      await editMessage(env, chatId, messageId, list.text, list.keyboard);
      return;
    }
    case "V":
      return show(await cardView(env, user, id, page, now));
    case "T": {
      const r = await getReminder(env, user.id, id);
      if (!r) return show(null);
      await setEnabled(env, user, id, !r.enabled, now);
      await show(await cardView(env, user, id, page, now));
      return r.enabled ? "Выключено" : "Включено";
    }
    case "X":
      return show(await cardView(env, user, id, page, now, true));
    case "Y":
    case "Z": {
      const r = await getReminder(env, user.id, id);
      if (r) await deleteReminder(env, user, id, now);
      const list = await listView(env, user, page);
      await editMessage(env, chatId, messageId, list.text, list.keyboard);
      return r ? "Удалено" : "Уже удалено";
    }
  }
}

// ---------- Настройки (/settings) ----------

const MODE_LABEL: Record<string, string> = { off: "Выкл", sometimes: "Иногда", always: "Всегда" };
const TONE_LABEL: Record<string, string> = { warm: "Тёплый", calm: "Сдержанный", business: "Деловой" };
const REACT_LABEL: Record<string, string> = { now: "Сразу", daily: "Вечером", off: "Не присылать" };
const mark = (on: boolean, text: string) => (on ? `• ${text} •` : text);

export function settingsView(env: Env, user: UserRow & { react_notify?: string }): { text: string; keyboard: Keyboard } {
  const react = user.react_notify ?? "daily";
  const text = [
    "<b>Настройки</b>",
    "",
    `🌍 Часовой пояс: <b>${esc(user.tz)}</b>`,
    `✨ ИИ: <b>${user.ai ? "включён" : "выключен"}</b>`,
    `💬 Похвала после «Сделано»: <b>${MODE_LABEL[user.praise_mode] ?? user.praise_mode}</b>, тон — <b>${(TONE_LABEL[user.praise_tone] ?? user.praise_tone).toLowerCase()}</b>`,
    `📚 Цель чтения: <b>${user.reading_goal} стр.</b> в день`,
    `👥 Реакции команды на ваши дела: <b>${(REACT_LABEL[react] ?? react).toLowerCase()}</b>`,
    "",
    user.ai
      ? "<i>С ИИ ваши фразы вместе со списком дел и книг обрабатывает Claude (Anthropic).</i>"
      : "<i>Без ИИ ваши тексты в Anthropic не уходят. Пишите проще: «завтра в 10 позвонить маме». Похвала — готовыми фразами.</i>",
    "<i>Приватность и удаление данных — /privacy.</i>",
  ].join("\n");
  const keyboard = {
    inline_keyboard: [
      [
        { text: mark(!!user.ai, "✨ ИИ включён"), callback_data: "S:ai:on" },
        { text: mark(!user.ai, "ИИ выключен"), callback_data: "S:ai:off" },
      ],
      PRAISE_MODES.map((v) => ({ text: mark(user.praise_mode === v, `💬 ${MODE_LABEL[v]}`), callback_data: `S:pm:${v}` })),
      PRAISE_TONES.map((v) => ({ text: mark(user.praise_tone === v, TONE_LABEL[v]), callback_data: `S:pt:${v}` })),
      [
        { text: "📚 −5", callback_data: "S:rg:-5" },
        { text: `${user.reading_goal} стр.`, callback_data: "S:rg:0" },
        { text: "📚 +5", callback_data: "S:rg:5" },
      ],
      REACT_NOTIFY.map((v) => ({ text: mark(react === v, `👥 ${REACT_LABEL[v]}`), callback_data: `S:rn:${v}` })),
      [{ text: "🏷 Категории", callback_data: "G:l" }, { text: "🌍 Часовой пояс", callback_data: "S:tz" }],
    ],
  };
  return { text, keyboard };
}

// ---------- Категории (из /settings) ----------

const remindersN = (n: number) => `${n} ${pluralRu(n, ["напоминание", "напоминания", "напоминаний"])}`;

/**
 * Кнопки категорий: G:l — список, G:v:<id> — категория, G:d:<id> — спросить про удаление,
 * G:y:<id> — удалить, G:s — назад к настройкам (вызывающий покажет настройки).
 */
export async function handleCategoryButton(env: Env, user: UserRow, data: string, chatId: number, messageId: number): Promise<"settings" | string | undefined> {
  const m = /^G:([lvdys])(?::(\d+))?$/.exec(data);
  if (!m) return;
  if (m[1] === "s") return "settings";
  const cats = await listCategories(env, user.id);
  const id = Number(m[2] ?? 0);
  const cat = cats.find((c) => c.id === id);
  const toList = { text: "← К категориям", callback_data: "G:l" };

  const list = async (toast?: string) => {
    const fresh = await listCategories(env, user.id);
    const rows: unknown[][] = fresh.map((c) => [{ text: `${colorEmoji(c.color)} ${c.name} · ${c.count}`.slice(0, 60), callback_data: `G:v:${c.id}` }]);
    rows.push([{ text: "← К настройкам", callback_data: "G:s" }]);
    const text = fresh.length
      ? `<b>Категории</b> · ${fresh.length}\nЧисло рядом с названием — сколько в категории напоминаний. Нажмите на категорию, чтобы удалить её. Новую категорию можно завести в приложении (/app).`
      : "<b>Категории</b>\nКатегорий пока нет. Их можно завести в приложении (/app).";
    await editMessage(env, chatId, messageId, text, { inline_keyboard: rows });
    return toast;
  };

  if (m[1] === "l") return list();
  if (!cat) return list("Категория не найдена");
  const name = esc(cat.name);
  switch (m[1]) {
    case "v":
    case "d": {
      // Подтверждение — на той же кнопке, окно категории не меняется
      const ask = m[1] === "d";
      const keep = cat.count ? `\n${cat.count === 1 ? "Оно останется" : "Они останутся"} без категории, если её удалить — сами напоминания не удалятся.` : "";
      await editMessage(env, chatId, messageId, `${colorEmoji(cat.color)} <b>${name}</b>\n${cat.count ? `В категории ${remindersN(cat.count)}.` : "Напоминаний в категории нет."}${keep}`, {
        inline_keyboard: [[ask ? { text: "❗ Точно удалить?", callback_data: `G:y:${cat.id}` } : { text: "🗑 Удалить", callback_data: `G:d:${cat.id}` }, toList]],
      });
      return;
    }
    case "y":
      await deleteCategory(env.DB, user.id, cat.id);
      return list(`Категория «${cat.name}» удалена`);
  }
}

/** Кнопки настроек. "tz" — вызывающий сам показывает выбор пояса. */
export async function handleSettingsButton(env: Env, user: UserRow, data: string): Promise<"tz" | string | undefined> {
  const m = /^S:(ai|pm|pt|rg|rn|tz)(?::(-?\w+))?$/.exec(data);
  if (!m) return;
  const v = m[2] ?? "";
  switch (m[1]) {
    case "tz":
      return "tz";
    case "ai":
      if (v !== "on" && v !== "off") return;
      await setAi(env, user.id, v === "on");
      return v === "on" ? "ИИ включён" : "ИИ выключен";
    case "pm":
      if (!(PRAISE_MODES as readonly string[]).includes(v)) return;
      await env.DB.prepare(`UPDATE users SET praise_mode = ?1, praise_skip = 0 WHERE id = ?2`).bind(v, user.id).run();
      return `Похвала: ${MODE_LABEL[v].toLowerCase()}`;
    case "pt":
      if (!(PRAISE_TONES as readonly string[]).includes(v)) return;
      await env.DB.prepare(`UPDATE users SET praise_tone = ?1 WHERE id = ?2`).bind(v, user.id).run();
      return `Тон: ${TONE_LABEL[v].toLowerCase()}`;
    case "rg": {
      const goal = Math.max(1, Math.min(1000, user.reading_goal + Number(v)));
      if (goal === user.reading_goal) return `Цель: ${goal} стр.`;
      await env.DB.prepare(`UPDATE users SET reading_goal = ?1 WHERE id = ?2`).bind(goal, user.id).run();
      return `Цель: ${goal} стр. в день`;
    }
    case "rn":
      if (!(REACT_NOTIFY as readonly string[]).includes(v)) return;
      await env.DB.prepare(`UPDATE users SET react_notify = ?1 WHERE id = ?2`).bind(v, user.id).run();
      if (v === "off") await env.DB.prepare(`UPDATE reactions SET notified = 1 WHERE notified = 0 AND event_id IN (SELECT id FROM events WHERE user_id = ?1)`).bind(user.id).run();
      return `Реакции: ${REACT_LABEL[v].toLowerCase()}`;
  }
}
