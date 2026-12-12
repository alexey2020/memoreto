/** Общий для сервера и приложения расчёт трендов по замерам */

export type Better = "less" | "more";

export interface Point {
  /** Местная дата YYYY-MM-DD */
  day: string;
  value: number;
}

export interface Trend {
  first: Point | null;
  last: Point | null;
  prev: Point | null;
  /** Точка, с которой сравниваем «за 30 дней»: последняя не позже чем за 30 дней до последней, иначе первая */
  ref: Point | null;
  /** Изменение от ref до last */
  delta: number | null;
  /** Сколько дней между ref и last */
  days: number | null;
  /** Изменение в день */
  rate: number | null;
  dir: "down" | "up" | "flat" | "none";
  /** Хорошее ли это направление с учётом better; null — мало данных или без изменений */
  good: boolean | null;
}

export const TREND_WINDOW_DAYS = 30;

export const dayIndex = (day: string) => Math.round(Date.parse(`${day}T00:00:00Z`) / 86_400_000);

export function trend(points: Point[], better: Better): Trend {
  const pts = [...points].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  if (!pts.length) return { first: null, last: null, prev: null, ref: null, delta: null, days: null, rate: null, dir: "none", good: null };
  const last = pts[pts.length - 1];
  const prev = pts.length > 1 ? pts[pts.length - 2] : null;
  let ref: Point | null = null;
  if (pts.length > 1) {
    const edge = dayIndex(last.day) - TREND_WINDOW_DAYS;
    ref = pts[0];
    for (const p of pts.slice(0, -1)) if (dayIndex(p.day) <= edge) ref = p;
  }
  const delta = ref ? last.value - ref.value : null;
  const days = ref ? Math.max(1, dayIndex(last.day) - dayIndex(ref.day)) : null;
  const rate = delta !== null && days ? delta / days : null;
  const dir = delta === null ? "none" : delta < 0 ? "down" : delta > 0 ? "up" : "flat";
  const good = dir === "down" ? better === "less" : dir === "up" ? better === "more" : null;
  return { first: pts[0], last, prev, ref, delta, days, rate, dir, good };
}

/** Число в замере: «19 416», «72,5», «-3» → number; иначе null */
export function parseValue(s: string): number | null {
  const t = s.trim().replace(/[\s  ]/g, "").replace(",", ".");
  if (!/^-?\d+(\.\d+)?$/.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) && Math.abs(n) < 1e12 ? n : null;
}

export const fmtValue = (n: number) => n.toLocaleString("ru-RU", { maximumFractionDigits: 2 });

export const fmtSigned = (n: number) => (n > 0 ? "+" : n < 0 ? "−" : "±") + fmtValue(Math.abs(n));

export const fmtPct = (n: number) => (n > 0 ? "+" : n < 0 ? "−" : "±") + Math.abs(n).toLocaleString("ru-RU", { maximumFractionDigits: 1 }) + "%";

/** Изменение в процентах от базы; null, если база 0 */
export const pctChange = (from: number, to: number) => (from ? ((to - from) / Math.abs(from)) * 100 : null);

/** Цель: достигнута ли и доля пройденного пути от первого замера */
export function goalProgress(t: Trend, goal: number | null, better: Better): { reached: boolean; progress: number; left: number } | null {
  if (goal === null || !t.last || !t.first) return null;
  const cur = t.last.value;
  const start = t.first.value;
  const reached = better === "less" ? cur <= goal : cur >= goal;
  const span = goal - start;
  const progress = reached ? 1 : span === 0 ? 0 : Math.max(0, Math.min(1, (cur - start) / span));
  return { reached, progress, left: Math.abs(goal - cur) };
}
