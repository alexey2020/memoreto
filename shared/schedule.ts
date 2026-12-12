/**
 * Правила повторов и расчёт срабатываний. Общий код для сервера и Mini App:
 * календарь и предпросмотр в приложении считают время так же, как планировщик.
 *
 * Все моменты — миллисекунды UTC. Даты и время в правилах — местные, в часовом поясе пользователя.
 */

export type RuleType = "once" | "daily" | "weekly" | "monthly";

export interface Interval {
  /** "HH:MM" — первое срабатывание дня */
  from: string;
  /** "HH:MM" — не позже этого времени */
  to: string;
  /** Шаг в минутах */
  every: number;
}

export interface Rule {
  type: RuleType;
  /** once: дата "YYYY-MM-DD" */
  date?: string;
  /** daily: раз в сколько дней (1 — каждый день) */
  every?: number;
  /** weekly: 1–7 (пн–вс); monthly: 1–31, -1 — последний день месяца */
  days?: number[];
  /** Время срабатываний "HH:MM". Либо times, либо interval. */
  times?: string[];
  interval?: Interval;
  /** Не раньше этой даты; для daily с every > 1 — от неё отсчитываются дни */
  start?: string;
  /** Не позже этой даты (включительно) */
  end?: string;
  /** Дело на весь день, без времени. Утром (ALL_DAY_TIME) приходит одно сообщение. Бывает и с повтором. */
  allDay?: boolean;
  /**
   * «До отметки»: неотмеченное срабатывание не сгорает в полночь, а остаётся в списке дня,
   * и каждое утро бот напоминает снова — например, «начиная с 25-го оплатить аренду».
   */
  carry?: boolean;
  /**
   * Дело на неделю («спринт»): once, date — понедельник недели. Не напоминает,
   * а висит в разделе «На неделе» списка дня, пока его не отметят или не возьмут на конкретный день.
   * Неотмеченное к воскресенью переезжает на следующую неделю.
   */
  week?: boolean;
  /** Бэклог, «когда-нибудь»: once без даты. Не напоминает и не показывается в списке дня — только на экране «Бэклог». */
  backlog?: boolean;
}

/** Когда приходит утреннее сообщение о деле «в течение дня» */
export const ALL_DAY_TIME = "09:00";
const ALL_DAY_MIN = 9 * 60;

export const MAX_TIMES = 24;
export const MIN_INTERVAL = 5;
const DAY_MS = 86_400_000;

// ---------- Даты как номера дней ----------

/** Номер дня от 1970-01-01 для местной даты */
export const dayNum = (y: number, m: number, d: number) => Date.UTC(y, m - 1, d) / DAY_MS;

export function dayParts(n: number): { y: number; m: number; d: number; wd: number } {
  const dt = new Date(n * DAY_MS);
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate(), wd: ((dt.getUTCDay() + 6) % 7) + 1 };
}

export function parseDate(s: string | undefined): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s ?? "");
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const n = dayNum(y, mo, d);
  const p = dayParts(n);
  return p.y === y && p.m === mo && p.d === d ? n : null;
}

/** Понедельник недели, в которую попадает день */
export const weekStart = (n: number) => n - (dayParts(n).wd - 1);

