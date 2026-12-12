import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import { dayParts, fmtDay, fmtMinutes, localDay, localMinutes, normalizeRule, RuleError, type Rule } from "../../shared/schedule";
import { claude, type AiUser } from "./ai";
import { normalizeMoney, type Money } from "./money";
import { esc, sendMessage } from "./telegram";
import type { Env } from "./types";

export const PARSE_MODEL = "claude-haiku-5-5";

/** Сколько напоминаний можно создать одним сообщением */
export const MAX_ITEMS = 10;

/**
 * Одно напоминание в ответе модели. Плоская схема без вложенных вариантов — так её надёжнее
 * соблюдает структурированный вывод; в правило Rule её превращает toRule().
 */
const Schedule = z.object({
  type: z.enum(["once", "daily", "weekly", "monthly", "week", "backlog"]),
  date: z.string().nullable().describe("once: дата YYYY-MM-DD"),
  every_days: z.number().int().nullable().describe("daily: раз в сколько дней, 1 — каждый день"),
  days: z.array(z.number().int()).describe("weekly: 1–7 (пн–вс); monthly: числа 1–31, -1 — последний день месяца; иначе []"),
  all_day: z.boolean().describe("true — дело на день без конкретного времени («сегодня постирать вещи», «25 числа каждого месяца оплатить аренду»); тогда times []"),
  until_done: z.boolean().describe("true — «начиная с …», «пока не сделаю»: неотмеченное дело не сгорает, а ждёт и напоминает каждое утро"),
  times: z.array(z.string()).describe("Время срабатываний HH:MM (24 часа). Пусто, если задан интервал или all_day"),
  interval_from: z.string().nullable().describe("Интервал внутри дня: начало HH:MM"),
  interval_to: z.string().nullable().describe("Интервал внутри дня: конец HH:MM"),
  interval_every_minutes: z.number().int().nullable().describe("Интервал внутри дня: шаг в минутах"),
  end_date: z.string().nullable().describe("Последний день повторов YYYY-MM-DD, если назван"),
  persistent: z.boolean().describe("true, если просят напоминать настойчиво, пока не отмечу, не дать забыть и т. п."),
});
/**
 * Новое дело: расписание, название и деньги. Деньги — одной строкой, а не отдельными полями:
 * каждое поле утяжеляет грамматику структурированного вывода, а у неё есть предел размера.
 */
const Item = Schedule.extend({
  title: z.string().describe("О чём напомнить: коротко, с большой буквы, без слов «напомни», без времени и без суммы"),
  money: z.string().nullable().describe("Деньги: «pay 1150 EUR», «receive 65000 RUB», «pay 50000 RUB -> EUR min 500»; null — дело не про деньги"),
});
export type ParsedSchedule = z.infer<typeof Schedule>;
export type ParsedReminder = z.infer<typeof Item>;

/**
 * Что возвращает модель: одно действие с полями для него. Плоская схема без вариантов —
 * её надёжнее соблюдает структурированный вывод; лишние поля модель заполняет null или [].
 */
export const Parsed = z.object({
  action: z
    .enum(["create", "update", "disable", "enable", "delete", "agenda", "add_book", "read", "unclear"])
    .describe("Что хочет пользователь"),
  question: z.string().nullable().describe("unclear: короткое пояснение или уточняющий вопрос по-русски"),
  undated: z.array(z.string()).describe("unclear: названия новых дел, у которых не назван ни день, ни время; иначе []"),
  same_as: z.number().int().nullable().describe("unclear: id незакрытого дела из списка, с которым совпадает новое дело; иначе null"),
  // Схема дела одна на create и update: второй её экземпляр в ответе удваивает грамматику
  // структурированного вывода, а у неё есть предел размера (тест «схема ответа…» следит за ним)
  items: z.array(Item).describe("create: напоминания, по одному на каждое дело; update: ровно одно полное новое расписание, если его меняют, иначе []"),
  ids: z.array(z.number().int()).describe("update: один id; disable / enable / delete: id напоминаний из списка пользователя"),
  new_title: z.string().nullable().describe("update: новое название, если его меняют"),
  persistent: z.boolean().nullable().describe("update: включить (true) или выключить (false) настойчивый режим; null — не трогать"),
  date: z.string().nullable().describe("agenda: первый день YYYY-MM-DD"),
  agenda_days: z.number().int().nullable().describe("agenda: сколько дней показать, 1–7"),
  book_id: z.number().int().nullable().describe("read: id книги из списка; null — если книга одна в чтении"),
  page: z.number().int().nullable().describe("read: страница, на которой остановились"),
  book_title: z.string().nullable().describe("add_book: название"),
  book_author: z.string().nullable().describe("add_book: автор, если назван"),
  first_page: z.number().int().nullable().describe("add_book: первая страница текста, если названа"),
  last_page: z.number().int().nullable().describe("add_book: последняя страница или число страниц"),
  book_queue: z.boolean().nullable().describe("add_book: true — в очередь, а не «читаю сейчас»"),
});

