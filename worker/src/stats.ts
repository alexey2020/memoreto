/** /stats — сколько людей пользуются ботом и веб-версией. Только общие числа и только для разработчика. */
import type { Env } from "./types";

export interface Counts { day: number; prevDay: number; week: number; prevWeek: number; month: number; prevMonth: number }

const DAY = 86_400_000;
/** Это делает сам бот, а не человек */
const BOT_EVENTS = `'sent', 'resent', 'nag', 'missed', 'praised'`;

async function botCounts(env: Env, now: number): Promise<Counts> {
  const d = new Date(now);
  const day = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const week = day - ((d.getUTCDay() + 6) % 7) * DAY;
  const month = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  const prevMonth = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1);
  const n = (from: number, to: number) => `COUNT(DISTINCT CASE WHEN at >= ${from} AND at < ${to} THEN user_id END)`;
  const end = now + 1;
  return (await env.DB.prepare(
    `SELECT ${n(day, end)} AS day, ${n(day - DAY, day)} AS prevDay, ${n(week, end)} AS week, ${n(week - 7 * DAY, week)} AS prevWeek,
       ${n(month, end)} AS month, ${n(prevMonth, month)} AS prevMonth
     FROM events WHERE at >= ${prevMonth} AND type NOT IN (${BOT_EVENTS})`,
  ).first<Counts>())!;
}

const lines = (c: Counts) => `Сегодня: <b>${c.day}</b> · вчера ${c.prevDay}
Эта неделя: <b>${c.week}</b> · прошлая ${c.prevWeek}
Этот месяц: <b>${c.month}</b> · прошлый ${c.prevMonth}`;

export async function statsText(env: Env, now: number): Promise<string> {
  const d = new Date(now);
  const all = (await env.DB.prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(created_at >= ?1), 0) AS fresh, COALESCE(SUM(blocked), 0) AS blocked FROM users`)
    .bind(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1))
    .first<{ total: number; fresh: number; blocked: number }>())!;
  let web: string;
  try {
    web = lines(await env.WEB!.counts());
  } catch (e) {
    console.error("web stats failed", e);
    web = "Сейчас не получилось узнать.";
  }
  return `📊 <b>Кто пользуется Memoreto</b>

<b>Бот, люди</b>
${lines(await botCounts(env, now))}
Всего: ${all.total} · новых в этом месяце ${all.fresh} · остановили бота ${all.blocked}

<b>Веб-версия, устройства</b>
${web}

<i>В боте считаются те, кто создал, изменил или отметил хотя бы одно дело, записал замер или чтение. В веб-версии — браузеры, где её открывали. Вы тоже в этих числах. Сутки — по UTC.</i>`;
}
