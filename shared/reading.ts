/** Общий для сервера и приложения расчёт по чтению: серия, темп, прогноз, страницы за неделю */
import { fmtDay, parseDate } from "./schedule";

export type BookStatus = "reading" | "queue" | "done";

export interface BookBase {
  firstPage: number;
  lastPage: number;
  /** Страница, на которой остановились; firstPage − 1 — книга не начата */
  pos: number;
}

/** Сколько страниц прочитано за день: день YYYY-MM-DD → страницы */
export type DayLog = Record<string, number>;

export const PACE_DAYS = 14;

export const totalPages = (b: BookBase) => b.lastPage - b.firstPage + 1;
export const readPages = (b: BookBase) => Math.max(0, b.pos - (b.firstPage - 1));
export const leftPages = (b: BookBase) => totalPages(b) - readPages(b);
export const percent = (b: BookBase) => Math.min(100, Math.round((readPages(b) / totalPages(b)) * 100));

const addDays = (day: string, n: number) => fmtDay(parseDate(day)! + n);
export const daysBetween = (a: string, b: string) => parseDate(b)! - parseDate(a)!;

/** Сумма страниц по дням из нескольких журналов */
export function sumLogs(logs: DayLog[]): DayLog {
  const out: DayLog = {};
  for (const log of logs) for (const [d, n] of Object.entries(log)) out[d] = (out[d] ?? 0) + n;
  return out;
}

/** Сколько дней подряд есть чтение, считая сегодня (если сегодня ещё не читали — до вчера) */
export function streak(log: DayLog, today: string): number {
  let d = (log[today] ?? 0) > 0 ? today : addDays(today, -1);
  let n = 0;
  while ((log[d] ?? 0) > 0) {
    n++;
    d = addDays(d, -1);
  }
  return n;
}

/** Страниц в день в среднем за последние 14 дней (или с первого дня чтения, если он ближе) */
export function pace(log: DayLog, today: string): number {
  const days = Object.keys(log).filter((d) => log[d] > 0 && d <= today).sort();
  if (!days.length) return 0;
  const span = Math.max(1, Math.min(PACE_DAYS, daysBetween(days[0], today) + 1));
  let sum = 0;
  for (let i = 0; i < span; i++) sum += log[addDays(today, -i)] ?? 0;
  return sum / span;
}

/** Когда дочитаете при текущем темпе: дата YYYY-MM-DD или null, если темпа нет или дольше года */
export function forecastDay(b: BookBase, log: DayLog, today: string): string | null {
  const p = pace(log, today);
  const left = leftPages(b);
  if (left <= 0) return today;
  if (p <= 0) return null;
  const days = Math.ceil(left / p);
  return days > 365 ? null : addDays(today, days);
}

/**
 * Журнал после перехода на новую страницу: прибавка записывается на сегодня,
 * а если страницу исправили назад — лишнее снимается с последних дней.
 */
export function adjustLog(log: DayLog, delta: number, today: string): DayLog {
  const out: DayLog = { ...log };
  if (delta > 0) {
    out[today] = (out[today] ?? 0) + delta;
    return out;
  }
  let left = -delta;
  for (const d of Object.keys(out).sort().reverse()) {
    if (left <= 0) break;
    const take = Math.min(out[d], left);
    out[d] -= take;
    left -= take;
    if (out[d] <= 0) delete out[d];
  }
  return out;
}

/** Страницы за скользящие 7 дней, точками раз в неделю, считая назад от сегодня — для графика в Замерах */
export function weeklyPoints(log: DayLog, today: string, maxWeeks = 26): { day: string; value: number }[] {
  const first = Object.keys(log).filter((d) => log[d] > 0).sort()[0];
  if (!first) return [];
  const points: { day: string; value: number }[] = [];
  for (let k = 0; k < maxWeeks; k++) {
    const end = addDays(today, -7 * k);
    if (daysBetween(first, end) < 0) break;
    let sum = 0;
    for (let i = 0; i < 7; i++) sum += log[addDays(end, -i)] ?? 0;
    points.push({ day: end, value: sum });
  }
  return points.reverse();
}

export function pluralRu(n: number, forms: [string, string, string]) {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return forms[2];
  if (b === 1) return forms[0];
  if (b >= 2 && b <= 4) return forms[1];
  return forms[2];
}

export const fmtPace = (p: number) => (Math.round(p * 10) / 10).toLocaleString("ru-RU");