export const fmtDay = (n: number) => {
  const p = dayParts(n);
  return `${p.y}-${String(p.m).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
};

export function parseTime(s: string | undefined): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec((s ?? "").trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  return h < 24 && mi < 60 ? h * 60 + mi : null;
}

export const fmtMinutes = (min: number) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;

const daysInMonth = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();

// ---------- Часовые пояса ----------

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formatters.set(tz, f);
  }
  return f;
}

export function isValidTz(tz: string): boolean {
  try {
    formatter(tz);
    return true;
  } catch {
    return false;
  }
}

/** Местные дата и время момента ms в поясе tz */
export function localParts(ms: number, tz: string) {
  const parts: Record<string, number> = {};
  for (const p of formatter(tz).formatToParts(new Date(ms))) if (p.type !== "literal") parts[p.type] = Number(p.value);
  return { y: parts.year, m: parts.month, d: parts.day, h: parts.hour % 24, mi: parts.minute, s: parts.second };
}

/** Номер местного дня, в который попадает момент ms */
export function localDay(ms: number, tz: string): number {
  const p = localParts(ms, tz);
  return dayNum(p.y, p.m, p.d);
}

/** Минуты от начала местного дня */
export function localMinutes(ms: number, tz: string): number {
  const p = localParts(ms, tz);
  return p.h * 60 + p.mi;
}

function offset(ms: number, tz: string): number {
  const p = localParts(ms, tz);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000;
}

/**
 * Момент UTC для местного дня и минут. Если время попадает в «пропавший» час
 * при переходе на летнее время, срабатывание сдвигается на час позже.
 */
export function localToUtc(day: number, minutes: number, tz: string): number {
  const guess = day * DAY_MS + minutes * 60_000;
  // Смещения пояса за сутки до и после: при переходе времени они различаются.
  const offs = [...new Set([offset(guess - DAY_MS, tz), offset(guess + DAY_MS, tz)])];
  const valid = offs.filter((o) => offset(guess - o, tz) === o).map((o) => guess - o);
  // Час повторяется (переход на зимнее) — берём первое из двух; час пропал — сдвигаем позже.
  return valid.length ? Math.min(...valid) : guess - Math.min(...offs);
}

// ---------- Проверка правила ----------

export class RuleError extends Error {}

/** Проверяет и приводит к стандартному виду правило, пришедшее из формы, API или от модели. */
export function normalizeRule(input: unknown): Rule {
  const r = (input ?? {}) as Partial<Rule>;
  const types: RuleType[] = ["once", "daily", "weekly", "monthly"];
  if (!types.includes(r.type as RuleType)) throw new RuleError("Неизвестный тип повтора");
  const out: Rule = { type: r.type as RuleType };

  if (r.backlog) {
    if (out.type !== "once") throw new RuleError("Бэклог — только для разовых дел");
    return { type: "once", backlog: true };
  }
  if (r.week) {
    const d = parseDate(r.date);
    if (out.type !== "once" || d === null) throw new RuleError("Укажите неделю");
    return { type: "once", date: fmtDay(weekStart(d)), week: true };
  }
  if (r.allDay) {
    out.allDay = true;
  } else if (r.interval && (!r.times || r.times.length === 0)) {
    const from = parseTime(r.interval.from);
    const to = parseTime(r.interval.to);
    const every = Math.round(Number(r.interval.every));
    if (from === null || to === null) throw new RuleError("Укажите время начала и конца интервала");
    if (to < from) throw new RuleError("Конец интервала раньше начала");
    if (!Number.isFinite(every) || every < MIN_INTERVAL) throw new RuleError(`Интервал — не меньше ${MIN_INTERVAL} минут`);
    out.interval = { from: fmtMinutes(from), to: fmtMinutes(to), every };
  } else {
    const times = [...new Set((r.times ?? []).map(parseTime))];
    if (times.length === 0) throw new RuleError("Укажите хотя бы одно время");
    if (times.some((t) => t === null)) throw new RuleError("Время нужно в формате ЧЧ:ММ");
    if (times.length > MAX_TIMES) throw new RuleError(`Не больше ${MAX_TIMES} времён в день`);
    out.times = (times as number[]).sort((a, b) => a - b).map(fmtMinutes);
  }

  if (r.carry) out.carry = true;
  if (out.type === "once") {
    if (parseDate(r.date) === null) throw new RuleError("Укажите дату");
    out.date = r.date;
    return out;
  }
  if (out.type === "daily") {
    const every = Math.round(Number(r.every ?? 1));
    if (!Number.isFinite(every) || every < 1 || every > 365) throw new RuleError("Повтор — от 1 до 365 дней");
    out.every = every;
  }
  if (out.type === "weekly" || out.type === "monthly") {
    const ok = (d: number) => Number.isInteger(d) && (out.type === "weekly" ? d >= 1 && d <= 7 : d === -1 || (d >= 1 && d <= 31));
    const days = [...new Set((r.days ?? []).map(Number))];
    if (days.length === 0) throw new RuleError(out.type === "weekly" ? "Выберите дни недели" : "Выберите числа месяца");
    if (!days.every(ok)) throw new RuleError("Неверный день");
    out.days = days.sort((a, b) => (a === -1 ? 99 : a) - (b === -1 ? 99 : b));
  }
  if (r.start) {
    if (parseDate(r.start) === null) throw new RuleError("Неверная дата начала");
    out.start = r.start;
  }
  if (r.end) {
    if (parseDate(r.end) === null) throw new RuleError("Неверная дата окончания");
    if (out.start && r.end < out.start) throw new RuleError("Дата окончания раньше начала");
    out.end = r.end;
  }
  if (out.type === "daily" && (out.every ?? 1) > 1 && !out.start) throw new RuleError("Для повтора раз в несколько дней нужна дата начала");
  return out;
}

// ---------- Расчёт срабатываний ----------

/** Минуты дня, в которые срабатывает правило, по возрастанию */
export function slotMinutes(rule: Rule): number[] {
  // Дела на неделю и в бэклоге не напоминают сами
  if (rule.week || rule.backlog) return [];
  if (rule.allDay) return [ALL_DAY_MIN];
  if (rule.interval) {
    const from = parseTime(rule.interval.from)!;
    const to = parseTime(rule.interval.to)!;
    const out: number[] = [];
    for (let t = from; t <= to; t += Math.max(MIN_INTERVAL, rule.interval.every)) out.push(t);
    return out;
  }
  return (rule.times ?? []).map((t) => parseTime(t)!).sort((a, b) => a - b);
}

/** Срабатывает ли правило в этот местный день */
export function matchesDay(rule: Rule, day: number): boolean {
  const start = parseDate(rule.start);
  const end = parseDate(rule.end);
  if (start !== null && day < start) return false;
  if (end !== null && day > end) return false;
  const p = dayParts(day);
  switch (rule.type) {
    case "once":
      return day === parseDate(rule.date);
    case "daily": {
      const every = rule.every ?? 1;
      return every <= 1 || (day - (start ?? day)) % every === 0;
    }
    case "weekly":
      return (rule.days ?? []).includes(p.wd);
    case "monthly": {
      const last = daysInMonth(p.y, p.m);
      return (rule.days ?? []).some((d) => d === p.d || (d === -1 && p.d === last));
    }
  }
}

/** Последний день, в который правило ещё может сработать, или null, если без конца */
function lastDay(rule: Rule): number | null {
  if (rule.type === "once") return parseDate(rule.date);
  return parseDate(rule.end);
}

/** Ближайшее срабатывание строго после afterMs, или null, если больше не будет */
export function nextFire(rule: Rule, tz: string, afterMs: number): number | null {
  const slots = slotMinutes(rule);
  if (slots.length === 0) return null;
  const first = Math.max(localDay(afterMs, tz) - 1, parseDate(rule.start) ?? -Infinity);
  const last = lastDay(rule);
  // Самый редкий повтор — раз в 365 дней или 29 февраля в monthly-правиле не бывает; 800 дней хватает с запасом.
  const limit = Math.min(first + 800, last ?? Infinity);
  for (let day = first; day <= limit; day++) {
    if (!matchesDay(rule, day)) continue;
    for (const min of slots) {
      const ms = localToUtc(day, min, tz);
      if (ms > afterMs) return ms;
    }
  }
  return null;
}

/** Все срабатывания в промежутке [fromMs, toMs), не больше limit штук */
export function expand(rule: Rule, tz: string, fromMs: number, toMs: number, limit = 500): number[] {
  const out: number[] = [];
  let t = nextFire(rule, tz, fromMs - 1);
  while (t !== null && t < toMs && out.length < limit) {
    out.push(t);
    t = nextFire(rule, tz, t);
  }
  return out;
}

// ---------- Человеческое описание ----------

const WD_SHORT = ["пн", "вт", "ср", "чт", "пт", "сб", "вс"];
const MONTHS_GEN = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];

const joinRu = (items: string[]) => (items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} и ${items[items.length - 1]}`);

