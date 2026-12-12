/**
 * Разбор фразы без ИИ (общий с веб-версией): «каждый понедельник в 9 вынести мусор» → дело и расписание.
 * Находим в тексте куски про время, вырезаем их, остаток — название. Не нашли ничего — rule: null,
 * и страница сама спрашивает «когда?».
 */
import { dayNum, dayParts, fmtDay, fmtMinutes, matchesDay, normalizeRule, parseDate, slotMinutes, weekStart, type Rule } from "./schedule";

export interface Now { day: number; min: number }
export interface Parsed { title: string; rule: Rule | null }

const B = "(?<![\\p{L}\\d])";
const E = "(?![\\p{L}\\d])";
const re = (src: string) => new RegExp(`${B}(?:${src})${E}`, "iu");

const WD = ["понедельник(?:ам?|у)?|пн", "вторник(?:ам?|у)?|вт", "сред(?:а|у|ам|ы|е)|ср", "четверг(?:ам?|у)?|чт", "пятниц(?:а|у|ам|ы|е)|пт", "суббот(?:а|у|ам|ы|е)|сб", "воскресень(?:е|я|ям|ю)|вс"];
const ANY_WD = WD.join("|");
const wdOf = (s: string) => WD.findIndex((w) => new RegExp(`^(?:${w})$`, "iu").test(s)) + 1;
const MONTHS = ["янв(?:аря|арь)?", "фев(?:раля|раль)?", "март?а?", "апр(?:еля|ель)?", "ма[йя]", "июн[ья]?", "июл[ья]?", "авг(?:уста?)?", "сен(?:тября|тябрь|т)?", "окт(?:ября|ябрь)?", "ноя(?:бря|брь)?", "дек(?:абря|абрь)?"];
const WORDS: Record<string, number> = { один: 1, одну: 1, два: 2, две: 2, три: 3, четыре: 4, пять: 5, шесть: 6, семь: 7, восемь: 8, девять: 9, десять: 10 };
const NUM = `\\d{1,3}|${Object.keys(WORDS).join("|")}`;
const num = (s: string) => WORDS[s.toLowerCase()] ?? Number(s);

/** Следующий день недели; сегодняшний не подходит — с ним разбирается вызывающий */
const nextWd = (day: number, wd: number) => day + ((wd - dayParts(day).wd + 7) % 7 || 7);
function addMonths(day: number, n: number): number {
  const p = dayParts(day);
  const last = new Date(Date.UTC(p.y, p.m - 1 + n + 1, 0)).getUTCDate();
  return dayNum(p.y, p.m + n, Math.min(p.d, last));
}
/** Ближайшее такое число месяца, начиная с сегодня */
function nextDate(from: number, d: number): number | null {
  for (let i = from; i < from + 62; i++) if (dayParts(i).d === d) return i;
  return null;
}