const WEEKDAYS = ["понедельник", "вторник", "среда", "четверг", "пятница", "суббота", "воскресенье"];

const SYSTEM = `You are the language interface of a Russian-language reminder bot. Turn the user's message into exactly one action.

Actions:
- create — new reminders (one item per task).
- update — change ONE existing reminder: its title, its schedule ("перенеси на 10", "сделай по будням") or the persistent mode. Put the full new schedule as the single element of items (its title = the reminder's current title, money null; keep the parts the user did not change, e.g. same weekdays, new time).
- disable / enable — turn existing reminders off or on ("выключи полив", "поставь на паузу", "включи обратно").
- delete — remove existing reminders ("удали", "больше не нужно").
- agenda — the user asks what is planned ("что у меня завтра?", "что на неделе"): date = first day, agenda_days = 1–7.
- add_book — the user started or wants to read a book ("начал читать «Мастера и Маргариту», 480 страниц"). If the number of pages is unknown, use unclear and ask for it.
- read — the user reports reading progress ("дочитал до 312 страницы", "я на 150-й").
- unclear — anything else, or not enough information: ask a short clarifying question in "question".

Existing reminders and books are listed below with their ids. Use only those ids; match by meaning, not exact words ("таблетки" → «Выпить таблетки»). If several reminders fit and the user clearly means one, ask which one (unclear). If the user says "все" for a group, put all matching ids.

Schedule rules (items, for create and update):
- Times are local to the user. Use 24-hour HH:MM. "утром" without a time = 09:00, "днём" = 13:00, "вечером" = 19:00, "ночью" = 23:00. "в 9" without context = 09:00; "в 7 вечера" = 19:00.
- Relative times ("через 20 минут", "через 2 часа", "завтра", "в пятницу") are computed from the current local date and time given below; such reminders are type "once" with a concrete date and time.
- "каждый день" → daily, every_days 1. "через день" → daily, every_days 2. "каждые 3 дня" → daily, every_days 3.
- "по будням" → weekly [1,2,3,4,5]; "по выходным" → weekly [6,7]; named weekdays → weekly with their numbers (Monday = 1).
- "каждое 1-е число", "15 числа каждого месяца" → monthly; "в последний день месяца" → monthly [-1].
- "каждые 2 часа с 10 до 18" → interval_from 10:00, interval_to 18:00, interval_every_minutes 120, times []. "каждый час" without bounds → interval 09:00–21:00.
- A once-reminder with a time but no date means today if that time is still ahead, otherwise tomorrow.
- The message may list several tasks (comma-separated, one per line, numbered, "и ещё…"). Return one item per task, in the user's order. A date or time said once for the whole list applies to every task, unless a task has its own ("а финансы в 14"). Never merge different tasks into one item, never split one task into several.
- A task for a named day without any time ("сегодня постирать вещи", "завтра купить хлеб", "в пятницу сдать отчёт", "сегодня в течение дня позвонить врачу", "когда-нибудь сегодня") is an all-day task: type "once", the date, all_day true, times []. Do not invent a time and do not ask about it. Words like "утром", "вечером", "днём" are times, not all-day.
- Repeating tasks can be all-day too: "25 числа каждого месяца оплатить аренду" → monthly [25], all_day true, times []. A daily habit without a time ("каждый день пить воду") still needs a time: ask (unclear).
- "На этой неделе", "за неделю", "до конца недели", "в течение недели" → type "week", date = any day of that week (today for this week), times [], all_day false. "На следующей неделе" without a day → type "week" with a date in the next week. A named day ("в среду") is not "week".
- "Когда-нибудь", "в бэклог", "как-нибудь", "в свободное время", "не срочно" without a day → type "backlog", date null, times [], all_day false.
- "Начиная с 25 числа", "с 25-го", "пока не оплачу", "до отметки" → until_done true: the task waits from that day until marked done. A monthly payment "начиная с N числа" is monthly [N], all_day true (unless a time is named), until_done true.

Money (field "money" of an item):
- Paying, transferring, returning a debt → "pay <amount> <CUR>"; receiving money (rent from a tenant, salary) → "receive <amount> <CUR>". CUR is an ISO code: евро → EUR, рублей → RUB, долларов → USD. The title is short and without the sum: «Оплатить аренду», «Получить аренду», «Вернуть долг Евгению».
- "перевести 50000 рублей в евро по курсу … но не меньше 500 евро" → "pay 50000 RUB -> EUR min 500". "по курсу на 10 утра" means the reminder time 10:00 (then all_day false, times ["10:00"]).
- Not about money → null.
- A one-time reminder marked "(выполнено)" is finished history: a message naming the same task ("помедитировать сегодня") is a NEW task (create), never an update of the finished one. A one-time reminder marked "(прошло)" is updated only when the user explicitly asks to move or change it ("перенеси медитацию на сегодня"); otherwise a message naming it is also a new task.
- A new task that matches a reminder in the list which is not marked "(выполнено)" — the same task by meaning — is a possible duplicate: answer unclear with same_as = that reminder's id, undated = [the new task's title], question null. The bot itself asks whether to move the existing one or create a new one; do not ask about it in words.
- A message that names a task ("проверить статус ВНЖ", "позвонить в банк", "купить корм") and matches no reminder in the list is always a NEW task (create, or unclear with "undated" if it has no day or time). Never answer that a reminder was not found for it. "Not found" is only for explicit commands to change, turn off or delete an existing reminder.
- For create with neither a day nor a time ("постирать вещи"), ask once about the whole list (unclear), mentioning that it can be done today, this week or some day (backlog), and put the task titles (short, capitalized, as for items) in "undated" — the bot offers buttons to add them for today, this week or to the backlog. Never invent a schedule the user did not imply.

Other rules:
- The user writes in Russian (sometimes English). Write titles and questions in the user's language. Titles are capitalized, without "напомни" and without the date or time words; otherwise keep the user's wording. Never drop project or context prefixes ("Foldlet: сделать разговорник" → «Foldlet: сделать разговорник»). Copy the user's words verbatim: never paraphrase, shorten names ("Леман Про" stays «Леман Про») or change pronouns ("со мной" stays «со мной»).
- The input may include an earlier message and the question the bot asked about it. Then the latest message is the user's answer: combine both (e.g. the tasks come from the earlier message, the time from the answer). If the latest message is clearly a new, unrelated request, ignore the earlier one.
- Fill every field; use null or [] for fields that do not apply to the chosen action.`;

