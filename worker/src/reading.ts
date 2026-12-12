import { decRow, decRows, enc } from "./crypto";
import { adjustLog, fmtPace, forecastDay, pace, percent, pluralRu, readPages, streak, sumLogs, totalPages, daysBetween, type BookStatus, type DayLog } from "../../shared/reading";
import { fmtDateRu, fmtDay, localDay, normalizeRule, parseDate } from "../../shared/schedule";
import { logEvent, saveReminder, UserError } from "./db";
import { getOcc, markDone, type OccFull } from "./notify";
import { esc, sendMessage, type Keyboard } from "./telegram";
import { LIMITS, type Defer, type Env, type UserRow } from "./types";

export interface BookRow {
  id: number;
  user_id: number;
  title: string;
  author: string;
  first_page: number;
  last_page: number;
  pos: number;
  status: BookStatus;
  started_day: string | null;
  finished_day: string | null;
  created_at: number;
}

const STATUSES: BookStatus[] = ["reading", "queue", "done"];

export const listBooks = async (env: Env, userId: number) =>
  decRows(env, (await env.DB.prepare(`SELECT * FROM books WHERE user_id = ?1 AND deleted_at IS NULL ORDER BY id`).bind(userId).all<BookRow>()).results, ["title", "author"], () => userId);

export const getBook = async (env: Env, userId: number, id: number) =>
  decRow(env, await env.DB.prepare(`SELECT * FROM books WHERE id = ?1 AND user_id = ?2 AND deleted_at IS NULL`).bind(id, userId).first<BookRow>(), ["title", "author"], () => userId);

export async function listLog(db: D1Database, userId: number) {
  const { results } = await db
    .prepare(`SELECT l.book_id, l.day, l.pages FROM reading_log l JOIN books b ON b.id = l.book_id WHERE l.user_id = ?1 AND b.deleted_at IS NULL ORDER BY l.day`)
    .bind(userId)
    .all<{ book_id: number; day: string; pages: number }>();
  return results;
}

async function bookLog(db: D1Database, bookId: number): Promise<DayLog> {
  const { results } = await db.prepare(`SELECT day, pages FROM reading_log WHERE book_id = ?1`).bind(bookId).all<{ day: string; pages: number }>();
  return Object.fromEntries(results.map((r) => [r.day, r.pages]));
}

/** Все дни чтения человека по всем книгам */
export async function userLog(db: D1Database, userId: number): Promise<DayLog> {
  const rows = await listLog(db, userId);
  return sumLogs(rows.map((r) => ({ [r.day]: r.pages })));
}

export const bookJson = (b: BookRow) => ({
  id: b.id,
  title: b.title,
  author: b.author,
  firstPage: b.first_page,
  lastPage: b.last_page,
  pos: b.pos,
  status: b.status,
  startedDay: b.started_day,
  finishedDay: b.finished_day,
});

const base = (b: BookRow) => ({ firstPage: b.first_page, lastPage: b.last_page, pos: b.pos });
const today = (user: UserRow, now: number) => fmtDay(localDay(now, user.tz));

function int(v: unknown): number | null {
  const n = typeof v === "number" ? v : Number(String(v ?? "").trim());
  return Number.isInteger(n) ? n : null;
}

/** Проверяет данные книги из формы. pos — страница, на которой остановились; пусто — не начата. */
export function validateBook(raw: any) {
  const title = String(raw?.title ?? "").trim();
  if (!title) throw new UserError("Укажите название");
  if (title.length > LIMITS.bookTitle) throw new UserError(`Название — не длиннее ${LIMITS.bookTitle} символов`);
  const author = String(raw?.author ?? "").trim().slice(0, LIMITS.bookAuthor);
  const firstPage = raw?.firstPage === undefined || raw?.firstPage === "" || raw?.firstPage === null ? 1 : int(raw.firstPage);
  if (firstPage === null || firstPage < 1) throw new UserError("Первая страница — число не меньше 1");
  const lastPage = int(raw?.lastPage);
  if (lastPage === null || lastPage < firstPage) throw new UserError("Последняя страница — число не меньше первой");
  if (lastPage > LIMITS.bookPages) throw new UserError("Слишком много страниц");
  const status: BookStatus = STATUSES.includes(raw?.status) ? raw.status : "reading";
  let pos = raw?.pos === undefined || raw?.pos === null || raw?.pos === "" ? firstPage - 1 : int(raw.pos);
  if (pos === null) throw new UserError("Страница, на которой остановились, — число");
  pos = Math.max(firstPage - 1, Math.min(lastPage, pos));
  return { title, author, firstPage, lastPage, status, pos };
}

