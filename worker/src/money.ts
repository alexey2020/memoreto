/**
 * Деньги в делах: сколько заплатить или получить и в какой валюте.
 *
 * У дела (reminders.money) — правило: сумма и валюта, а для перевода по курсу — в какую валюту
 * пересчитать и сколько минимум. У срабатывания (occurrences.money) — посчитанная в этот раз сумма
 * и сколько на самом деле заплатили. Оба поля шифруются, как названия: суммы — личное.
 */
import { UserError } from "./db";

export type MoneyDir = "pay" | "get";

/** Деньги в деле */
export interface Money {
  dir: MoneyDir;
  amount: number;
  /** Валюта суммы, ISO-код: EUR, RUB, USD… */
  cur: string;
  /** Перевести в эту валюту по курсу на момент напоминания */
  to?: string;
  /** Не меньше этой суммы — в валюте to */
  min?: number;
}

/** Деньги в одном срабатывании */
export interface OccMoney {
  /** К оплате в этот раз (после пересчёта по курсу) */
  amount: number;
  cur: string;
  /** Пересчёт: сколько единиц cur за одну единицу исходной валюты */
  rate?: number;
  /** Исходная сумма до пересчёта */
  base?: { amount: number; cur: string };
  /** Сработал минимум */
  min?: boolean;
  /** Сколько заплатили на самом деле, если отличается */
  paid?: number;
}

const SYMBOLS: Record<string, string> = { EUR: "€", RUB: "₽", USD: "$", GBP: "£", UAH: "₴", KZT: "₸", GEL: "₾", TRY: "₺", ILS: "₪", JPY: "¥", CNY: "¥", INR: "₹", PLN: "zł" };

export const curSign = (cur: string) => SYMBOLS[cur] ?? cur;

const round2 = (n: number) => Math.round(n * 100) / 100;

/** «1 150 €», «557,13 €», «50 000 ₽» */
export function fmtMoney(amount: number, cur: string): string {
  const whole = Number.isInteger(round2(amount));
  const s = amount.toLocaleString("ru-RU", { minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: 2 }).replace(/ /g, " ");
  return `${s} ${curSign(cur)}`;
}

/** Курс для людей: «1 € = 89,75 ₽» — крупная валюта слева */
export function fmtRate(rate: number, from: string, to: string): string {
  const [big, small, r] = rate >= 1 ? [from, to, rate] : [to, from, 1 / rate];
  return `1 ${curSign(big)} = ${r.toLocaleString("ru-RU", { maximumFractionDigits: 2 })} ${curSign(small)}`;
}

const dirIcon = (d: MoneyDir) => (d === "pay" ? "💸" : "💰");
const dirWord = (d: MoneyDir) => (d === "pay" ? "Заплатить" : "Получить");

/** Строка для напоминания и карточки: «💸 Заплатить 557,13 € — 50 000 ₽ по курсу 1 € = 89,75 ₽» */
export function moneyLine(m: Money, occ?: OccMoney | null): string {
  if (!m.to) return `${dirIcon(m.dir)} ${dirWord(m.dir)} ${fmtMoney(m.amount, m.cur)}`;
  const min = m.min ? `, не меньше ${fmtMoney(m.min, m.to)}` : "";
  if (!occ) return `${dirIcon(m.dir)} ${dirWord(m.dir)} ${fmtMoney(m.amount, m.cur)} в ${curSign(m.to)} по курсу${min}`;
  const how = occ.rate ? `${fmtMoney(m.amount, m.cur)} по курсу ${fmtRate(occ.rate, m.cur, m.to)}` : `${fmtMoney(m.amount, m.cur)}`;
  return `${dirIcon(m.dir)} ${dirWord(m.dir)} ${fmtMoney(occ.amount, occ.cur)} — ${how}${occ.min ? `; меньше ${fmtMoney(m.min!, m.to)} нельзя` : ""}`;
}

/** Коротко для списка дня: «💸 1 150 €», «💸 50 000 ₽ → €», «💸 557,13 €» */
export function moneyShort(m: Money, occ?: OccMoney | null): string {
  if (occ?.paid != null) return `${dirIcon(m.dir)} ${fmtMoney(occ.paid, occ.cur)}`;
  if (occ) return `${dirIcon(m.dir)} ${fmtMoney(occ.amount, occ.cur)}`;
  if (m.to) return `${dirIcon(m.dir)} ${fmtMoney(m.amount, m.cur)} → ${curSign(m.to)}`;
  return `${dirIcon(m.dir)} ${fmtMoney(m.amount, m.cur)}`;
}