function nowContext(now: number, tz: string): string {
  const day = localDay(now, tz);
  const p = dayParts(day);
  return `Current local date and time: ${fmtDay(day)} ${fmtMinutes(localMinutes(now, tz))}, ${WEEKDAYS[p.wd - 1]}. Time zone: ${tz}.`;
}

/** Плоский ответ модели → проверенное правило. Бросает RuleError, если не сходится. */
export function toRule(p: ParsedSchedule): Rule {
  const hasInterval = !!(p.interval_from && p.interval_to && p.interval_every_minutes);
  if (p.type === "backlog") return normalizeRule({ type: "once", backlog: true });
  if (p.type === "week") return normalizeRule({ type: "once", date: p.date ?? undefined, week: true });
  if (p.all_day && p.type === "once") return normalizeRule({ type: "once", date: p.date ?? undefined, allDay: true, carry: p.until_done });
  return normalizeRule({
    allDay: p.all_day || undefined,
    carry: p.until_done || undefined,
    type: p.type,
    date: p.date ?? undefined,
    every: p.type === "daily" ? (p.every_days ?? 1) : undefined,
    days: p.days,
    times: hasInterval ? [] : p.times,
    interval: hasInterval ? { from: p.interval_from!, to: p.interval_to!, every: p.interval_every_minutes! } : undefined,
    end: p.end_date ?? undefined,
  });
}