/**
 * Напоминание «Почитать» — обычное напоминание вида read, каждый день в 21:00.
 * Создаём один раз: если человек его удалил, сами не возвращаем.
 */
export async function ensureReadReminder(env: Env, user: UserRow, now = Date.now()) {
  const exists = await env.DB.prepare(`SELECT id FROM reminders WHERE user_id = ?1 AND kind = 'read' LIMIT 1`).bind(user.id).first();
  if (exists) return;
  const id = await saveReminder(
    env,
    user,
    { title: "Почитать", note: "", categoryId: null, rule: normalizeRule({ type: "daily", every: 1, times: ["21:00"] }), nagEvery: null, nagMax: null, enabled: true },
    null,
    now,
  );
  await env.DB.prepare(`UPDATE reminders SET kind = 'read' WHERE id = ?1`).bind(id).run();
}

export async function createBook(env: Env, user: UserRow, raw: any, now = Date.now()): Promise<number> {
  const b = validateBook(raw);
  const count = await env.DB.prepare(`SELECT COUNT(*) AS n FROM books WHERE user_id = ?1 AND deleted_at IS NULL`).bind(user.id).first<{ n: number }>();
  if ((count?.n ?? 0) >= LIMITS.books) throw new UserError(`Не больше ${LIMITS.books} книг`);
  const day = today(user, now);
  const started = b.pos > b.firstPage - 1;
  const done = b.status === "done" || b.pos >= b.lastPage;
  const row = await env.DB.prepare(
    `INSERT INTO books (user_id, title, author, first_page, last_page, pos, status, started_day, finished_day, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10) RETURNING id`,
  )
    .bind(user.id, await enc(env, user.id, b.title), await enc(env, user.id, b.author), b.firstPage, b.lastPage, done ? b.lastPage : b.pos, done ? "done" : b.status, started || done ? day : null, done ? day : null, now)
    .first<{ id: number }>();
  if (!done) await ensureReadReminder(env, user, now);
  return row!.id;
}

/** Изменение книги из формы. Если поменялась страница — разница попадает в журнал, как при обычной записи. */
export async function updateBook(env: Env, user: UserRow, id: number, raw: any, now = Date.now()) {
  const book = await getBook(env, user.id, id);
  if (!book) throw new UserError("Книга не найдена");
  const b = validateBook(raw);
  await env.DB.prepare(`UPDATE books SET title = ?1, author = ?2, first_page = ?3, last_page = ?4, status = ?5 WHERE id = ?6`)
    .bind(await enc(env, user.id, b.title), await enc(env, user.id, b.author), b.firstPage, b.lastPage, b.status, id)
    .run();
  const fresh = (await getBook(env, user.id, id))!;
  // «Прочитана» без последней страницы — значит, дочитали
  const page = b.status === "done" ? b.lastPage : b.pos;
  if (page !== book.pos || (b.status === "done") !== (book.status === "done")) await setPosition(env, user, fresh, page, now);
  if (b.status !== "done") await ensureReadReminder(env, user, now);
}

export interface PositionResult {
  book: BookRow;
  delta: number;
  finished: boolean;
}

