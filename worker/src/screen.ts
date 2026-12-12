/**
 * Один «экран» в чате вместо растущей истории. Список дня, бэклог, /list, карточка дела, черновик
 * показываются в одном сообщении бота:
 * — экран последний в чате → меняем его на месте;
 * — ниже уже что-то есть (напоминание, ответ) → присылаем экран внизу заново, а старый удаляем.
 * Сообщения человека, которые бот уже обработал, удаляются (tidy), чтобы экран оставался последним.
 */
import { deleteMessage, editMessage, sendMessage, tg, type Keyboard } from "./telegram";
import type { Env } from "./types";

export type View = { text: string; keyboard: Keyboard };

/** Telegram даёт удалить сообщение только в первые 48 часов — берём с запасом */
const DELETE_WINDOW_MS = 47 * 3_600_000;

/** Последнее сообщение в чате (бота или человека) — ниже экрана что-то есть? */
export const bumpLast = (env: Env, userId: number, messageId: number) =>
  env.DB.prepare(`UPDATE users SET last_msg = MAX(COALESCE(last_msg, 0), ?1) WHERE id = ?2`).bind(messageId, userId).run();

/** Показывает экран; возвращает номер его сообщения */
export async function showScreen(env: Env, userId: number, view: View): Promise<number | null> {
  const u = await env.DB.prepare(`SELECT screen_msg, screen_at, last_msg, dialog_msg, shop_at FROM users WHERE id = ?1`)
    .bind(userId)
    .first<{ screen_msg: number | null; screen_at: number | null; last_msg: number | null; dialog_msg: number | null; shop_at: number | null }>();
  // Экран сменился — вкладка «Покупки» закрыта (сама она включает режим заново после показа)
  if (u?.shop_at) await env.DB.prepare(`UPDATE users SET shop_at = NULL WHERE id = ?1`).bind(userId).run();
  const now = Date.now();
  // Ниже экрана только диалог (черновик, вопрос) — экран всё равно меняем на месте, диалог остаётся под ним
  const onlyDialogBelow = !!u?.dialog_msg && u.last_msg === u.dialog_msg && u.dialog_msg > (u.screen_msg ?? 0);
  if (u?.screen_msg && ((u.last_msg ?? 0) <= u.screen_msg || onlyDialogBelow)) {
    const r = await editMessage(env, userId, u.screen_msg, view.text, view.keyboard);
    if (r.ok || /not modified/.test(r.description ?? "")) return u.screen_msg;
  }
  const sent = await sendMessage(env, userId, view.text, view.keyboard, true);
  if (!sent.ok) return null;
  const id = sent.result!.message_id;
  if (u?.screen_msg && u.screen_msg !== id) {
    // Старый экран: удалить, а если уже нельзя (старше 48 часов) — хотя бы убрать кнопки
    const fresh = u.screen_at && now - u.screen_at < DELETE_WINDOW_MS;
    const del = fresh ? await deleteMessage(env, userId, u.screen_msg) : { ok: false };
    if (!del.ok) await tg(env, "editMessageReplyMarkup", { chat_id: userId, message_id: u.screen_msg, reply_markup: { inline_keyboard: [] } });
  }
  await env.DB.prepare(`UPDATE users SET screen_msg = ?1, screen_at = ?2 WHERE id = ?3`).bind(id, now, userId).run();
  return id;
}

/** Экран с заметкой сверху (например, похвала после «Сделано») */
export const withNotice = (v: View, notice: string): View => ({ text: `${notice}\n\n${v.text}`, keyboard: v.keyboard });

/** Номер сообщения-экрана (например, чтобы понять, нажата ли кнопка на нём) */
export const screenId = async (env: Env, userId: number) =>
  (await env.DB.prepare(`SELECT screen_msg FROM users WHERE id = ?1`).bind(userId).first<{ screen_msg: number | null }>())?.screen_msg ?? null;

/**
 * Пришло сообщение человека: теперь оно последнее в чате. Возвращает прежний last_msg —
 * если сообщение потом удалим (tidy), вернём его обратно, и экран снова окажется последним.
 */
export async function noteIncoming(env: Env, userId: number, messageId: number): Promise<number | null> {
  const row = await env.DB.prepare(`SELECT last_msg FROM users WHERE id = ?1`).bind(userId).first<{ last_msg: number | null }>();
  await bumpLast(env, userId, messageId);
  return row?.last_msg ?? null;
}

/** Сообщение человека уже обработано — убираем его из чата */
export async function tidy(env: Env, userId: number, messageId: number, prevLast: number | null) {
  const r = await deleteMessage(env, userId, messageId);
  if (r.ok) await env.DB.prepare(`UPDATE users SET last_msg = ?1 WHERE id = ?2 AND last_msg = ?3`).bind(prevLast, userId, messageId).run();
}

