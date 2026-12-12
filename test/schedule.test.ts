import { describe, expect, it } from "vitest";
import { describeRule, expand, fmtWhen, localToUtc, dayNum, nextFire, normalizeRule, RuleError, type Rule } from "../shared/schedule";

const MSK = "Europe/Moscow"; // UTC+3, без перехода на летнее время
const BER = "Europe/Berlin"; // с переходом на летнее время
const utc = (s: string) => Date.parse(s);
const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString().slice(0, 16));

describe("nextFire", () => {
  it("ежедневно: сегодня позже или завтра", () => {
    const r: Rule = { type: "daily", times: ["09:00", "21:00"] };
    expect(iso(nextFire(r, MSK, utc("2026-12-05T05:00:00Z")))).toBe("2026-12-05T06:00"); // 08:00 мск → 09:00
    expect(iso(nextFire(r, MSK, utc("2026-12-05T06:00:00Z")))).toBe("2026-12-05T18:00"); // ровно 09:00 → следующее
    expect(iso(nextFire(r, MSK, utc("2026-12-05T19:00:00Z")))).toBe("2026-12-06T06:00");
  });

  it("переход через полночь: в UTC ещё вчера, а в Москве уже сегодня", () => {
    const r: Rule = { type: "daily", times: ["00:30"] };
    expect(iso(nextFire(r, MSK, utc("2026-12-05T21:10:00Z")))).toBe("2026-12-05T21:30"); // 00:10 мск 6-го → 00:30 мск
  });

  it("раз в 3 дня от даты начала", () => {
    const r: Rule = { type: "daily", every: 3, start: "2026-12-01", times: ["10:00"] };
    expect(expand(r, MSK, utc("2026-12-01T00:00:00Z"), utc("2026-12-12T00:00:00Z")).map(iso)).toEqual([
      "2026-12-01T07:00",
      "2026-12-04T07:00",
      "2026-12-07T07:00",
      "2026-12-10T07:00",
    ]);
  });

  it("по дням недели", () => {
    const r: Rule = { type: "weekly", days: [1, 3, 5], times: ["08:30"] }; // 2026-12-07 — понедельник
    expect(expand(r, MSK, utc("2026-12-07T00:00:00Z"), utc("2026-12-14T00:00:00Z")).map(iso)).toEqual([
      "2026-12-07T05:30",
      "2026-12-09T05:30",
      "2026-12-11T05:30",
    ]);
  });

  it("31-е число бывает не каждый месяц, а «последний день» — каждый", () => {
    const r31: Rule = { type: "monthly", days: [31], times: ["12:00"] };
    expect(iso(nextFire(r31, MSK, utc("2027-01-31T10:00:00Z")))).toBe("2027-03-31T09:00");
    const last: Rule = { type: "monthly", days: [-1], times: ["12:00"] };
    expect(iso(nextFire(last, MSK, utc("2027-01-31T10:00:00Z")))).toBe("2027-02-28T09:00");
    expect(iso(nextFire(last, MSK, utc("2028-01-31T10:00:00Z")))).toBe("2028-02-29T09:00");
  });

  it("однократное срабатывает один раз", () => {
    const r: Rule = { type: "once", date: "2026-12-06", times: ["12:00"] };
    const first = nextFire(r, MSK, utc("2026-12-05T00:00:00Z"));
    expect(iso(first)).toBe("2026-12-06T09:00");
    expect(nextFire(r, MSK, first!)).toBeNull();
    expect(nextFire(r, MSK, utc("2027-01-01T00:00:00Z"))).toBeNull();
  });

  it("интервал внутри дня", () => {
    const r: Rule = { type: "daily", interval: { from: "10:00", to: "18:00", every: 120 } };
    expect(expand(r, MSK, utc("2026-12-05T00:00:00Z"), utc("2026-12-06T00:00:00Z")).map(iso)).toEqual([
      "2026-12-05T07:00",
      "2026-12-05T09:00",
      "2026-12-05T11:00",
      "2026-12-05T13:00",
      "2026-12-05T15:00",
    ]);
  });

  it("дата окончания включительно", () => {
    const r: Rule = { type: "daily", times: ["09:00"], end: "2026-12-06" };
    expect(expand(r, MSK, utc("2026-12-05T00:00:00Z"), utc("2026-12-31T00:00:00Z"))).toHaveLength(2);
  });

  it("переход на летнее время в Берлине: 09:00 остаётся 09:00 по местному", () => {
    const r: Rule = { type: "daily", times: ["09:00"] };
    // 28.03.2027 — последнее воскресенье марта, часы переводят вперёд
    expect(expand(r, BER, utc("2027-03-27T00:00:00Z"), utc("2027-03-30T00:00:00Z")).map(iso)).toEqual([
      "2027-03-27T08:00",
      "2027-03-28T07:00",
      "2027-03-29T07:00",
    ]);
  });

  it("время в пропавшем часе сдвигается позже, а не теряется", () => {
    const ms = localToUtc(dayNum(2027, 3, 28), 2 * 60 + 30, BER); // 02:30 не существует
    expect(iso(ms)).toBe("2027-03-28T01:30"); // это 03:30 летнего времени
  });
});

describe("normalizeRule", () => {
  it("сортирует и убирает повторы времени", () => {
    expect(normalizeRule({ type: "daily", times: ["21:00", "9:00", "09:00"] }).times).toEqual(["09:00", "21:00"]);
  });
  it("отклоняет ерунду", () => {
    expect(() => normalizeRule({ type: "hourly", times: ["09:00"] })).toThrow(RuleError);
    expect(() => normalizeRule({ type: "daily", times: [] })).toThrow(RuleError);
    expect(() => normalizeRule({ type: "daily", times: ["25:00"] })).toThrow(RuleError);
    expect(() => normalizeRule({ type: "weekly", days: [8], times: ["09:00"] })).toThrow(RuleError);
    expect(() => normalizeRule({ type: "once", date: "2027-02-30", times: ["09:00"] })).toThrow(RuleError);
    expect(() => normalizeRule({ type: "daily", interval: { from: "10:00", to: "18:00", every: 1 } })).toThrow(RuleError);
  });
});

describe("тексты", () => {
  it("describeRule", () => {
    expect(describeRule({ type: "daily", every: 1, times: ["09:00", "21:00"] })).toBe("Ежедневно в 09:00 и 21:00");
    expect(describeRule({ type: "weekly", days: [1, 2, 3, 4, 5], times: ["08:30"] })).toBe("По будням в 08:30");
    expect(describeRule({ type: "weekly", days: [1, 3, 5], times: ["10:00"] })).toBe("По пн, ср и пт в 10:00");
    expect(describeRule({ type: "monthly", days: [1], times: ["12:00"] })).toBe("Каждый месяц: 1-го в 12:00");
    expect(describeRule({ type: "once", date: "2026-12-06", times: ["12:00"] })).toBe("6 декабря 2026 в 12:00");
    expect(describeRule({ type: "daily", every: 1, interval: { from: "10:00", to: "18:00", every: 120 } })).toBe(
      "Ежедневно каждые 2 часа с 10:00 до 18:00",
    );
  });
  it("fmtWhen", () => {
    const now = utc("2026-12-05T10:00:00Z");
    expect(fmtWhen(utc("2026-12-05T18:00:00Z"), MSK, now)).toBe("сегодня в 21:00");
    expect(fmtWhen(utc("2026-12-06T06:00:00Z"), MSK, now)).toBe("завтра в 09:00");
    expect(fmtWhen(utc("2026-12-09T06:00:00Z"), MSK, now)).toBe("9 декабря в 09:00");
  });
});
