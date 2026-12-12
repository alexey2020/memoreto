/** Разбор фразы без ИИ, прямо на сервере бота: shared/phrase.ts. Понимает меньше, чем Claude, но текст никуда не уходит. */
import { parsePhrase, type Parsed } from "../../shared/phrase";
import { fmtDay, localDay, localMinutes, RuleError, type Rule } from "../../shared/schedule";
import { MAX_ITEMS, titleFromText, type ParseContext, type ParsedItem, type ParseResult } from "./parse";
import { LIMITS } from "./types";

const HOW = "Без ИИ я понимаю фразы попроще: «завтра в 10 позвонить маме», «каждый понедельник в 9 вынести мусор». Несколько дел — каждое с новой строки.";
const AGENDA = /^(?:что|какие|покажи)(?=\s).*(?:у меня|дела|план)/iu;
/** Приказ боту: «перенеси», «выключи». Сами дела пишут иначе: «перенести», «выключить» */
const ORDER = /^(?:перенеси|отложи|измени|переименуй|выключи|отключи|включи|удали|отмени)(?:те)?(?=\s|$)/iu;

const item = (title: string, rule: Rule): ParsedItem => ({ title: title.slice(0, LIMITS.title), rule, persistent: false });

export function parseOffline(text: string, tz: string, now: number, context?: (ParseContext & { undated?: string[] }) | null): ParseResult {
  const at = { day: localDay(now, tz), min: localMinutes(now, tz) };
  const line = text.trim();
  if (ORDER.test(line)) return { ok: false, message: "Без ИИ изменить дело словами не получится. Откройте его в списке дня, в бэклоге или в /list и поменяйте кнопками." };
  try {
    if (AGENDA.test(line)) return { ok: true, kind: "agenda", date: parsePhrase(line.replace(/\?+$/, ""), at).rule?.date ?? fmtDay(at.day), days: 1 };
    const parts = line.split("\n").map((l) => l.trim()).filter(Boolean);
    const parsed: Parsed[] = parts.slice(0, MAX_ITEMS).map((l) => parsePhrase(l, at));
    // Ответ на «Когда сделать?»: одно только время — берём дела из прошлого сообщения
    if (parsed.length === 1 && !parsed[0].title && parsed[0].rule) {
      const titles = context?.undated?.length ? context.undated : context ? [parsePhrase(context.text, at).title].filter(Boolean) : [];
      const rule = parsed[0].rule;
      if (titles.length) return { ok: true, kind: "create", items: titles.map((t) => item(t, rule)), truncated: false };
    }
    if (!parsed.length || parsed.some((p) => !p.title)) return { ok: false, message: `Не понял, что сделать. ${HOW}` };
    // Без дня и времени хотя бы одно — переспрашиваем обо всех сразу, если срока нет ни у кого
    if (parsed.every((p) => !p.rule)) {
      return { ok: false, message: "Когда сделать?", undated: parsed.map((p, i) => (titleFromText(parts[i]) ?? p.title).slice(0, LIMITS.title)) };
    }
    const bad = parsed.find((p) => !p.rule);
    if (bad) return { ok: false, message: `Не понял, когда сделать «${bad.title}». Добавьте к нему день или время и пришлите всё ещё раз.` };
    return { ok: true, kind: "create", items: parsed.map((p) => item(p.title, p.rule!)), truncated: parts.length > MAX_ITEMS };
  } catch (e) {
    if (!(e instanceof RuleError)) throw e;
    return { ok: false, message: `Не совсем понял расписание: ${e.message.toLowerCase()}. ${HOW}` };
  }
}

/** Новое расписание словами для уже открытого дела; null — не понял */
export function ruleOffline(text: string, tz: string, now: number): Rule | null {
  try {
    return parsePhrase(text, { day: localDay(now, tz), min: localMinutes(now, tz) }).rule;
  } catch (e) {
    if (e instanceof RuleError) return null;
    throw e;
  }
}
