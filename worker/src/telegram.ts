import type { Env } from "./types";

export interface TgResult<T> {
  ok: boolean;
  result?: T;
  /** 403 — пользователь заблокировал бота */
  error_code?: number;
  description?: string;
}

/**
 * Вызов Bot API. Никогда не бросает исключение: при ошибке пишет в лог и
 * возвращает { ok: false }, чтобы сбой одного сообщения не ломал остальную работу.
 * В локальной разработке без настоящего токена вызовы только логируются.
 */
export async function tg<T = unknown>(env: Env, method: string, params: Record<string, unknown> = {}): Promise<TgResult<T>> {
  if (isDry(env)) {
    console.log(`[telegram dry-run] ${method}`, JSON.stringify(params));
    return { ok: true, result: { message_id: Math.floor(Math.random() * 1e6) } as T };
  }
  try {
    const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(params),
    });
    const json = (await res.json()) as TgResult<T>;
    // «message is not modified» — повторное нажатие той же кнопки, это не ошибка
    if (!json.ok && !/not modified/.test(json.description ?? "")) console.error(`telegram ${method} failed: ${json.description}`);
    return json;
  } catch (e) {
    console.error(`telegram ${method} error`, e);
    return { ok: false };
  }
}

export const isDry = (env: Env) => env.DEV_AUTH === "1" && (!env.BOT_TOKEN || env.BOT_TOKEN === "dev");

export const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export type Keyboard = { inline_keyboard: unknown[][] };
/** Кнопки под сообщением или постоянная клавиатура под полем ввода */
export type Markup = Keyboard | { keyboard: { text: string }[][]; resize_keyboard?: boolean; is_persistent?: boolean } | { remove_keyboard: true };

/** silent — без звука уведомления (экран бота: человек сам только что нажал кнопку) */
export async function sendMessage(env: Env, chatId: number, text: string, replyMarkup?: Markup, silent = false) {
  const res = await tg<{ message_id: number }>(env, "sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    ...(silent ? { disable_notification: true } : {}),
  });
  // Запоминаем последнее сообщение в чате: экран (screen.ts) должен понимать, есть ли что-то ниже него
  if (res.ok && res.result && chatId > 0) {
    await env.DB.prepare(`UPDATE users SET last_msg = MAX(COALESCE(last_msg, 0), ?1) WHERE id = ?2`).bind(res.result.message_id, chatId).run();
  }
  return res;
}

export const editMessage = (env: Env, chatId: number, messageId: number, text: string, replyMarkup?: Keyboard) =>
  tg(env, "editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text,
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    reply_markup: replyMarkup ?? { inline_keyboard: [] },
  });

export const editKeyboard = (env: Env, chatId: number, messageId: number, replyMarkup: Keyboard) =>
  tg(env, "editMessageReplyMarkup", { chat_id: chatId, message_id: messageId, reply_markup: replyMarkup });

export const deleteMessage = (env: Env, chatId: number, messageId: number) =>
  tg(env, "deleteMessage", { chat_id: chatId, message_id: messageId });

/** Кнопка, открывающая Mini App на нужном экране */
export const appButton = (env: Env, text: string, path = "/") => ({
  text,
  web_app: { url: path === "/" ? `${env.APP_URL}/app/` : `${env.APP_URL}/app/?go=${encodeURIComponent(path)}` },
});