export interface ParsedItem {
  title: string;
  rule: Rule;
  persistent: boolean;
  money?: Money | null;
  /** Категория — сейчас её подбирает Claude только делам бэклога */
  categoryId?: number | null;
  categoryName?: string;
}

/** Деньги из ответа модели; непонятные суммы просто не сохраняем */
export function toMoney(p: Pick<ParsedReminder, "money">): Money | null {
  const m = /^\s*(pay|receive)\s+([\d.,\s]+?)\s*([A-Za-z]{3})(?:\s*->\s*([A-Za-z]{3}))?(?:\s+min\s+([\d.,\s]+))?\s*$/i.exec(p.money ?? "");
  if (!m) return null;
  const num = (s?: string) => (s ? Number(s.replace(/\s/g, "").replace(",", ".")) : undefined);
  try {
    return normalizeMoney({ dir: m[1].toLowerCase() === "pay" ? "pay" : "get", amount: num(m[2]), cur: m[3], to: m[4], min: num(m[5]) });
  } catch {
    return null;
  }
}

/** Что бот знает о делах и книгах человека — модель выбирает из них по id */
export interface ParseKnown {
  reminders: { id: number; title: string; ruleText: string; enabled: boolean; status?: "done" | "past" }[];
  books: { id: number; title: string; pos: number; lastPage: number; status: string }[];
}

export type Intent =
  | { kind: "create"; items: ParsedItem[]; truncated: boolean }
  | { kind: "update"; id: number; title: string | null; rule: Rule | null; persistent: boolean | null }
  | { kind: "toggle"; ids: number[]; enabled: boolean }
  | { kind: "delete"; ids: number[] }
  | { kind: "agenda"; date: string | null; days: number }
  | { kind: "add_book"; title: string; author: string; firstPage: number; lastPage: number; queue: boolean }
  | { kind: "read"; bookId: number | null; page: number };

/** undated — дела без дня и времени, о которых бот переспросил: их можно одним нажатием добавить на сегодня */
export type ParseResult = ({ ok: true } & Intent) | { ok: false; message: string; undated?: string[]; sameAs?: number };

/** Предыдущее сообщение, по которому бот задал уточняющий вопрос */
export interface ParseContext {
  text: string;
  question: string;
}

function knownText(known: ParseKnown): string {
  const rem = known.reminders.length
    ? known.reminders.map((r) => `#${r.id} «${r.title}» — ${r.ruleText}${r.enabled ? "" : " (выключено)"}${r.status === "done" ? " (выполнено)" : r.status === "past" ? " (прошло)" : ""}`).join("\n")
    : "(нет)";
  const books = known.books.length
    ? known.books.map((b) => `#${b.id} «${b.title}» — стр. ${b.pos} из ${b.lastPage}, ${b.status === "reading" ? "читаю" : b.status === "queue" ? "в очереди" : "прочитана"}`).join("\n")
    : "(нет)";
  return `User's reminders:\n${rem}\n\nUser's books:\n${books}`;
}

export function promptFor(text: string, tz: string, now: number, context?: ParseContext | null, known?: ParseKnown): string {
  const head = `${nowContext(now, tz)}${known ? `\n\n${knownText(known)}` : ""}`;
  if (!context) return `${head}\n\nMessage:\n${text}`;
  return `${head}\n\nEarlier message:\n${context.text}\n\nThe bot asked:\n${context.question}\n\nLatest message (the answer):\n${text}`;
}

/** Длинное сообщение — советуем ещё и разбить его на части */
export function parseFailText(text: string): string {
  const long = text.length > 200 || text.trim().split("\n").length > 2;
  return long
    ? "Не получилось разобрать — возможно, сообщение слишком большое. Попробуйте разбить его на части, по одному-два дела, или повторите чуть позже."
    : "Сейчас не получается разобрать фразу. Попробуйте чуть позже или добавьте напоминание в приложении (/app).";
}

