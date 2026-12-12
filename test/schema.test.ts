import { z } from "zod";
import { describe, expect, it } from "vitest";
import { Parsed, parseFailText, toMoney } from "../worker/src/parse";

describe("схема ответа модели", () => {
  // У грамматики структурированного вывода есть предел размера. 7 декабря 2026: схема на 39 полей
  // работала, на 41 Claude уже отвечал 400 «The compiled grammar is too large». Держим запас.
  it("не больше 34 полей — иначе Claude откажется её компилировать", () => {
    const fields = (JSON.stringify(z.toJSONSchema(Parsed)).match(/"description"/g) ?? []).length;
    expect(fields).toBeLessThanOrEqual(34);
  });

  it("деньги одной строкой разбираются в сумму, валюту и пересчёт", () => {
    expect(toMoney({ money: "pay 1150 EUR" })).toEqual({ dir: "pay", amount: 1150, cur: "EUR" });
    expect(toMoney({ money: "receive 65 000 rub" })).toEqual({ dir: "get", amount: 65000, cur: "RUB" });
    expect(toMoney({ money: "pay 50000 RUB -> EUR min 500" })).toEqual({ dir: "pay", amount: 50000, cur: "RUB", to: "EUR", min: 500 });
    expect(toMoney({ money: null })).toBeNull();
    expect(toMoney({ money: "сколько-то денег" })).toBeNull();
  });

  it("при ошибке длинное сообщение советуют разбить на части", () => {
    expect(parseFailText("завтра в 10 позвонить маме")).toContain("Попробуйте чуть позже");
    expect(parseFailText("первое дело\nвторое дело\nтретье дело")).toContain("разбить его на части");
    expect(parseFailText("x".repeat(250))).toContain("разбить его на части");
  });
});

import { titleFromText } from "../worker/src/parse";
describe("название дела из сообщения", () => {
  it("делает заглавную букву и убирает «напомни»", () => {
    expect(titleFromText("проверить статус ВНЖ")).toBe("Проверить статус ВНЖ");
    expect(titleFromText("напомни мне купить корм.")).toBe("Купить корм");
    expect(titleFromText("а\nб")).toBeNull();
    expect(titleFromText("x".repeat(201))).toBeNull();
  });
});

import { describeRule, nextFire, normalizeRule } from "../shared/schedule";
describe("дело на неделю", () => {
  it("дата приводится к понедельнику, напоминаний нет", () => {
    const r = normalizeRule({ type: "once", date: "2027-01-14", week: true, times: ["10:00"] });
    expect(r).toEqual({ type: "once", date: "2027-01-11", week: true });
    expect(nextFire(r, "Europe/Moscow", Date.parse("2027-01-10T00:00:00Z"))).toBeNull();
    expect(describeRule(r)).toBe("На неделе 11–17 января");
    expect(describeRule(normalizeRule({ type: "once", date: "2027-12-29", week: true }))).toBe("На неделе 27 декабря – 2 января");
    expect(() => normalizeRule({ type: "daily", week: true })).toThrow();
  });
});

describe("бэклог", () => {
  it("правило без даты и без напоминаний", () => {
    const r = normalizeRule({ type: "once", backlog: true, date: "2027-01-14", times: ["10:00"] });
    expect(r).toEqual({ type: "once", backlog: true });
    expect(nextFire(r, "Europe/Moscow", Date.parse("2027-01-10T00:00:00Z"))).toBeNull();
    expect(describeRule(r)).toBe("Когда-нибудь, в бэклоге");
  });
});

import { backlogLines, looksLikeList } from "../worker/src/backlog";
describe("backlogLines", () => {
  it("узнаёт префиксы и режет по строкам", () => {
    expect(backlogLines("В бэклог: купить лампу")).toEqual(["Купить лампу"]);
    expect(backlogLines("добавь в бэклог купить лампу")).toEqual(["Купить лампу"]);
    expect(backlogLines("Когда-нибудь съездить в Порто")).toEqual(["Съездить в Порто"]);
    expect(backlogLines("Добавь в бэклог:\n1. раз\n• два\n\n☐ три;")).toEqual(["Раз", "Два", "Три"]);
    expect(backlogLines("Когда-нибудь")).toEqual([]);
    expect(backlogLines("завтра в 10 позвонить маме")).toBeNull();
    expect(backlogLines("когданибудь потом")).toEqual(["Потом"]);
    expect(backlogLines("в бэклоге что лежит?")).toBeNull();
  });
  it("перечисление в строке", () => {
    expect(looksLikeList("раз, два")).toBe(true);
    expect(looksLikeList("починить велосипед")).toBe(false);
  });
});
