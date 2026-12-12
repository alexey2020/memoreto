import { describe, expect, it } from "vitest";
import { goalProgress, parseValue, trend } from "../shared/metrics";

const pts = (...a: [string, number][]) => a.map(([day, value]) => ({ day, value }));

describe("тренд замеров", () => {
  it("сравнивает с замером не позже чем за 30 дней до последнего", () => {
    const t = trend(pts(["2026-09-01", 100], ["2026-09-20", 90], ["2026-10-15", 80], ["2026-10-25", 70]), "less");
    expect(t.ref?.day).toBe("2026-09-20");
    expect(t.delta).toBe(-20);
    expect(t.days).toBe(35);
    expect(t.dir).toBe("down");
    expect(t.good).toBe(true);
    expect(t.prev?.value).toBe(80);
  });

  it("если истории меньше 30 дней — с первым замером", () => {
    const t = trend(pts(["2026-10-01", 10], ["2026-10-10", 12]), "less");
    expect(t.ref?.day).toBe("2026-10-01");
    expect(t.good).toBe(false);
  });

  it("«лучше больше» переворачивает оценку", () => {
    expect(trend(pts(["2026-10-01", 10], ["2026-10-10", 12]), "more").good).toBe(true);
  });

  it("один замер или без изменений — без оценки", () => {
    expect(trend(pts(["2026-10-01", 10]), "less").dir).toBe("none");
    expect(trend(pts(["2026-10-01", 10], ["2026-10-08", 10]), "less").good).toBeNull();
    expect(trend([], "less").last).toBeNull();
  });

  it("порядок точек не важен", () => {
    expect(trend(pts(["2026-10-10", 5], ["2026-10-01", 9]), "less").last?.value).toBe(5);
  });

  it("числа: пробелы, запятая, минус; мусор отклоняется", () => {
    expect(parseValue("19 416")).toBe(19416);
    expect(parseValue("72,5")).toBe(72.5);
    expect(parseValue(" -3 ")).toBe(-3);
    expect(parseValue("1 000")).toBe(1000);
    expect(parseValue("12abc")).toBeNull();
    expect(parseValue("")).toBeNull();
    expect(parseValue("1e5")).toBeNull();
  });

  it("цель: прогресс от первого замера в обе стороны", () => {
    const less = goalProgress(trend(pts(["2026-10-01", 200], ["2026-10-08", 150]), "less"), 100, "less");
    expect(less).toEqual({ reached: false, progress: 0.5, left: 50 });
    const more = goalProgress(trend(pts(["2026-10-01", 0], ["2026-10-08", 120]), "more"), 100, "more");
    expect(more?.reached).toBe(true);
    expect(goalProgress(trend(pts(["2026-10-01", 1]), "less"), null, "less")).toBeNull();
  });
});

import { adjustLog, forecastDay, pace, streak, weeklyPoints } from "../shared/reading";

describe("чтение: расчёты", () => {
  const log = { "2026-11-28": 10, "2026-11-29": 20, "2026-11-30": 0, "2026-12-01": 30 };
  it("серия считается до вчера, если сегодня ещё не читали", () => {
    expect(streak(log, "2026-12-01")).toBe(1);
    expect(streak(log, "2026-12-02")).toBe(1);
    expect(streak({ "2026-11-29": 5, "2026-11-30": 5 }, "2026-12-01")).toBe(2);
  });
  it("темп — за 14 дней или с первого дня чтения", () => {
    expect(pace(log, "2026-12-01")).toBe(15);
    expect(pace({}, "2026-12-01")).toBe(0);
  });
  it("прогноз окончания", () => {
    expect(forecastDay({ firstPage: 1, lastPage: 100, pos: 40 }, log, "2026-12-01")).toBe("2026-12-05");
    expect(forecastDay({ firstPage: 1, lastPage: 100, pos: 40 }, {}, "2026-12-01")).toBeNull();
  });
  it("исправление назад снимает страницы с последних дней", () => {
    expect(adjustLog(log, -35, "2026-12-01")).toEqual({ "2026-11-28": 10, "2026-11-29": 15 });
    expect(adjustLog(log, 5, "2026-12-01")["2026-12-01"]).toBe(35);
  });
  it("страницы за неделю — скользящие 7 дней от сегодня", () => {
    expect(weeklyPoints(log, "2026-12-01")).toEqual([{ day: "2026-12-01", value: 60 }]);
    expect(weeklyPoints(log, "2026-12-08")).toEqual([
      { day: "2026-12-01", value: 60 },
      { day: "2026-12-08", value: 0 },
    ]);
  });
});
