/**
 * Дела сразу в бэклог: сообщение начинается с «В бэклог», «Добавь в бэклог» или «Когда-нибудь».
 * Несколько строк — каждая строка дело (без Claude). Одна строка — Claude решает, одно это дело или несколько.
 * Категорию подбирает Claude из уже существующих; не уверен — без категории.
 */
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import type { Rule } from "../../shared/schedule";
import { enc } from "./crypto";
import { decReminders, listCategories } from "./db";
import { PARSE_MODEL, type ParsedItem } from "./parse";
import { LIMITS, type Env, type UserRow } from "./types";

/** Сколько дел можно добавить в бэклог одним сообщением */
export const BACKLOG_MAX = 100;
/** Особая категория для записей с кольца: её Claude не выбирает */
export const RING_CATEGORY = "С кольца";

const PREFIX = /^\s*(?:(?:добавь(?:те)?|добавить|запиши(?:те)?|закинь)\s+)?(?:в\s+(?:бэклог|беклог|backlog)|когда[-\s]?нибудь)(?=[\s:.,\-—–]|$)[\s:.,\-—–]*/i;
const BULLET = /^\s*(?:[-–—•*·▪◦●☐☑✓✔]|\d{1,3}[.)]|\[[ xXхХ]?\])\s*/;

export const norm = (s: string) => s.trim().toLowerCase().replace(/ё/g, "е");
const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);

/** Сообщение для бэклога → строки-дела; null — это не про бэклог */
export function backlogLines(text: string): string[] | null {
  const m = PREFIX.exec(text);
  if (!m) return null;
  return text
    .slice(m[0].length)
    .split("\n")
    .map((l) => cap(l.replace(BULLET, "").replace(/[.;,]+\s*$/, "").trim()).slice(0, LIMITS.title))
    .filter(Boolean);
}

/** Одну строку стоит отдать Claude на разбивку, только если в ней похоже на перечисление */
export const looksLikeList = (line: string) => /[,;]|\s(и|а также)\s/i.test(line);

const Out = z.object({
  items: z.array(
    z.object({
      title: z.string().describe("Дело: коротко, с большой буквы, в исходной формулировке"),
      category: z.string().nullable().describe("Точное название одной из категорий пользователя или null"),
    }),
  ),
});

const SYSTEM = `You sort tasks for a Russian-language personal backlog.
Return the tasks as items, each with a category.
- category: exactly one of the user's category names, copied verbatim, only when the task clearly belongs there. When unsure, or when no category fits, use null. Never invent categories.
- When asked to keep lines: return exactly one item per input line, in the same order, with the title unchanged.
- When asked to split: the message is one line that may list several separate tasks («пригласить сестру, посмотреть билеты, сделать псевдоскоп» → three tasks). Do not split one task with several objects («купить хлеб, молоко и сыр» stays one task). Keep the user's wording; capitalize the first letter; drop a trailing period.`;

/** Категории (и разбивка одной строки) через Claude. null — Claude недоступен, тогда сохраняем как есть. */
export async function sortBacklog(env: Env, lines: string[], split: boolean, categories: string[]): Promise<{ title: string; category: string | null }[] | null> {
  if (!env.ANTHROPIC_API_KEY) return null;
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 1, timeout: 25_000 });
  const cats = categories.length ? categories.map((c) => `- ${c}`).join("\n") : "(none — always null)";
  const task = split ? `Split this message into tasks:\n${lines[0]}` : `Keep these lines, one item per line:\n${lines.map((l, i) => `${i + 1}. ${l}`).join("\n")}`;
  try {
    const r = await client.messages.parse({
      model: PARSE_MODEL,
      max_tokens: 8000,
      system: SYSTEM,
      messages: [{ role: "user", content: `User's categories:\n${cats}\n\n${task}` }],
      output_config: { effort: "low", format: zodOutputFormat(Out) },
    });
    const items = r.parsed_output?.items;
    if (!items?.length) return null;
    if (!split && items.length !== lines.length) return null;
    return items.map((it, i) => ({ title: (split ? cap(it.title.trim()) : lines[i]).slice(0, LIMITS.title), category: it.category }));
  } catch (e) {
    console.error("backlog sort failed", e);
    return null;
  }
}