const ALERT_EVERY_MS = 3_600_000;

/** Разбор фраз сломан — пишем разработчику, не чаще раза в час. Текст пользователя не пересылаем. */
async function alertDeveloper(env: Env, error: string, now: number) {
  const admin = Number(env.ADMIN_ID);
  if (!admin) return;
  try {
    const row = await env.DB.prepare(`SELECT value FROM meta WHERE key = 'parse_alert_at'`).first<{ value: string }>();
    if (row && now - Number(row.value) < ALERT_EVERY_MS) return;
    await env.DB.prepare(`INSERT INTO meta (key, value) VALUES ('parse_alert_at', ?1) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).bind(String(now)).run();
    await sendMessage(env, admin, `⚠️ <b>Разбор фраз не работает</b>\n<code>${esc(error.slice(0, 500))}</code>`);
  } catch (e) {
    console.error("parse alert failed", e);
  }
}

const CLARIFY = "Не понял, что сделать. Напишите, например: «завтра в 10 позвонить маме», «перенеси таблетки на 9» или «что у меня завтра?».";

export async function parseReminder(
  env: Env,
  user: AiUser & { tz: string },
  text: string,
  now = Date.now(),
  context?: ParseContext | null,
  known: ParseKnown = { reminders: [], books: [] },
): Promise<ParseResult> {
  const client = claude(env, user, { maxRetries: 1, timeout: 25_000 });
  let parsed: z.infer<typeof Parsed> | null;
  try {
    const response = await client.messages.parse({
      model: PARSE_MODEL,
      max_tokens: 6000,
      system: SYSTEM,
      messages: [{ role: "user", content: promptFor(text, user.tz, now, context, known) }],
      output_config: { effort: "low", format: zodOutputFormat(Parsed) },
    });
    if (response.stop_reason === "refusal") return { ok: false, message: "Не получилось разобрать. Попробуйте сформулировать иначе или добавьте в приложении (/app)." };
    parsed = response.parsed_output;
  } catch (e) {
    if (e instanceof Anthropic.RateLimitError) {
      console.error("claude rate limited", e.message);
    } else if (e instanceof Anthropic.APIError) {
      console.error("claude api error", e.status, e.message);
      // 400 — ошибка в самом запросе (например, схема ответа стала слишком большой): сама не пройдёт
      if (e.status === 400) await alertDeveloper(env, `${e.status} ${e.message}`, now);
    } else {
      console.error("claude parse failed", e);
    }
    return { ok: false, message: parseFailText(text) };
  }
  if (!parsed) return { ok: false, message: "Не получилось разобрать. Попробуйте сформулировать иначе." };
  return interpret(parsed, text, known, !!context);
}

/** Ответ модели → проверенное действие: только свои id, правильные расписания и числа */
/** Короткое сообщение как название дела: «проверить статус ВНЖ» → «Проверить статус ВНЖ» */
export function titleFromText(text: string): string | null {
  const t = text.trim().replace(/^напомн\S*\s+(мне\s+)?/i, "").replace(/[.!]+$/, "").trim();
  if (!t || t.length > 200 || /\n/.test(t)) return null;
  return t[0].toUpperCase() + t.slice(1);
}

export function interpret(p: z.infer<typeof Parsed>, text: string, known: ParseKnown, hasContext = false): ParseResult {
  const ask = (fallback = CLARIFY): ParseResult => {
    const message = p.question?.trim() || fallback;
    // Модель не поняла фразу — одна строка без контекста и есть новое дело: спрашиваем «когда?» с кнопками
    if (message === CLARIFY && !hasContext) {
      const t = titleFromText(text);
      if (t) return { ok: false, message: "Когда сделать?", undated: [t] };
    }
    return { ok: false, message };
  };
  const remIds = new Set(known.reminders.map((r) => r.id));
  const ids = [...new Set(p.ids.filter((id) => remIds.has(id)))];
  const notFound = "Не нашёл такого напоминания. Напишите название точнее или откройте /list.";

  switch (p.action) {
    case "create": {
      if (!p.items.length) return ask();
      const items: ParsedItem[] = [];
      for (const it of p.items.slice(0, MAX_ITEMS)) {
        const title = it.title.trim().slice(0, 200) || text.slice(0, 200);
        try {
          const rule = toRule(it);
          // У дела без времени настойчивого режима нет — не обещаем его в черновике
          const timeless = !!(rule.allDay || rule.week || rule.backlog);
          items.push({ title, rule, persistent: it.persistent && !timeless, money: toMoney(it) });
        } catch (e) {
          if (!(e instanceof RuleError)) throw e;
          const about = p.items.length > 1 ? ` для «${title}»` : "";
          return { ok: false, message: `Не совсем понял расписание${about}: ${e.message.toLowerCase()}. Уточните, пожалуйста.` };
        }
      }
      return { ok: true, kind: "create", items, truncated: p.items.length > MAX_ITEMS };
    }
    case "update": {
      if (ids.length !== 1) return ask(notFound);
      let rule: Rule | null = null;
      if (p.items.length) {
        try {
          rule = toRule(p.items[0]);
        } catch (e) {
          if (!(e instanceof RuleError)) throw e;
          return { ok: false, message: `Не совсем понял новое расписание: ${e.message.toLowerCase()}. Уточните, пожалуйста.` };
        }
      }
      const title = p.new_title?.trim().slice(0, 200) || null;
      if (!rule && !title && p.persistent === null) return ask();
      return { ok: true, kind: "update", id: ids[0], title, rule, persistent: p.persistent };
    }
    case "disable":
    case "enable":
      if (!ids.length) return ask(notFound);
      return { ok: true, kind: "toggle", ids, enabled: p.action === "enable" };
    case "delete":
      if (!ids.length) return ask(notFound);
      return { ok: true, kind: "delete", ids };
    case "agenda":
      return { ok: true, kind: "agenda", date: p.date, days: Math.max(1, Math.min(7, p.agenda_days ?? 1)) };
    case "add_book": {
      const title = p.book_title?.trim().slice(0, 200);
      const last = p.last_page ?? 0;
      const first = p.first_page && p.first_page > 0 ? p.first_page : 1;
      if (!title || !(last >= first)) return ask("Сколько страниц в книге? Напишите, например: «начал читать «Мастера и Маргариту», 480 страниц».");
      return { ok: true, kind: "add_book", title, author: p.book_author?.trim().slice(0, 120) ?? "", firstPage: first, lastPage: last, queue: !!p.book_queue };
    }
    case "read": {
      if (p.page === null || p.page < 0) return ask("На какой странице остановились?");
      const bookId = p.book_id !== null && known.books.some((b) => b.id === p.book_id) ? p.book_id : null;
      return { ok: true, kind: "read", bookId, page: p.page };
    }
    default: {
      // Похоже на незакрытое дело из списка — бот сам спросит: перенести старое или создать новое
      const same = p.same_as !== null ? known.reminders.find((r) => r.id === p.same_as && r.status !== "done") : undefined;
      if (same && !hasContext) {
        const title = titleFromText(text) ?? p.undated?.[0]?.trim().slice(0, 200) ?? same.title;
        return { ok: false, message: "Такое дело уже есть", undated: [title], sameAs: same.id };
      }
      let undated = (p.undated ?? []).map((t) => t.trim().slice(0, 200)).filter(Boolean).slice(0, MAX_ITEMS);
      // Одно дело одной фразой — название дословно, как написал человек: модель любит пересказывать
      if (undated.length === 1 && !hasContext) undated = [titleFromText(text) ?? undated[0]];
      // Модель спросила «когда?», но не назвала дело для кнопки «Сделать сегодня»:
      // короткое сообщение само и есть название дела
      if (!undated.length && !hasContext && /когда/i.test(p.question ?? "")) {
        const t = titleFromText(text);
        if (t) undated = [t];
      }
      if (!undated.length) return ask();
      const message = p.question?.trim() || "Когда сделать?";
      return { ok: false, message, undated };
    }
  }
}
