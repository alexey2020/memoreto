import { enc } from "./crypto";
import { esc, sendMessage, tg, type Markup } from "./telegram";
import type { Env, UserRow } from "./types";

// ---------- Кнопки в чате ----------

export const BTN_TODAY = "📋 Дела на сегодня";
export const BTN_BACKLOG = "🗂 Бэклог";
export const BTN_SHOP = "🛒 Покупки";
export const BTN_FEEDBACK = "💬 Обратная связь";

/** Меняете набор нижних кнопок — увеличьте версию, и крон разошлёт новую клавиатуру всем */
export const KB_VERSION = 2;

/** Постоянная клавиатура под полем ввода */
export const replyKeyboard = (): Markup => ({
  // Вкладки: «Дела на сегодня», «Бэклог» и «Покупки» переключают экран на месте
  keyboard: [[{ text: BTN_TODAY }, { text: BTN_BACKLOG }], [{ text: BTN_SHOP }, { text: BTN_FEEDBACK }]],
  resize_keyboard: true,
  is_persistent: true,
});

/** Нажатие нижней кнопки приходит обычным текстом; старые клиенты могут обрезать эмодзи */
export const isTodayButton = (t: string) => /^(📋\s*)?дела на сегодня$/i.test(t);
export const isBacklogButton = (t: string) => /^(🗂\s*)?бэклог$/i.test(t);
export const isShopButton = (t: string) => /^(🛒\s*)?покупки$/iu.test(t);
export const isFeedbackButton = (t: string) => /^(💬\s*)?обратная связь$/i.test(t);

export const markKeyboard = (env: Env, userId: number) =>
  env.DB.prepare(`UPDATE users SET kb_version = ?1 WHERE id = ?2`).bind(KB_VERSION, userId).run();

/**
 * Раз в минуту: тем, у кого ещё нет актуальных кнопок, отправляем их одним сообщением.
 * Новые пользователи получают кнопки после выбора часового пояса.
 */
export async function rolloutKeyboard(env: Env, batch = 25) {
  const { results } = await env.DB.prepare(
    `SELECT id FROM users WHERE kb_version < ?1 AND tz_set = 1 AND blocked = 0 ORDER BY id LIMIT ?2`,
  )
    .bind(KB_VERSION, batch)
    .all<{ id: number }>();
  for (const { id } of results) {
    const res = await sendMessage(
      env,
      id,
      `Внизу — кнопки-вкладки 👇\n\n<b>${BTN_TODAY}</b> — список дел на сегодня.\n<b>${BTN_BACKLOG}</b> — дела на когда-нибудь.\nОни переключают экран на месте и всегда под рукой.\n\n<b>${BTN_FEEDBACK}</b> — написать разработчику: пожелания, жалобы, идеи.\n\nЕсли кнопок не видно, нажмите значок клавиатуры справа от поля ввода.`,
      replyKeyboard(),
    );
    if (res.error_code === 403) await env.DB.prepare(`UPDATE users SET blocked = 1 WHERE id = ?1`).bind(id).run();
    // Отмечаем и при ошибке, чтобы не слать одно и то же каждую минуту
    await markKeyboard(env, id);
  }
}

/**
 * Кнопка слева от поля ввода — меню команд (приложение открывается только командой /app).
 * Уходит в Telegram один раз после изменения.
 */