type Cat = { id: number; name: string };

/** Категории, из которых выбирает Claude: все, кроме особой «С кольца» */
export async function sortableCategories(env: Env, userId: number): Promise<Cat[]> {
  const cats = (await listCategories(env, userId)) as Cat[];
  return cats.filter((c) => !isRingCategory(c.name));
}

/** «С кольца» и «💍 С кольца» — одна и та же особая категория */
export const isRingCategory = (name: string) => norm(name).replace(/^[^\p{L}]+/u, "") === norm(RING_CATEGORY);

/** Название категории от Claude → категория пользователя (только существующая) */
export function pickCategory(cats: Cat[], name: string | null): Cat | null {
  if (!name) return null;
  return cats.find((c) => norm(c.name) === norm(name)) ?? null;
}

const BACKLOG_RULE: Rule = { type: "once", backlog: true };
export const backlogItem = (title: string, cat: Cat | null): ParsedItem => ({ title, rule: BACKLOG_RULE, persistent: false, categoryId: cat?.id ?? null, categoryName: cat?.name });
export const isBacklogItem = (d: ParsedItem) => !!d.rule.backlog;

/** Подбирает категории делам бэклога из разбора фразы; остальные дела не трогает */
export async function categorize(env: Env, user: UserRow, items: ParsedItem[]): Promise<ParsedItem[]> {
  const idx = items.map((d, i) => (isBacklogItem(d) && d.categoryId == null ? i : -1)).filter((i) => i >= 0);
  if (!idx.length) return items;
  const cats = await sortableCategories(env, user.id);
  if (!cats.length) return items;
  const sorted = await sortBacklog(env, idx.map((i) => items[i].title), false, cats.map((c) => c.name));
  if (!sorted) return items;
  const out = [...items];
  idx.forEach((i, k) => {
    const cat = pickCategory(cats, sorted[k].category);
    out[i] = { ...out[i], categoryId: cat?.id ?? null, categoryName: cat?.name };
  });
  return out;
}

/** Названия всех дел человека — чтобы не заводить повторы */
export async function existingTitles(env: Env, userId: number): Promise<{ titles: Set<string>; count: number }> {
  const { results } = await env.DB.prepare(`SELECT id, title FROM reminders WHERE user_id = ?1 AND deleted_at IS NULL`).bind(userId).all<{ id: number; title: string }>();
  await decReminders(env, results, userId);
  return { titles: new Set(results.map((r) => norm(r.title))), count: results.length };
}

/** Сохраняет дела бэклога пачками; повторы и то, что не влезло в лимит, пропускает */
export async function insertBacklog(env: Env, user: UserRow, items: ParsedItem[], now: number) {
  const { titles, count } = await existingTitles(env, user.id);
  const room = LIMITS.reminders - count;
  const saved: ParsedItem[] = [];
  const skipped: ParsedItem[] = [];
  const stmts: D1PreparedStatement[] = [];
  for (const d of items) {
    if (titles.has(norm(d.title))) {
      skipped.push(d);
      continue;
    }
    if (stmts.length >= room) break;
    titles.add(norm(d.title));
    stmts.push(
      env.DB.prepare(
        `INSERT INTO reminders (title, note, category_id, rule, enabled, next_at, updated_at, user_id, created_at, share_hide)
         VALUES (?1, ?2, ?3, ?4, 1, NULL, ?5, ?6, ?5, 1)`,
      ).bind(await enc(env, user.id, d.title), await enc(env, user.id, ""), d.categoryId ?? null, JSON.stringify(BACKLOG_RULE), now, user.id),
    );
    saved.push(d);
  }
  for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
  const left = items.length - saved.length - skipped.length;
  return { saved, skipped, left };
}