/**
 * Диалог — отдельное сообщение под экраном: черновик с «Сохранить / Отмена», вопрос «когда напомнить?»,
 * ошибка разбора. Экран (список дня) при этом не трогаем. Над диалогом остаются фраза человека и «⏳ Разбираю…»
 * (dialog_extra) — они уходят из чата вместе с диалогом.
 * Диалог один: если он последний в чате — меняем на месте, иначе старый удаляем и присылаем новый.
 */
type DialogRow = { dialog_msg: number | null; dialog_prev: number | null; dialog_extra: string | null; last_msg: number | null };
const readDialog = (env: Env, userId: number) =>
  env.DB.prepare(`SELECT dialog_msg, dialog_prev, dialog_extra, last_msg FROM users WHERE id = ?1`).bind(userId).first<DialogRow>();
const extrasOf = (u: DialogRow | null): number[] => {
  try {
    return u?.dialog_extra ? (JSON.parse(u.dialog_extra) as number[]) : [];
  } catch {
    return [];
  }
};

/**
 * Человек написал фразу для разбора: она остаётся в чате до ответа на черновик.
 * Прежний черновик или вопрос уходит сразу, а фразы копятся — их уберёт closeDialog.
 */
export async function beginDialog(env: Env, userId: number, messageId: number, prevLast: number | null) {
  const u = await readDialog(env, userId);
  const extras = extrasOf(u);
  if (u?.dialog_msg) await dropMessage(env, userId, u.dialog_msg);
  // Что было последним до всей цепочки — туда вернёмся, когда диалог закроют
  const prev = extras.length || u?.dialog_msg ? u!.dialog_prev : prevLast;
  await env.DB.prepare(`UPDATE users SET dialog_msg = NULL, dialog_prev = ?1, dialog_extra = ?2 WHERE id = ?3`)
    .bind(prev, JSON.stringify([...extras, messageId]), userId)
    .run();
}

/** «⏳ Разбираю…» — отдельным сообщением под фразой; уходит вместе с диалогом */
export async function showThinking(env: Env, userId: number) {
  const sent = await sendMessage(env, userId, "⏳ Разбираю…", undefined, true);
  if (!sent.ok) return;
  const u = await readDialog(env, userId);
  await env.DB.prepare(`UPDATE users SET dialog_extra = ?1 WHERE id = ?2`).bind(JSON.stringify([...extrasOf(u), sent.result!.message_id]), userId).run();
}

export async function showDialog(env: Env, userId: number, view: View): Promise<number | null> {
  const u = await readDialog(env, userId);
  if (u?.dialog_msg && (u.last_msg ?? 0) <= u.dialog_msg) {
    const r = await editMessage(env, userId, u.dialog_msg, view.text, view.keyboard);
    if (r.ok || /not modified/.test(r.description ?? "")) return u.dialog_msg;
  }
  if (u?.dialog_msg) await dropMessage(env, userId, u.dialog_msg);
  // Что было последним до диалога — туда вернёмся, когда диалог закроют
  const prev = extrasOf(u).length || (u?.dialog_msg && u.last_msg === u.dialog_msg) ? (u?.dialog_prev ?? null) : (u?.last_msg ?? null);
  const sent = await sendMessage(env, userId, view.text, view.keyboard, true);
  if (!sent.ok) return null;
  const id = sent.result!.message_id;
  await env.DB.prepare(`UPDATE users SET dialog_msg = ?1, dialog_prev = ?2 WHERE id = ?3`).bind(id, prev, userId).run();
  return id;
}

/** Диалог закончен (сохранили, отменили, закрыли) — убираем его из чата вместе с фразой и «Разбираю…» */
export async function closeDialog(env: Env, userId: number) {
  const u = await readDialog(env, userId);
  const ids = [...extrasOf(u), ...(u?.dialog_msg ? [u.dialog_msg] : [])];
  if (!ids.length) return;
  let allDeleted = true;
  for (const id of ids) if (!(await dropMessage(env, userId, id))) allDeleted = false;
  const top = Math.max(...ids);
  await env.DB.prepare(
    `UPDATE users SET dialog_msg = NULL, dialog_prev = NULL, dialog_extra = NULL,
       last_msg = CASE WHEN ?1 AND last_msg <= ?2 THEN ?3 ELSE last_msg END WHERE id = ?4`,
  )
    .bind(allDeleted ? 1 : 0, top, u!.dialog_prev, userId)
    .run();
}

/** Удалить сообщение; если уже нельзя (старше 48 часов) — хотя бы снять кнопки. true — удалено. */
async function dropMessage(env: Env, userId: number, messageId: number): Promise<boolean> {
  const r = await deleteMessage(env, userId, messageId);
  if (!r.ok) await tg(env, "editMessageReplyMarkup", { chat_id: userId, message_id: messageId, reply_markup: { inline_keyboard: [] } });
  return r.ok;
}