export async function syncMenuButton(env: Env) {
  const button = { type: "commands" };
  const value = JSON.stringify(button);
  const row = await env.DB.prepare(`SELECT value FROM meta WHERE key = 'menu_button'`).first<{ value: string }>();
  if (row?.value === value) return;
  const res = await tg(env, "setChatMenuButton", { menu_button: button });
  if (res.ok) await env.DB.prepare(`INSERT INTO meta (key, value) VALUES ('menu_button', ?1) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).bind(value).run();
}

// ---------- Обратная связь ----------

/** Режим закрывается сам после 30 минут тишины */
export const FEEDBACK_IDLE_MS = 30 * 60_000;

interface FeedbackState {
  /** последнее сообщение (или вход в режим) */
  at: number;
  /** сколько сообщений уже передано в этом заходе */
  n: number;
  /** последний альбом — на альбом отвечаем один раз */
  group?: string | null;
}

export interface IncomingMessage {
  message_id: number;
  text?: string;
  caption?: string;
  media_group_id?: string;
  voice?: { file_id: string };
  audio?: { file_id: string };
  video_note?: { file_id: string };
  photo?: { file_id: string }[];
  video?: { file_id: string };
  document?: { file_id: string; file_name?: string };
  sticker?: unknown;
  /** Сообщение, на которое ответили (reply) */
  reply_to_message?: { message_id: number };
}

export function feedbackState(user: UserRow, now: number): FeedbackState | null {
  if (!user.feedback) return null;
  try {
    const s = JSON.parse(user.feedback) as FeedbackState;
    return now - s.at <= FEEDBACK_IDLE_MS ? s : null;
  } catch {
    return null;
  }
}

const saveState = (env: Env, userId: number, s: FeedbackState | null) =>
  env.DB.prepare(`UPDATE users SET feedback = ?1 WHERE id = ?2`).bind(s ? JSON.stringify(s) : null, userId).run();

const DONE_KB: Markup = { inline_keyboard: [[{ text: "✅ Готово", callback_data: "fb:done" }]] };

export async function startFeedback(env: Env, user: UserRow, now: number) {
  await saveState(env, user.id, { at: now, n: 0 });
  await sendMessage(
    env,
    user.id,
    `💬 <b>Обратная связь</b>\n\nЗдесь можно написать любые пожелания, жалобы и идеи — всё уйдёт напрямую разработчику.\n\nМожно текстом, можно голосовым, можно приложить скриншоты. Сообщений может быть сколько угодно.\n\nКогда закончите, нажмите «Готово».`,
    DONE_KB,
  );
}

export async function stopFeedback(env: Env, user: UserRow, chatId?: number, messageId?: number) {
  await saveState(env, user.id, null);
  const text = "Спасибо! Обратная связь закрыта — дальше я снова разбираю сообщения как напоминания.";
  if (chatId && messageId) await tg(env, "editMessageText", { chat_id: chatId, message_id: messageId, text, reply_markup: { inline_keyboard: [] } });
  else await sendMessage(env, user.id, text);
}

function kindOf(m: IncomingMessage): { kind: string; fileId: string | null } {
  if (m.voice) return { kind: "voice", fileId: m.voice.file_id };
  if (m.audio) return { kind: "voice", fileId: m.audio.file_id };
  if (m.video_note) return { kind: "video", fileId: m.video_note.file_id };
  if (m.photo?.length) return { kind: "photo", fileId: m.photo.at(-1)!.file_id };
  if (m.video) return { kind: "video", fileId: m.video.file_id };
  if (m.document) return { kind: "document", fileId: m.document.file_id };
  if (m.text) return { kind: "text", fileId: null };
  return { kind: "other", fileId: null };
}

/**
 * Пересылает сообщение разработчику, записывает в базу и коротко отвечает пользователю.
 * inMode = false — это ответ (reply) на ответ разработчика: режим обратной связи не включаем.
 */
export async function relayFeedback(env: Env, user: UserRow, state: FeedbackState, m: IncomingMessage, now: number, inMode = true) {
  const { kind, fileId } = kindOf(m);
  let header: number | null = null;
  let copy: number | null = null;
  const admin = Number(env.ADMIN_ID);
  if (admin) {
    if (state.n === 0) {
      const who = `${esc(user.first_name)}${user.username ? ` (@${esc(user.username)})` : ""}, id <code>${user.id}</code>`;
      const h = await sendMessage(env, admin, `💬 Обратная связь от ${who}:\n<i>Чтобы ответить, нажмите «Ответить» на сообщении.</i>`);
      header = h.result?.message_id ?? null;
    }
    const c = await tg<{ message_id: number }>(env, "copyMessage", { chat_id: admin, from_chat_id: user.id, message_id: m.message_id });
    copy = c.result?.message_id ?? null;
  } else {
    console.warn("feedback: ADMIN_ID не задан, отзыв только записан в базу");
  }
  await env.DB.prepare(
    `INSERT INTO feedback (user_id, kind, text, file_id, message_id, created_at, direction, admin_msg, header_msg) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'in', ?7, ?8)`,
  )
    .bind(user.id, kind, await enc(env, user.id, m.text ?? m.caption ?? null), fileId, m.message_id, now, copy, header)
    .run();

  if (!inMode) {
    await sendMessage(env, user.id, "Передал разработчику, спасибо!");
    return;
  }
  const sameAlbum = !!m.media_group_id && m.media_group_id === state.group;
  await saveState(env, user.id, { at: now, n: state.n + 1, group: m.media_group_id ?? null });
  if (!sameAlbum) await sendMessage(env, user.id, "Передал, спасибо! Можно прислать ещё или нажать «Готово».", DONE_KB);
}

// ---------- Ответы разработчика ----------

export const isAdmin = (env: Env, userId: number) => !!Number(env.ADMIN_ID) && userId === Number(env.ADMIN_ID);

/** Разработчик ответил (reply) на отзыв или на строку «от кого» — отправляем ответ пользователю. false — это не ответ на отзыв. */
export async function handleAdminReply(env: Env, admin: UserRow, m: IncomingMessage, now: number): Promise<boolean> {
  const replyTo = m.reply_to_message?.message_id;
  if (!replyTo || !isAdmin(env, admin.id)) return false;
  const row = await env.DB.prepare(
    `SELECT f.user_id, u.first_name FROM feedback f JOIN users u ON u.id = f.user_id
     WHERE f.direction = 'in' AND (f.admin_msg = ?1 OR f.header_msg = ?1) ORDER BY f.id DESC LIMIT 1`,
  )
    .bind(replyTo)
    .first<{ user_id: number; first_name: string }>();
  if (!row) return false;

  const h = await sendMessage(
    env,
    row.user_id,
    `💬 <b>Ответ разработчика</b>\n<i>Чтобы ответить, нажмите «Ответить» на сообщении ниже или кнопку «${BTN_FEEDBACK}».</i>`,
  );
  if (!h.ok) {
    const blocked = h.error_code === 403;
    if (blocked) await env.DB.prepare(`UPDATE users SET blocked = 1 WHERE id = ?1`).bind(row.user_id).run();
    await sendMessage(env, admin.id, `⚠️ Не доставлено: ${esc(row.first_name)} ${blocked ? "заблокировал(а) бота" : "— Telegram не принял сообщение"}.`);
    return true;
  }
  const c = await tg<{ message_id: number }>(env, "copyMessage", { chat_id: row.user_id, from_chat_id: admin.id, message_id: m.message_id });
  const { kind, fileId } = kindOf(m);
  await env.DB.prepare(
    `INSERT INTO feedback (user_id, kind, text, file_id, message_id, created_at, direction, admin_msg, user_msg, header_msg) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'out', ?5, ?7, ?8)`,
  )
    .bind(row.user_id, kind, await enc(env, row.user_id, m.text ?? m.caption ?? null), fileId, m.message_id, now, c.result?.message_id ?? null, h.result?.message_id ?? null)
    .run();
  await sendMessage(env, admin.id, c.ok ? `✅ Отправлено: ${esc(row.first_name)}` : `⚠️ Заголовок ушёл, а само сообщение Telegram не принял.`);
  return true;
}

/** Пользователь ответил (reply) на ответ разработчика — пересылаем как отзыв, без включения режима. */
export async function handleReplyToAnswer(env: Env, user: UserRow, m: IncomingMessage, now: number): Promise<boolean> {
  const replyTo = m.reply_to_message?.message_id;
  if (!replyTo) return false;
  const row = await env.DB.prepare(
    `SELECT 1 FROM feedback WHERE user_id = ?1 AND direction = 'out' AND (user_msg = ?2 OR header_msg = ?2) LIMIT 1`,
  )
    .bind(user.id, replyTo)
    .first();
  if (!row) return false;
  await relayFeedback(env, user, { at: now, n: 0 }, m, now, false);
  return true;
}
