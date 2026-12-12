/**
 * Кольцо Pebble Index 01. Нажали кнопку, сказали — приложение Pebble шлёт вебхук на личную ссылку
 * /bot/ring/<ключ>: multipart/form-data с полями transcription (текст), audio (m4a, не нужен нам),
 * recordedAt и заголовком X-Index-Delivery. Дело сразу уходит в бэклог, в категорию «💍 С кольца»:
 * подтвердить с кольца нечем. https://developer.repebble.com/index-01/webhooks/
 */
import { COLORS } from "../../shared/colors";
import { backlogItem, insertBacklog, isRingCategory, RING_CATEGORY } from "./backlog";
import { enc } from "./crypto";
import { getUser, listCategories } from "./db";
import { editMessage, esc, sendMessage } from "./telegram";
import type { Env, UserRow } from "./types";

/** Больше стольких записей в час не принимаем — защита от зациклившегося клиента */
export const RING_PER_HOUR = 30;
const RING_NAME = `💍 ${RING_CATEGORY}`;

const newKey = () => {
  const b = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

export const ringUrl = (env: Env, key: string) => `${env.APP_URL.replace(/\/$/, "")}/bot/ring/${key}`;

/** Ключ человека; нет — заводим. fresh — заменить (старая ссылка перестанет работать). */
export async function ringKey(env: Env, userId: number, fresh = false): Promise<string> {
  if (!fresh) {
    const row = await env.DB.prepare(`SELECT ring_key FROM users WHERE id = ?1`).bind(userId).first<{ ring_key: string | null }>();
    if (row?.ring_key) return row.ring_key;
  }
  const key = newKey();
  await env.DB.prepare(`UPDATE users SET ring_key = ?1 WHERE id = ?2`).bind(key, userId).run();
  return key;
}

export function ringText(env: Env, key: string): string {
  return [
    "💍 <b>Кольцо Pebble Index 01</b>",
    "",
    "Нажмите на кольце кнопку и скажите дело — оно сразу попадёт в бэклог, в категорию «💍 С кольца».",
    "",
    "<b>Как подключить</b>",
    "1. В приложении Pebble: Index → Ring Button → «Double click &amp; hold» → «Webhook only».",
    "2. Вставьте ссылку ниже, данные — «Transcription only». Заголовки и подпись не нужны. Save.",
    "3. Проверка — «Send test event»: я отвечу «Кольцо подключено».",
    "4. Дважды нажмите и держите кольцо, скажите, например: «купить батарейки».",
    "",
    `<code>${esc(ringUrl(env, key))}</code>`,
    "",
    "<i>Ссылка личная: кто её знает, может добавлять вам дела. Если она куда-то попала — нажмите «Новая ссылка», старая перестанет работать.</i>",
  ].join("\n");
}

export const ringKeyboard = { inline_keyboard: [[{ text: "🔄 Новая ссылка", callback_data: "ringnew" }]] };

export async function showRing(env: Env, user: UserRow) {
  await sendMessage(env, user.id, ringText(env, await ringKey(env, user.id)), ringKeyboard);
}

export async function rotateRing(env: Env, user: UserRow, chatId: number, messageId: number) {
  await editMessage(env, chatId, messageId, ringText(env, await ringKey(env, user.id, true)), ringKeyboard);
}

/** Категория «💍 С кольца»: есть — берём, нет — заводим */
async function ringCategory(env: Env, user: UserRow, now: number) {
  const cats = await listCategories(env, user.id);
  const found = cats.find((c) => isRingCategory(c.name));
  if (found) return found;
  const pos = await env.DB.prepare(`SELECT MAX(position) AS p FROM categories WHERE user_id = ?1`).bind(user.id).first<{ p: number | null }>();
  const color = COLORS[cats.length % COLORS.length];
  const row = await env.DB.prepare(`INSERT INTO categories (user_id, name, color, position, created_at) VALUES (?1, ?2, ?3, ?4, ?5) RETURNING id`)
    .bind(user.id, await enc(env, user.id, RING_NAME), color, (pos?.p ?? 0) + 1, now)
    .first<{ id: number }>();
  return { id: row!.id, name: RING_NAME, color };
}

/** Текст записи из тела вебхука: multipart (как шлёт кольцо), JSON или просто текст */
export async function ringTranscript(req: Request): Promise<string> {
  const type = req.headers.get("content-type") ?? "";
  const pick = (o: Record<string, unknown>) => {
    for (const k of ["transcription", "transcript", "text"]) if (typeof o[k] === "string") return o[k] as string;
    return "";
  };
  try {
    if (type.includes("multipart/form-data") || type.includes("application/x-www-form-urlencoded")) {
      const form = await req.formData();
      return pick(Object.fromEntries([...form.entries()].filter(([, v]) => typeof v === "string")));
    }
    if (type.includes("json")) return pick((await req.json()) as Record<string, unknown>);
    return await req.text();
  } catch {
    return "";
  }
}

const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);

