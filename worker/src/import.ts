/**
 * Перенос дел из файла: человек присылает боту JSON-файл memoreto-import*.json, бот заводит дела.
 * Файл готовят вне бота (например, из старого списка дел). Названия шифруются здесь же, как и при обычном сохранении.
 *
 * Формат: { "tasks": [{ "title", "note"?, "category"?, "status": "backlog" | "week", "created"? }],
 *           "categories"?: [{ "name", "color" }] }
 * Повторная загрузка того же файла безопасна: дела, название которых уже есть, пропускаются.
 */
import { COLORS } from "../../shared/colors";
import { fmtDay, localDay, weekStart, type Rule } from "../../shared/schedule";
import { enc } from "./crypto";
import { decReminders, listCategories } from "./db";
import { sendMessage, tg } from "./telegram";
import { LIMITS, type Env, type UserRow } from "./types";

export const isImportFile = (name: string | undefined) => !!name && /^memoreto-import.*\.json$/i.test(name);

interface ImportTask {
  title: string;
  note?: string;
  category?: string;
  status?: "backlog" | "week";
  created?: string;
}

const MAX_FILE = 1_000_000;
const norm = (s: string) => s.trim().toLowerCase().replace(/ё/g, "е");

async function download(env: Env, fileId: string): Promise<string | null> {
  const f = await tg<{ file_path?: string; file_size?: number }>(env, "getFile", { file_id: fileId });
  if (!f.ok || !f.result?.file_path || (f.result.file_size ?? 0) > MAX_FILE) return null;
  const res = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${f.result.file_path}`);
  return res.ok ? res.text() : null;
}

export async function importFile(env: Env, user: UserRow, fileId: string, now: number): Promise<void> {
  const raw = await download(env, fileId);
  let data: { tasks?: unknown; categories?: unknown } | null = null;
  try {
    data = raw ? JSON.parse(raw) : null;
  } catch {
    data = null;
  }
  if (!data || !Array.isArray(data.tasks)) {
    await sendMessage(env, user.id, "Не получилось прочитать файл. Нужен JSON со списком дел — такой, какой готовит разработчик для переноса.");
    return;
  }
  const tasks = (data.tasks as ImportTask[])
    .filter((t) => t && typeof t.title === "string" && t.title.trim())
    .map((t) => ({ ...t, title: t.title.trim().slice(0, LIMITS.title), note: typeof t.note === "string" ? t.note.slice(0, LIMITS.note) : "" }));

  // Категории: по имени — существующая или новая
  const cats = (await listCategories(env, user.id)) as { id: number; name: string; color: string }[];
  const catId = new Map(cats.map((c) => [norm(c.name), c.id]));
  const colors = new Map(((Array.isArray(data.categories) ? data.categories : []) as { name?: string; color?: string }[]).map((c) => [norm(c.name ?? ""), c.color]));
  let created = 0;
  let position = cats.length;
  for (const name of [...new Set(tasks.map((t) => t.category?.trim()).filter((x): x is string => !!x))]) {
    if (catId.has(norm(name)) || catId.size >= LIMITS.categories) continue;
    const color = colors.get(norm(name)) ?? COLORS[(cats.length + created) % COLORS.length];
    const row = await env.DB.prepare(`INSERT INTO categories (user_id, name, color, position, created_at) VALUES (?1, ?2, ?3, ?4, ?5) RETURNING id`)
      .bind(user.id, await enc(env, user.id, name.slice(0, LIMITS.categoryName)), COLORS.includes(color as never) ? color : COLORS[0], ++position, now)
      .first<{ id: number }>();
    catId.set(norm(name), row!.id);
    created++;
  }

  // Уже существующие дела не дублируем
  const { results: existing } = await env.DB.prepare(`SELECT id, title FROM reminders WHERE user_id = ?1 AND deleted_at IS NULL`).bind(user.id).all<{ id: number; title: string }>();
  await decReminders(env, existing, user.id);
  const have = new Set(existing.map((r) => norm(r.title)));
  const room = LIMITS.reminders - existing.length;

  const monday = fmtDay(weekStart(localDay(now, user.tz)));
  const stmts: D1PreparedStatement[] = [];
  let skipped = 0;
  const counts = { backlog: 0, week: 0 };
  for (const t of tasks) {
    if (have.has(norm(t.title))) {
      skipped++;
      continue;
    }
    if (stmts.length >= room) break;
    have.add(norm(t.title));
    const week = t.status === "week";
    const rule: Rule = week ? { type: "once", date: monday, week: true } : { type: "once", backlog: true };
    const at = t.created ? Date.parse(t.created) : NaN;
    const createdAt = Number.isFinite(at) && at < now ? at : now;
    stmts.push(
      env.DB.prepare(
        `INSERT INTO reminders (title, note, category_id, rule, enabled, next_at, updated_at, user_id, created_at, share_hide)
         VALUES (?1, ?2, ?3, ?4, 1, NULL, ?5, ?6, ?7, 1)`,
      ).bind(await enc(env, user.id, t.title), await enc(env, user.id, t.note), (t.category && catId.get(norm(t.category))) || null, JSON.stringify(rule), now, user.id, createdAt),
    );
    counts[week ? "week" : "backlog"]++;
  }
  // Пачками: одна пачка — один запрос к базе
  for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));

  const left = tasks.length - skipped - stmts.length;
  const lines = [`✅ <b>Перенос готов</b>`, ""];
  lines.push(`🗂 В бэклог: ${counts.backlog}`);
  if (counts.week) lines.push(`🗓 На эту неделю: ${counts.week}`);
  if (created) lines.push(`🏷 Новых категорий: ${created}`);
  if (skipped) lines.push(`Уже были, пропустил: ${skipped}`);
  if (left > 0) lines.push(`⚠️ Не поместились — лимит ${LIMITS.reminders} дел: ${left}`);
  await sendMessage(env, user.id, lines.join("\n"), { inline_keyboard: [[{ text: "🗂 Открыть бэклог", callback_data: "bl" }]] });
}