export function parsePhrase(input: string, now: Now): Parsed {
  let s = input.replace(/\s+/g, " ").trim();
  /** Найти кусок и вырезать его; на его месте остаётся метка, чтобы потом убрать повисший предлог */
  const take = (src: string): RegExpExecArray | null => {
    const m = re(src).exec(s);
    if (m) s = `${s.slice(0, m.index)}\u0001${s.slice(m.index + m[0].length)}`;
    return m;
  };

  take("(?:напомни(?:те|ть)?|напоминай(?:те)?)(?: мне)?(?: о том)?(?:,? что)?");
  const backlog = take("(?:добавь |добавить |запиши |закинь )?в бэклог(?: добавь)?|когда-нибудь|как-нибудь потом");

  const rule: Partial<Rule> = {};
  let date: number | null = null;
  let week: number | null = null;
  let times: number[] = [];
  let fallback: number | null = null; // «каждое утро» без точного времени
  let part: "утр" | "дн" | "веч" | null = null;
  let m: RegExpExecArray | null;

  if (backlog) return { title: clean(s), rule: { type: "once", backlog: true } };

  // ---------- Повторы ----------
  if (take("до отметки|пока не (?:отмечу|сделаю)")) rule.carry = true;
  if ((m = take(`(?:в )?последн(?:ий|его) день (?:кажд\\p{L}+ )?месяца`))) Object.assign(rule, { type: "monthly", days: [-1] });
  else if ((m = take(`(\\d{1,2})(?:-?го)?(?: числа)? кажд(?:ого|ый) месяца?|кажд(?:ый|ого) месяца?,? (\\d{1,2})(?:-?го)?(?: числа)?|кажд(?:ое|ого) (\\d{1,2})(?:-?[ое]?е|-?го)? числ[оа]|ежемесячно,? (\\d{1,2})(?:-?го)?(?: числа)?`))) {
    const d = Number(m[1] ?? m[2] ?? m[3] ?? m[4]);
    if (d >= 1 && d <= 31) Object.assign(rule, { type: "monthly", days: [d] });
  } else if (take("каждый месяц|ежемесячно")) Object.assign(rule, { type: "monthly", days: [] });
  else if (take("(?:по|в) будн(?:ям|ие дни|им дням|и)|кажд\\p{L}+ будн\\p{L}+(?: д(?:ень|ня))?")) Object.assign(rule, { type: "weekly", days: [1, 2, 3, 4, 5] });
  else if (take("по выходным|кажд\\p{L}+ выходн\\p{L}+")) Object.assign(rule, { type: "weekly", days: [6, 7] });
  else if ((m = take(`(?:кажд\\p{L}+|по) (?:${ANY_WD})(?:(?:, ?| и (?:по |кажд\\p{L}+ )?| )(?:${ANY_WD}))*`))) {
    const days = (m[0].match(new RegExp(`${B}(?:${ANY_WD})${E}`, "giu")) ?? []).map(wdOf).filter(Boolean);
    Object.assign(rule, { type: "weekly", days });
  } else if (take("через день")) Object.assign(rule, { type: "daily", every: 2 });
  else if ((m = take(`кажд\\p{L}+ (${NUM}) (?:дн\\p{L}+|день|недел\\p{L}+)|раз в (${NUM}) (?:дн\\p{L}+|день|недел\\p{L}+)`))) {
    Object.assign(rule, { type: "daily", every: num(m[1] ?? m[2]) * (/недел/i.test(m[0]) ? 7 : 1) });
  } else if (take("кажд(?:ую|ая) неделю|еженедельно|раз в неделю")) Object.assign(rule, { type: "weekly", days: [] });
  else if (take("кажд(?:ое|ый) утро|по утрам")) (Object.assign(rule, { type: "daily", every: 1 }), (part = "утр"), (fallback = 9 * 60));
  else if (take("кажд(?:ый|ое) вечер|по вечерам")) (Object.assign(rule, { type: "daily", every: 1 }), (part = "веч"), (fallback = 19 * 60));
  else if (take("ежедневно|каждый день")) Object.assign(rule, { type: "daily", every: 1 });

  // ---------- Через … ----------
  if ((m = take(`через (?:(полчаса)|(полтора часа)|(?:(${NUM}) )?(минут\\p{L}*|мин|час\\p{L}*))`))) {
    const plus = m[1] ? 30 : m[2] ? 90 : (m[3] ? num(m[3]) : 1) * (/^ч/i.test(m[4]) ? 60 : 1);
    const at = now.min + plus;
    date = now.day + Math.floor(at / 1440);
    times = [at % 1440];
  } else if ((m = take(`через (?:(${NUM}) )?(дн\\p{L}+|день|недел\\p{L}+|месяц\\p{L}*)`))) {
    const n = m[1] ? num(m[1]) : 1;
    date = /^м/i.test(m[2]) ? addMonths(now.day, n) : now.day + n * (/^н/i.test(m[2]) ? 7 : 1);
  }

  // ---------- Неделя ----------
  if (!rule.type && date === null) {
    if (take("на (?:следующей|той|будущей) неделе")) week = weekStart(now.day) + 7;
    else if (take("на (?:этой |текущей )?неделе")) week = weekStart(now.day);
  }

  // ---------- Даты ----------
  const from = "(?:(начиная с|с) |на |к |ко |во? )?";
  let begins = false;
  let todayWd = false;
  if (date === null) {
    if ((m = take(`${from}послезавтра`))) date = now.day + 2;
    else if ((m = take(`${from}завтра`))) date = now.day + 1;
    else if ((m = take(`${from}(?:сегодня|сегодняшнего дня)`))) date = now.day;
    else if ((m = take(`${from}(\\d{1,2})(?:-?го)? (${MONTHS.join("|")})(?: (\\d{4})(?: г(?:ода|\\.)?)?)?`))) {
      const mo = MONTHS.findIndex((x) => new RegExp(`^(?:${x})$`, "iu").test(m![3])) + 1;
      date = dated(Number(m[2]), mo, m[4]);
    } else if ((m = re(`${from}(\\d{1,2})\\.(\\d{2})(?:\\.(\\d{4}|\\d{2}))?`).exec(s)) && (m[4] || !/^во? /i.test(m[0]) || Number(m[2]) > 23)) {
      // «в 9.30» — это время, «20.12» — дата
      const d = dated(Number(m[2]), Number(m[3]), m[4]);
      if (d !== null) (take(m[0].replace(/\./g, "\\.")), (date = d));
    } else if ((m = take(`${from}(\\d{1,2})(?:-?го(?: числа)?| числа)`))) date = nextDate(now.day, Number(m[2]));
    else if ((m = take(`(?:(начиная с) |на |к |во? )(следующ\\p{L}+ |эт\\p{L}+ |ближайш\\p{L}+ )?(${ANY_WD})`))) {
      const wd = wdOf(m[3]);
      todayWd = dayParts(now.day).wd === wd && !/^след/i.test(m[2] ?? "");
      date = /^след/i.test(m[2] ?? "") ? weekStart(now.day) + 7 + wd - 1 : nextWd(now.day, wd);
    } else if (take("(?:на|в) (?:эти )?выходны[ех]")) date = dayParts(now.day).wd >= 6 ? now.day : nextWd(now.day, 6);
    begins = /^начиная/i.test(m?.[1] ?? "");
  }
  function dated(d: number, mo: number, year?: string): number | null {
    const y = year ? Number(year.length === 2 ? `20${year}` : year) : dayParts(now.day).y;
    const at = (yy: number) => parseDate(`${yy}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`);
    const n = at(y);
    return n !== null && !year && n < now.day ? at(y + 1) : n;
  }

  // ---------- Время ----------
  if ((m = take("утром|с утра"))) (part = "утр"), (fallback = 9 * 60);
  else if ((m = take("днём|днем"))) (part = "дн"), (fallback = 14 * 60);
  else if ((m = take("вечером"))) (part = "веч"), (fallback = 19 * 60);
  if (!times.length) {
    const one = "\\d{1,2}(?:[:.]\\d{2})?(?: ?(?:час(?:ов|а)?|ч))?(?: (?:утра|дня|вечера|ночи))?";
    m = take(`(?:в|к|около) ${one}(?:(?:, ?(?:и )?| и )(?:в )?${one})*|\\d{1,2}:\\d{2}(?:(?:, ?| и )(?:в )?\\d{1,2}:\\d{2})*`);
    if (m) {
      const list = [...m[0].matchAll(/(\d{1,2})(?:[:.](\d{2}))?(?: ?(?:час(?:ов|а)?|ч))?(?: (утра|дня|вечера|ночи))?/giu)].map((x) => {
        let h = Number(x[1]);
        const mi = Number(x[2] ?? 0);
        const p = (x[3] ?? "").toLowerCase();
        if ((p === "вечера" || (!p && part === "веч")) && h < 12) h += 12;
        else if ((p === "дня" || (!p && part === "дн")) && h < 8) h += 12;
        else if (p === "ночи" && h === 12) h = 0;
        return h < 24 && mi < 60 ? h * 60 + mi : NaN;
      });
      if (list.some(Number.isNaN)) s = s.replace("\u0001", m[0]); // не время — вернуть в название
      else times = list;
    } else if (take("в полдень")) times = [12 * 60];
  }
  if (!times.length && fallback !== null) times = [fallback];

  const title = clean(s);
  const slots: Partial<Rule> = times.length ? { times: times.map(fmtMinutes) } : { allDay: true };

  // ---------- Сборка ----------
  if (rule.type) {
    if (rule.type === "weekly" && !rule.days!.length) (rule.days = [dayParts(date ?? now.day).wd]), (date = begins ? date : null);
    if (rule.type === "monthly" && !rule.days!.length) (rule.days = [dayParts(date ?? now.day).d]), (date = begins ? date : null);
    if (rule.type === "daily" && rule.every! > 1) rule.start = fmtDay(date ?? now.day);
    else if (date !== null) rule.start = fmtDay(date);
    return { title, rule: normalizeRule({ ...rule, ...slots }) };
  }
  if (week !== null && !times.length) return { title, rule: { type: "once", date: fmtDay(week), week: true } };
  if (date === null && !times.length) return { title, rule: null };
  if (todayWd && times.length && times[0] > now.min) date = now.day;
  if (date === null) date = week ?? (Math.max(...times) > now.min ? now.day : now.day + 1);
  return { title, rule: normalizeRule({ type: "once", date: fmtDay(date), ...slots, carry: begins || rule.carry }) };
}

/** Убрать метки, повисшие предлоги и знаки по краям */
function clean(s: string): string {
  const t = s
    .replace(/(?<![\p{L}\d])(?:в|во|на|к|с|и|по|начиная с)\s*(?=\u0001)/giu, "")
    .replace(/[\s,;:—–-]*\u0001[\s,;:—–-]*/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s,.;:—–-]+|[\s,;:—–-]+$/g, "");
  return t ? t[0].toUpperCase() + t.slice(1) : "";
}

/** Ближайший день, когда дело появится в списке, — чтобы сказать, куда оно попало */
export function firstDay(rule: Rule, today: number, min = 0): number | null {
  if (rule.backlog) return null;
  if (rule.type === "once") return parseDate(rule.date);
  for (let d = today; d < today + 800; d++) {
    if (matchesDay(rule, d) && (d > today || rule.allDay || slotMinutes(rule).some((t) => t > min))) return d;
  }
  return null;
}
