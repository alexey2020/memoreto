import { describe, expect, it } from "vitest";
import { redirectFor } from "../worker/src/site";

const to = (u: string) => redirectFor(new URL(u));
const OLD = "https://reminder-bot.sharing-circle.workers.dev";

describe("адреса сайта", () => {
  it("на memoreto.me страницы открываются на месте, прежние пути ведут на новые", () => {
    for (const p of ["/", "/planning/", "/privacy/", "/changelog/", "/app/", "/app/?go=%2Fteams"]) expect(to(`https://memoreto.me${p}`)).toBeNull();
    expect(to("https://memoreto.me/about/")).toBe("/");
    expect(to("https://memoreto.me/about/planning/")).toBe("/planning/");
    expect(to("https://memoreto.me/planning")).toBe("/planning/");
    expect(to("https://memoreto.me/changelog")).toBe("/changelog/");
    expect(to("https://memoreto.me/app?go=%2F")).toBe("/app/?go=%2F");
  });
  it("www и http — на основной адрес", () => {
    expect(to("https://www.memoreto.me/planning/")).toBe("https://memoreto.me/planning/");
    expect(to("http://memoreto.me/")).toBe("https://memoreto.me/");
  });
  it("старый адрес: сайт переводит на новый, приложение остаётся", () => {
    expect(to(`${OLD}/about/`)).toBe("https://memoreto.me/");
    expect(to(`${OLD}/about`)).toBe("https://memoreto.me/");
    expect(to(`${OLD}/about/privacy/`)).toBe("https://memoreto.me/privacy/");
    expect(to(`${OLD}/`)).toBeNull();
    expect(to(`${OLD}/?go=%2Fr%2F5`)).toBeNull();
  });
  it("двойной слеш не уводит на чужой сайт", () => {
    expect(to("https://memoreto.me/about//evil.com/")).not.toMatch(/^\/\//);
  });
});