function plural(n: number, one: string, few: string, many: string): string {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

export const fmtDateRu = (n: number, withYear = false) => {
  const p = dayParts(n);
  return `${p.d} ${MONTHS_GEN[p.m - 1]}${withYear ? ` ${p.y}` : ""}`;
};

function everyText(min: number): string {
  if (min % 60 === 0) {
    const h = min / 60;
    return h === 1 ? "каждый час" : `каждые ${h} ${plural(h, "час", "часа", "часов")}`;
  }
  return `каждые ${min} ${plural(min, "минуту", "минуты", "минут")}`;
}

function timesText(rule: Rule): string {
  if (rule.interval) return `${everyText(rule.interval.every)} с ${rule.interval.from} до ${rule.interval.to}`;
  return `в ${joinRu(rule.times ?? [])}`;
}

/** «Ежедневно в 09:00 и 21:00», «По пн, ср и пт в 10:00» и т. п. */
/** «7–13 декабря», «28 декабря – 3 января» */
export function weekRange(monday: number): string {
  const a = dayParts(monday);
  const b = dayParts(monday + 6);
  if (a.m === b.m) return `${a.d}–${b.d} ${MONTHS_GEN[b.m - 1]}`;
  return `${fmtDateRu(monday)} – ${fmtDateRu(monday + 6)}`;
}

export function describeRule(rule: Rule): string {
  if (rule.backlog) return "Когда-нибудь, в бэклоге";
  if (rule.week) return `На неделе ${weekRange(parseDate(rule.date)!)}`;
  const until = rule.carry ? ", до отметки" : "";
  if (rule.allDay && rule.type === "once") return `${fmtDateRu(parseDate(rule.date)!, true)}, в течение дня${until}`;
  const when = rule.allDay ? "" : timesText(rule);
  let what: string;
  switch (rule.type) {
    case "once":
      what = fmtDateRu(parseDate(rule.date)!, true);
      break;
    case "daily": {
      const e = rule.every ?? 1;
      what = e === 1 ? "Ежедневно" : e === 2 ? "Через день" : `Каждые ${e} ${plural(e, "день", "дня", "дней")}`;
      break;
    }
    case "weekly": {
      const d = rule.days ?? [];
      if (d.length === 7) what = "Ежедневно";
      else if (d.join() === "1,2,3,4,5") what = "По будням";
      else if (d.join() === "6,7") what = "По выходным";
      else what = `По ${joinRu(d.map((x) => WD_SHORT[x - 1]))}`;
      break;
    }
    case "monthly": {
      const d = (rule.days ?? []).map((x) => (x === -1 ? "в последний день" : String(x)));
      what = `Каждый месяц: ${joinRu(d)}${d.length === 1 && d[0] !== "в последний день" ? "-го" : ""}`;
      break;
    }
  }
  let text = rule.allDay ? `${what}, в течение дня` : `${what} ${when}`;
  if (rule.type !== "once" && rule.end) text += `, до ${fmtDateRu(parseDate(rule.end)!, true)}`;
  return text + until;
}

/** «сегодня в 09:00», «завтра в 21:00», «7 декабря в 10:00» — для сообщений бота */
export function fmtWhen(ms: number, tz: string, nowMs = Date.now()): string {
  const day = localDay(ms, tz);
  const today = localDay(nowMs, tz);
  const time = fmtMinutes(localMinutes(ms, tz));
  if (day === today) return `сегодня в ${time}`;
  if (day === today + 1) return `завтра в ${time}`;
  return `${fmtDateRu(day, dayParts(day).y !== dayParts(today).y)} в ${time}`;
}

/** Как fmtWhen, но для дела «в течение дня» — без времени: «сегодня, в течение дня» */
export function fmtNext(rule: Rule, ms: number, tz: string, nowMs = Date.now()): string {
  if (!rule.allDay) return fmtWhen(ms, tz, nowMs);
  const day = localDay(ms, tz);
  const today = localDay(nowMs, tz);
  const d = day === today ? "сегодня" : day === today + 1 ? "завтра" : fmtDateRu(day, dayParts(day).y !== dayParts(today).y);
  return `${d}, в течение дня`;
}

/** Дело «в течение дня» на сегодня, а утреннее время уже прошло: срабатывание создаётся сразу, без сообщения */
export function allDayLate(rule: Rule, tz: string, nowMs: number): number | null {
  if (!rule.allDay) return null;
  const day = localDay(nowMs, tz);
  if (!matchesDay(rule, day)) return null;
  const due = localToUtc(day, ALL_DAY_MIN, tz);
  return due <= nowMs ? due : null;
}