export type RingResult = { status: number; body: Record<string, unknown> };

/** Принять запись кольца: в бэклог, а в чат — короткое тихое сообщение */
export async function acceptRing(env: Env, key: string, delivery: string | null, text: string, now = Date.now(), test = false): Promise<RingResult> {
  if (!key || key.length < 16) return { status: 404, body: { error: "not found" } };
  const row = await env.DB.prepare(`SELECT id FROM users WHERE ring_key = ?1`).bind(key).first<{ id: number }>();
  if (!row) return { status: 404, body: { error: "not found" } };
  const user = (await getUser(env.DB, row.id))!;

  const recent = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ring_deliveries WHERE user_id = ?1 AND at > ?2`).bind(user.id, now - 3_600_000).first<{ n: number }>();
  if ((recent?.n ?? 0) >= RING_PER_HOUR) return { status: 429, body: { error: "too many" } };
  // Повтор той же записи (клиент не дождался ответа и отправил снова) — молча подтверждаем
  const id = delivery?.slice(0, 100) || `t${now}`;
  const fresh = await env.DB.prepare(`INSERT OR IGNORE INTO ring_deliveries (user_id, delivery, at) VALUES (?1, ?2, ?3)`).bind(user.id, id, now).run();
  if (!fresh.meta.changes) return { status: 200, body: { ok: true, duplicate: true } };

  // «Send test event» в приложении Pebble: в бэклог не кладём, только подтверждаем, что связь есть
  if (test) {
    await sendMessage(env, user.id, "💍 Кольцо подключено ✅\nТеперь скажите дело в кольцо — оно появится в бэклоге, в категории «💍 С кольца».", undefined, true);
    return { status: 200, body: { ok: true, test: true } };
  }

  const clean = text.replace(/\s+/g, " ").trim().replace(/[.!]+$/, "");
  if (!clean) {
    await sendMessage(env, user.id, "💍 Не расслышал — попробуйте ещё раз. Если в приложении Pebble выбран режим «Recording», переключите на «Transcription».", undefined, true);
    return { status: 200, body: { ok: true, saved: 0 } };
  }
  // Одна запись — одно дело, текстом расшифровки как есть: деление по запятым превращало «1, 3, 3, 7» в отдельные дела
  const titles = [clean.slice(0, 200)];
  const cat = await ringCategory(env, user, now);
  const { saved, skipped, left } = await insertBacklog(env, user, titles.map((t) => backlogItem(cap(t), cat)), now);
  const lines = saved.map((d) => `• ${esc(d.title)}`);
  const notes: string[] = [];
  if (skipped.length) notes.push(`уже есть: ${skipped.map((d) => esc(d.title)).join(", ")}`);
  if (left > 0) notes.push("не поместилось — достигнут лимит дел");
  const head = saved.length ? `💍 В бэклог${saved.length > 1 ? ` ${saved.length} дела` : ""}:` : "💍 Ничего не добавил";
  await sendMessage(env, user.id, [head, ...lines, ...(notes.length ? [`<i>${notes.join("; ")}</i>`] : [])].join("\n"), { inline_keyboard: [[{ text: "🗂 Бэклог", callback_data: "bl" }]] }, true);
  return { status: 200, body: { ok: true, saved: saved.length } };
}
