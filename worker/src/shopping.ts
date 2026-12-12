/**
 * «🛒 Покупки» — список для похода в магазин, вкладка в том же экране, что список дня и бэклог.
 * Каждая покупка — кнопка: нажали — ✅, нажали ещё раз — снова ⬜. Порядок не меняется.
 * Пока вкладка открыта (users.shop_at), любой текст — это покупки. Режим кончается, когда экран
 * сменился (showScreen), пришла команда, начался ввод в другом месте или вкладку не трогали час.
 */
import { dec, enc } from "./crypto";
import { norm } from "./backlog";
import { screenId, showScreen, type View } from "./screen";
import { editMessage } from "./telegram";
import { LIMITS, type Env, type UserRow } from "./types";

/** Telegram разрешает до 100 кнопок под сообщением */
export const SHOP_MAX = 90;
const SHOP_MODE_MS = 3_600_000;

const PREFIX = /^\s*(?:(?:добавь(?:те)?|добавить|запиши(?:те)?|закинь)\s+)?в\s+(?:список\s+)?покуп(?:ки|ок)(?=[\s:.,\-—–]|$)[\s:.,\-—–]*/i;
const BULLET = /^\s*(?:[-–—•*·▪◦●☐☑✓✔⬜✅]\s*|\d{1,3}[.)]\s+|\[[ xXхХ]?\]\s*)/u;

export const hasShopPrefix = (text: string) => PREFIX.test(text);

/** Текст → покупки: с новой строки или через запятую. Запятая внутри числа («молоко 3,2%») не делит */
export const shopItems = (text: string): string[] =>
  text
    .replace(PREFIX, "")
    .split(/\n|(?<!\d)[,;]|[,;](?!\d)/)
    .map((l) => l.replace(BULLET, "").replace(/[.;,]+\s*$/, "").trim())
    .filter(Boolean)
    .map((l) => (l[0].toUpperCase() + l.slice(1)).slice(0, LIMITS.title));

type Item = { id: number; title: string; bought_at: number | null };

async function listItems(env: Env, userId: number): Promise<Item[]> {
  const { results } = await env.DB.prepare(`SELECT id, title, bought_at FROM shopping WHERE user_id = ?1 ORDER BY id`).bind(userId).all<Item>();
  return Promise.all(results.map(async (r) => ({ ...r, title: await dec(env, userId, r.title) })));
}

const HINT = "<i>Напишите, что купить, — через запятую или с новой строки.</i>";

async function shopView(env: Env, userId: number, note = ""): Promise<View> {
  const items = await listItems(env, userId);
  const tail = `${note ? `\n\n⚠️ ${note}` : ""}\n\n${HINT}`;
  if (!items.length) return { text: `<b>🛒 Покупки</b> · пока пусто${tail}`, keyboard: { inline_keyboard: [] } };
  const left = items.filter((i) => !i.bought_at).length;
  const rows: unknown[][] = items.map((i) => [{ text: `${i.bought_at ? "✅" : "⬜"} ${i.title}`.slice(0, 60), callback_data: `H:${i.id}` }]);
  if (left < items.length) rows.push([{ text: "🧹 Убрать купленное", callback_data: "H:x" }]);
  return { text: `<b>🛒 Покупки</b> · ${left ? `осталось ${left} из ${items.length}` : "всё куплено"}${tail}`, keyboard: { inline_keyboard: rows } };
}

const setMode = (env: Env, userId: number, at: number | null) => env.DB.prepare(`UPDATE users SET shop_at = ?1 WHERE id = ?2`).bind(at, userId).run();

export const shopOpen = (user: UserRow, now: number) => !!user.shop_at && now - user.shop_at < SHOP_MODE_MS;
export const leaveShop = async (env: Env, user: UserRow) => {
  if (user.shop_at) await setMode(env, user.id, null);
};

/** Показать вкладку «Покупки»; с этого момента текст — это покупки */
export async function openShop(env: Env, userId: number, now: number, note = "") {
  await showScreen(env, userId, await shopView(env, userId, note));
  await setMode(env, userId, now);
}

/** Добавить покупки из текста и показать список. Уже есть в списке — не дублируем, купленное снова становится нужным */
export async function addToShop(env: Env, userId: number, text: string, now: number) {
  const have = new Map((await listItems(env, userId)).map((i) => [norm(i.title), i]));
  let total = have.size;
  let skipped = 0;
  const stmts: D1PreparedStatement[] = [];
  const seen = new Set<string>();
  for (const title of shopItems(text)) {
    const key = norm(title);
    if (seen.has(key)) continue;
    seen.add(key);
    const old = have.get(key);
    if (old) {
      if (old.bought_at) stmts.push(env.DB.prepare(`UPDATE shopping SET bought_at = NULL WHERE id = ?1`).bind(old.id));
    } else if (total >= SHOP_MAX) skipped++;
    else {
      total++;
      stmts.push(env.DB.prepare(`INSERT INTO shopping (user_id, title, created_at) VALUES (?1, ?2, ?3)`).bind(userId, await enc(env, userId, title), now));
    }
  }
  if (stmts.length) await env.DB.batch(stmts);
  await openShop(env, userId, now, skipped ? `В списке помещается ${SHOP_MAX} покупок, не добавлено: ${skipped}.` : "");
}

/** Кнопки списка: H:<id> — отметить или снять отметку, H:x — убрать купленное */
export async function handleShopButton(env: Env, user: UserRow, data: string, messageId: number | undefined, now: number) {
  const arg = data.slice(2);
  if (arg === "x") await env.DB.prepare(`DELETE FROM shopping WHERE user_id = ?1 AND bought_at IS NOT NULL`).bind(user.id).run();
  else
    await env.DB.prepare(`UPDATE shopping SET bought_at = CASE WHEN bought_at IS NULL THEN ?1 END WHERE id = ?2 AND user_id = ?3`)
      .bind(now, Number(arg), user.id)
      .run();
  if (!messageId) return;
  const v = await shopView(env, user.id);
  await editMessage(env, user.id, messageId, v.text, v.keyboard);
  // Продлеваем режим, только если список и правда на экране
  if ((await screenId(env, user.id)) === messageId) await setMode(env, user.id, now);
}