/** Остановились на странице page: пересчитывает журнал, статус и даты начала и окончания */
export async function setPosition(env: Env, user: UserRow, book: BookRow, page: number, now = Date.now()): Promise<PositionResult> {
  const day = today(user, now);
  const cur = Math.max(book.first_page - 1, Math.min(book.last_page, Math.round(page)));
  const delta = cur - book.pos;

  const stmts: D1PreparedStatement[] = [];
  if (delta > 0) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO reading_log (book_id, user_id, day, pages) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT (book_id, day) DO UPDATE SET pages = pages + excluded.pages`,
      ).bind(book.id, user.id, day, delta),
    );
  } else if (delta < 0) {
    const log = adjustLog(await bookLog(env.DB, book.id), delta, day);
    stmts.push(env.DB.prepare(`DELETE FROM reading_log WHERE book_id = ?1`).bind(book.id));
    for (const [d, n] of Object.entries(log)) {
      stmts.push(env.DB.prepare(`INSERT INTO reading_log (book_id, user_id, day, pages) VALUES (?1, ?2, ?3, ?4)`).bind(book.id, user.id, d, n));
    }
  }

  const finished = cur >= book.last_page;
  let status: BookStatus = book.status;
  let started = book.started_day;
  let finishedDay = book.finished_day;
  if (finished) {
    status = "done";
    finishedDay = finishedDay && book.status === "done" ? finishedDay : day;
  } else {
    if (status === "done" || (delta > 0 && status === "queue")) status = "reading";
    finishedDay = null;
  }
  if (cur <= book.first_page - 1) started = null;
  else if (!started) started = day;

  stmts.push(
    env.DB.prepare(`UPDATE books SET pos = ?1, status = ?2, started_day = ?3, finished_day = ?4 WHERE id = ?5`).bind(cur, status, started, finishedDay, book.id),
  );
  await env.DB.batch(stmts);
  if (delta) await logEvent(env.DB, { userId: user.id, type: "read", at: now, data: { bookId: book.id, pages: delta } });
  const justFinished = finished && book.status !== "done";
  if (justFinished) await logEvent(env.DB, { userId: user.id, type: "book_done", at: now, data: { bookId: book.id } });
  return { book: { ...book, pos: cur, status, started_day: started, finished_day: finishedDay }, delta, finished: justFinished };
}

/**
 * Чтение записали — закрываем напоминание «Почитать»: то, по которому пришли,
 * а если записали просто так — открытое сегодняшнее, если оно есть.
 */
export async function closeReadOcc(env: Env, userId: number, occId: number | null | undefined, now: number, defer?: Defer) {
  let occ: OccFull | null = occId ? await getOcc(env, occId) : null;
  if (!occ) {
    const row = await env.DB.prepare(
      `SELECT o.id FROM occurrences o JOIN reminders r ON r.id = o.reminder_id
       WHERE o.user_id = ?1 AND r.kind = 'read' AND o.state IN ('active','snoozed') ORDER BY o.due_at DESC LIMIT 1`,
    )
      .bind(userId)
      .first<{ id: number }>();
    if (row) occ = await getOcc(env, row.id);
  }
  if (occ && occ.user_id === userId && occ.kind === "read") await markDone(env, occ, now, defer);
}

// ---------- Тексты ----------

const pagesWord = (n: number) => `${n} ${pluralRu(n, ["страница", "страницы", "страниц"])}`;
const daysWord = (n: number) => `${n} ${pluralRu(n, ["день", "дня", "дней"])}`;

/** Что сказать после записи страницы: прогресс книги, цель на сегодня, серия, прогноз */
export async function progressText(env: Env, user: UserRow, r: PositionResult, now = Date.now()): Promise<string> {
  const b = r.book;
  const day = today(user, now);
  const all = await userLog(env.DB, user.id);
  const todayPages = all[day] ?? 0;
  const goal = user.reading_goal;
  const s = streak(all, day);

  if (r.finished) {
    const lines = [`🎉 <b>Книга дочитана!</b>`, `«${esc(b.title)}» — ${pagesWord(totalPages(base(b)))}`];
    if (b.started_day) {
      const d = daysBetween(b.started_day, day) + 1;
      lines.push(`С ${fmtDateRu(parseDate(b.started_day)!)} — ${daysWord(d)}, около ${fmtPace(totalPages(base(b)) / d)} стр. в день.`);
    }
    lines.push("", "Это большое дело. Можно немного побыть с ощущением, что книга прочитана.");
    return lines.join("\n");
  }

  const head =
    r.delta > 0 ? `📖 <b>${esc(b.title)}</b>: +${r.delta} стр.` : r.delta < 0 ? `📖 <b>${esc(b.title)}</b>: исправлено` : `📖 <b>${esc(b.title)}</b>: без изменений`;
  const lines = [head];
  lines.push(readPages(base(b)) > 0 ? `Сейчас стр. ${b.pos} из ${b.last_page} · ${percent(base(b))}%` : "Книга пока не начата");
  lines.push(`Сегодня: ${todayPages} из ${goal} стр.${todayPages >= goal ? " ✅" : ""}${s > 1 ? ` · серия ${daysWord(s)}` : ""}`);
  const bookLogNow = await bookLog(env.DB, b.id);
  const f = forecastDay(base(b), bookLogNow, day);
  const p = pace(bookLogNow, day);
  if (f && p > 0) lines.push(`При ${fmtPace(p)} стр. в день дочитаете к ${fmtDateRu(parseDate(f)!)}.`);
  return lines.join("\n");
}

// ---------- Ввод страницы в чате ----------

/** Сколько ждём номер страницы после вопроса */
const PENDING_MS = 3 * 3600_000;

interface ReadPending {
  bookId: number;
  occ: number | null;
  at: number;
}

function readPendingOf(user: UserRow, now: number): ReadPending | null {
  if (!user.read_pending) return null;
  try {
    const p = JSON.parse(user.read_pending) as ReadPending;
    return now - p.at <= PENDING_MS ? p : null;
  } catch {
    return null;
  }
}

const setReadPending = (env: Env, userId: number, p: ReadPending | null) =>
  env.DB.prepare(`UPDATE users SET read_pending = ?1 WHERE id = ?2`).bind(p ? JSON.stringify(p) : null, userId).run();

/** «Записать чтение»: одна книга в чтении — сразу спрашиваем страницу, несколько — сначала какую */
export async function startReading(env: Env, user: UserRow, occ: number | null, now = Date.now()) {
  const books = (await listBooks(env, user.id)).filter((b) => b.status === "reading");
  if (!books.length) {
    await sendMessage(env, user.id, "Сейчас нет книги, которую вы читаете. Добавьте её в приложении (/app) — там же очередь и прочитанное. Или напишите, например: «начал читать «Мастера и Маргариту», 480 страниц».");
    return;
  }
  if (books.length === 1) return askPage(env, user, books[0], occ, now);
  await sendMessage(env, user.id, "Какую книгу читали?", {
    inline_keyboard: books.slice(0, 10).map((b) => [{ text: b.title.slice(0, 60), callback_data: `rb:${b.id}:${occ ?? 0}` }]),
  });
}

async function askPage(env: Env, user: UserRow, book: BookRow, occ: number | null, now: number) {
  await setReadPending(env, user.id, { bookId: book.id, occ, at: now });
  const started = book.pos > book.first_page - 1;
  const where = started ? `Сейчас: стр. ${book.pos} из ${book.last_page}.` : `Текст начинается со стр. ${book.first_page}.`;
  const quick = [10, 20, 30]
    .map((n) => Math.min(book.last_page, Math.max(book.pos, book.first_page - 1) + n))
    .filter((p, i, a) => p > book.pos && a.indexOf(p) === i)
    .map((p) => ({ text: `стр. ${p}`, callback_data: `ra:${book.id}:${p}:${occ ?? 0}` }));
  const kb: Keyboard = { inline_keyboard: [...(quick.length ? [quick] : []), [{ text: "✖️ Отмена", callback_data: "rc" }]] };
  await sendMessage(env, user.id, `📖 <b>${esc(book.title)}</b>\n${where}\nНа какой странице остановились? Пришлите номер.`, kb);
}

export async function recordPage(env: Env, user: UserRow, book: BookRow, page: number, occ: number | null, now: number, defer?: Defer) {
  await setReadPending(env, user.id, null);
  const res = await setPosition(env, user, book, page, now);
  await sendMessage(env, user.id, await progressText(env, user, res, now));
  if (res.delta > 0 || res.finished) await closeReadOcc(env, user.id, occ, now, defer);
}

const PAGE_RE = /^(?:стр\.?|страниц[аеуы]?|с\.)?\s*(\d{1,6})\s*(?:стр\.?|страниц[аеуы]?)?$/iu;

/** Номер страницы в ответ на вопрос. true — сообщение обработано здесь. */
export async function handleReadText(env: Env, user: UserRow, text: string, now = Date.now(), defer?: Defer): Promise<boolean> {
  const p = readPendingOf(user, now);
  if (!p) return false;
  const m = PAGE_RE.exec(text.trim());
  if (!m) {
    // Похоже, человек пишет о другом — перестаём ждать номер страницы
    await setReadPending(env, user.id, null);
    return false;
  }
  const book = await getBook(env, user.id, p.bookId);
  if (!book) {
    await setReadPending(env, user.id, null);
    return false;
  }
  const page = Number(m[1]);
  if (page > book.last_page + 50) {
    await sendMessage(env, user.id, `В книге ${book.last_page} стр. Пришлите номер страницы, на которой остановились.`);
    return true;
  }
  await recordPage(env, user, book, page, p.occ, now, defer);
  return true;
}

/** Кнопки ввода: rb — выбрать книгу, ra — быстрый ответ страницей, rc — отмена. Возвращает текст для всплывашки. */
export async function handleReadButton(env: Env, user: UserRow, data: string, now = Date.now(), defer?: Defer): Promise<string | undefined> {
  if (data === "rc") {
    await setReadPending(env, user.id, null);
    return "Хорошо, не записываю";
  }
  const pick = /^rb:(\d+):(\d+)$/.exec(data);
  if (pick) {
    const book = await getBook(env, user.id, Number(pick[1]));
    if (!book) return "Книга не найдена";
    await askPage(env, user, book, Number(pick[2]) || null, now);
    return;
  }
  const quick = /^ra:(\d+):(\d+):(\d+)$/.exec(data);
  if (quick) {
    const book = await getBook(env, user.id, Number(quick[1]));
    if (!book) return "Книга не найдена";
    const page = Number(quick[2]);
    if (page <= book.pos) return "Эта страница уже записана";
    await recordPage(env, user, book, page, Number(quick[3]) || null, now, defer);
    return "Записано";
  }
  return;
}

/** Очки для графика «Чтение» в Замерах: страницы за скользящие 7 дней */
export { weeklyPoints } from "../../shared/reading";