/** Сумма к оплате, если её можно узнать без курса */
export const fixedAmount = (m: Money, occ?: OccMoney | null): OccMoney | null => occ ?? (m.to ? null : { amount: m.amount, cur: m.cur });

const CUR_RE = /^[A-Z]{3}$/;

/** Проверка денег из формы, API или от модели. null — денег в деле нет. */
export function normalizeMoney(raw: any): Money | null {
  if (raw == null) return null;
  const dir = raw.dir === "get" ? "get" : raw.dir === "pay" ? "pay" : null;
  const amount = Number(raw.amount);
  const cur = String(raw.cur ?? "").toUpperCase();
  if (!dir) throw new UserError("Укажите, платить или получать");
  if (!(amount > 0 && amount < 1e10)) throw new UserError("Сумма должна быть больше нуля");
  if (!CUR_RE.test(cur)) throw new UserError("Неизвестная валюта");
  const out: Money = { dir, amount: round2(amount), cur };
  if (raw.to) {
    const to = String(raw.to).toUpperCase();
    if (!CUR_RE.test(to)) throw new UserError("Неизвестная валюта для пересчёта");
    if (to !== cur) out.to = to;
  }
  if (out.to && raw.min != null && Number(raw.min) > 0) out.min = round2(Number(raw.min));
  return out;
}

export const parseMoney = (s: string | null | undefined): Money | null => {
  if (!s) return null;
  try {
    return JSON.parse(s) as Money;
  } catch {
    return null;
  }
};
export const parseOccMoney = (s: string | null | undefined): OccMoney | null => {
  if (!s) return null;
  try {
    return JSON.parse(s) as OccMoney;
  } catch {
    return null;
  }
};

// ---------- Курсы валют ----------

/**
 * Сколько единиц to за одну единицу from. Источник — бесплатный currency-api (по сравнению
 * с курсом Google расходится на доли процента), запасной — open.er-api. null — курс не получили.
 */
export async function fetchRate(from: string, to: string): Promise<number | null> {
  const f = from.toLowerCase();
  const t = to.toLowerCase();
  const sources: [string, (j: any) => unknown][] = [
    [`https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/${f}.json`, (j) => j?.[f]?.[t]],
    [`https://latest.currency-api.pages.dev/v1/currencies/${f}.json`, (j) => j?.[f]?.[t]],
    [`https://open.er-api.com/v6/latest/${from.toUpperCase()}`, (j) => j?.rates?.[to.toUpperCase()]],
  ];
  for (const [url, pick] of sources) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) continue;
      const rate = Number(pick(await res.json()));
      if (rate > 0 && Number.isFinite(rate)) return rate;
    } catch {
      // следующий источник
    }
  }
  console.error(`rate: не удалось получить курс ${from}→${to}`);
  return null;
}

/** Сумма в этот раз: пересчёт по текущему курсу с минимумом. null — пересчитать не удалось. */
export async function computeOccMoney(m: Money): Promise<OccMoney | null> {
  if (!m.to) return { amount: m.amount, cur: m.cur };
  const rate = await fetchRate(m.cur, m.to);
  if (rate === null) return null;
  const value = Math.ceil(m.amount * rate * 100) / 100;
  const min = m.min && value < m.min;
  return { amount: min ? m.min! : value, cur: m.to, rate, base: { amount: m.amount, cur: m.cur }, ...(min ? { min: true } : {}) };
}

/** Число из сообщения: «1150», «1 150,50», «1150 €» */
export function parseAmount(text: string): number | null {
  const m = /^\s*(\d[\d\s ]*(?:[.,]\d{1,2})?)\s*([€$₽£]|eur|rub|usd|евро|руб\.?|рублей|долл\.?)?\s*$/i.exec(text);
  if (!m) return null;
  const n = Number(m[1].replace(/[\s ]/g, "").replace(",", "."));
  return n > 0 && n < 1e10 ? round2(n) : null;
}
