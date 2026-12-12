import { readdirSync, readFileSync, rmSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getPlatformProxy } from "wrangler";
import { signInitData } from "../worker/src/auth";
import { handleUpdate } from "../worker/src/bot";
import { app } from "../worker/src/index";
import { tick } from "../worker/src/notify";
import { cleanPraise, shouldPraise, TEMPLATES } from "../worker/src/praise";
import { syncCommands } from "../worker/src/bot";
import { dec, encryptBacklog, isEncrypted, plainLeft } from "../worker/src/crypto";
import { KB_VERSION, rolloutKeyboard, syncMenuButton } from "../worker/src/feedback";
import { sendDigests } from "../worker/src/teams";
import type { Env } from "../worker/src/types";

const TOKEN = "123456:TEST-TOKEN";
const STATE = ".test-state";
const ANNA = 11;
const BORIS = 12;
const VERA = 13;
const GLEB = 14;
const DASHA = 15;
const EGOR = 16;
const ZHENYA = 17;
const ILYA = 18;
const KIRA = 19;
const LENA = 20;
const MIRA = 21;
const NIKO = 22;
const OLGA = 23;
const PAVEL = 24;

let env: Env;
let dispose: () => Promise<void>;
let now = Date.parse("2026-12-07T05:00:00Z"); // понедельник, 08:00 по Москве
let msgSeq = 100;
/** Что бот отправил в Telegram */
let sent: { method: string; params: any }[] = [];
/** Ответ «модели» на следующий запрос к Claude API */
let claudeReply: Record<string, unknown> | string | null = null;
let claudeCalls = 0;
/** Тело последнего запроса к Claude API и режим «API лежит» */
let claudeBody: any = null;
let claudeDown = false;
/** Claude отвечает 400: ошибка в самом запросе */
let claudeBadRequest = false;
/** Курс рубля к евро в бесплатном сервисе курсов; null — сервис недоступен */
let rubEur: number | null = 0.0111;
let rateCalls = 0;
/** Содержимое файла, который «прислали» боту (getFile + скачивание) */
let tgFile: string | null = null;
const blockedUsers = new Set<number>();

/** Одно напоминание в ответе модели; по умолчанию — разовое */
const item = (o: Record<string, unknown>) => ({
  title: "",
  type: "once",
  date: null,
  every_days: null,
  days: [],
  times: [],
  interval_from: null,
  interval_to: null,
  interval_every_minutes: null,
  all_day: false,
  until_done: false,
  money: null,
  end_date: null,
  persistent: false,
  ...o,
});
/** Ответ модели: одно действие, остальные поля пустые */
const act = (o: Record<string, unknown>) => ({
  action: "unclear",
  question: null,
  undated: [],
  same_as: null,
  items: [],
  ids: [],
  new_title: null,
  persistent: null,
  date: null,
  agenda_days: null,
  book_id: null,
  page: null,
  book_title: null,
  book_author: null,
  first_page: null,
  last_page: null,
  book_queue: null,
  ...o,
});
const reply = (...items: Record<string, unknown>[]) => act({ action: "create", items });
const unclear = (question: string) => act({ action: "unclear", question });

const msk = (hhmm: string, day = "2026-12-07") => Date.parse(`${day}T${hhmm}:00+03:00`);
/** Расшифровать значение из базы (в тестах включено шифрование) */
const plain = (owner: number, v: string | null) => dec(env, owner, v);
/** id дела пользователя по названию (названия в базе зашифрованы) */
async function reminderIdByTitle(uid: number, title: string) {
  const { results } = await env.DB.prepare(`SELECT id, title FROM reminders WHERE user_id = ?1 AND deleted_at IS NULL`).bind(uid).all<{ id: number; title: string }>();
  for (const r of results) if ((await plain(uid, r.title)) === title) return r.id;
  throw new Error(`нет дела «${title}»`);
}
/** id карточки дела по её кнопкам K:<id>:… */
const cardId = (m: any) => Number(m.reply_markup.inline_keyboard.flat().find((b: any) => b.callback_data?.startsWith("K:")).callback_data.split(":")[1]);
const of = (method: string) => sent.filter((s) => s.method === method);
const last = (method: string) => of(method).at(-1)?.params;
/** Что сейчас видно: последнее отправленное или изменённое сообщение (экран бота меняется на месте) */
const shown = () => sent.filter((s) => s.method === "sendMessage" || s.method === "editMessageText").at(-1)?.params;
/** Текст списка без заметки сверху («Дело — взято на сегодня») */
const listBody = (t: string) => t.replace(/^<i>[^\n]*<\/i>\n\n/, "");
/** Номер сообщения-диалога (черновик, вопрос) под экраном */
const dialogOf = async (uid: number) => (await env.DB.prepare(`SELECT dialog_msg FROM users WHERE id = ?1`).bind(uid).first<{ dialog_msg: number | null }>())!.dialog_msg;
/** Последнее, что бот прислал или изменил у этого человека */
const lastShownTo = (uid: number) => sent.filter((x) => (x.method === "sendMessage" || x.method === "editMessageText") && x.params.chat_id === uid).at(-1)!.params;
/** Номер сообщения-экрана человека */
const screenOf = async (uid: number) => (await env.DB.prepare(`SELECT screen_msg FROM users WHERE id = ?1`).bind(uid).first<{ screen_msg: number }>())!.screen_msg;

async function call(userId: number, method: string, path: string, body?: unknown) {
  const fields = { auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: userId, first_name: `U${userId}` }) };
  const res = await app.request(
    `/api${path}`,
    { method, headers: { Authorization: `tma ${await signInitData(fields, TOKEN)}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) },
    env,
  );
  return { status: res.status, json: (await res.json()) as any };
}

const dm = (userId: number, text: string) =>
  handleUpdate(env, { message: { message_id: 1, chat: { id: userId, type: "private" }, from: { id: userId, first_name: `U${userId}` }, text } }, now);
/** Сообщение человека со своим номером — когда важно, какие сообщения бот удалил */
const dmN = async (userId: number, text: string) => {
  const id = ++msgSeq;
  await handleUpdate(env, { message: { message_id: id, chat: { id: userId, type: "private" }, from: { id: userId, first_name: `U${userId}` }, text } }, now);
  return id;
};
const press = (userId: number, data: string, messageId = 1) =>
  handleUpdate(env, { callback_query: { id: "cb", from: { id: userId, first_name: `U${userId}` }, data, message: { message_id: messageId, chat: { id: userId } } } }, now);
const run = async (at: number) => {
  now = at;
  vi.setSystemTime(at);
  await tick(env, at);
};

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  // Режим похвалы «иногда» случайный — делаем его предсказуемым: хвалим только каждое четвёртое
  vi.spyOn(Math, "random").mockReturnValue(0.99);
  vi.setSystemTime(now);
  rmSync(STATE, { recursive: true, force: true });
  const proxy = await getPlatformProxy<Env>({ persist: { path: STATE } });
  dispose = proxy.dispose;
  env = { ...proxy.env, BOT_TOKEN: TOKEN, WEBHOOK_SECRET: "s", BOT_USERNAME: "test_bot", APP_URL: "https://app.test", ANTHROPIC_API_KEY: "test-key", ADMIN_ID: "999", ENCRYPTION_KEY: "dGVzdC1rZXktZm9yLXJlbWluZGVyLWJvdC0zMi1ieXRlcyE=", DEV_AUTH: undefined };

  const sql = readdirSync("worker/migrations").sort().map((f) => readFileSync(`worker/migrations/${f}`, "utf8")).join("\n").replace(/--.*$/gm, "");
  for (const stmt of sql.split(";").map((s) => s.trim()).filter(Boolean)) await env.DB.prepare(stmt).run();

  vi.stubGlobal("fetch", async (input: any, init: any) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("api.anthropic.com")) {
      claudeCalls++;
      claudeBody = JSON.parse(init.body);
      if (claudeBadRequest) return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "The compiled grammar is too large" } }), { status: 400, headers: { "content-type": "application/json" } });
      if (claudeDown) return new Response(JSON.stringify({ type: "error", error: { type: "api_error", message: "down" } }), { status: 500, headers: { "content-type": "application/json" } });
      const text = typeof claudeReply === "string" ? claudeReply : JSON.stringify(claudeReply);
      const body = { id: "msg_1", type: "message", role: "assistant", model: "claude-haiku-5-5", content: [{ type: "text", text }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 10, output_tokens: 10 } };
      return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    }
    if (url.includes("currency-api") || url.includes("er-api.com")) {
      rateCalls++;
      if (rubEur === null) return new Response("down", { status: 503 });
      const body = url.includes("er-api.com") ? { rates: { EUR: rubEur } } : { rub: { eur: rubEur } };
      return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    }
    if (url.includes("api.telegram.org/file/")) return new Response(tgFile ?? "", { status: tgFile === null ? 404 : 200 });
    const method = url.split("/").pop()!;
    const params = JSON.parse(init.body);
    // Ссылки на карточки (значок и номер дела) проверяет отдельный тест — остальным они не мешают
    if (typeof params.text === "string" && /\?start=[oy]_/.test(params.text)) {
      params.rawText = params.text;
      params.text = params.text.replace(/<a href="https:\/\/t\.me\/[^"]*\?start=[oy]_[^"]*">([\s\S]*?)<\/a>/g, "$1");
    }
    if (method === "getFile") {
      sent.push({ method, params });
      return new Response(JSON.stringify({ ok: true, result: { file_path: "documents/file_1.json", file_size: (tgFile ?? "").length } }));
    }
    sent.push({ method, params });
    if (method === "sendMessage" && blockedUsers.has(params.chat_id)) {
      return new Response(JSON.stringify({ ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" }));
    }
    return new Response(JSON.stringify({ ok: true, result: method === "sendMessage" || method === "copyMessage" ? { message_id: ++msgSeq } : true }));
  });
});

afterAll(async () => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  await dispose?.();
  rmSync(STATE, { recursive: true, force: true });
});

beforeEach(() => {
  sent = [];
});

describe("первый запуск", () => {
  it("/start просит выбрать часовой пояс, выбор сохраняется", async () => {
    await dm(ANNA, "/start");
    expect(shown().text).toContain("часовой пояс");
    await press(ANNA, "tz:Europe/Moscow");
    expect(last("editMessageText").text).toContain("Москва");
    const me = await call(ANNA, "GET", "/me");
    expect(me.json.tz).toBe("Europe/Moscow");
    expect(me.json.tzSet).toBe(true);
  });

  it("автоопределение пояса не перезаписывает выбранный вручную", async () => {
    await call(ANNA, "PUT", "/me/tz", { tz: "Asia/Tokyo", auto: true });
    expect((await call(ANNA, "GET", "/me")).json.tz).toBe("Europe/Moscow");
  });
});

let pills: number;
let occId: number;

describe("напоминание с настойчивым режимом", () => {
  it("создаётся через API с ближайшим временем", async () => {
    const res = await call(ANNA, "POST", "/reminders", {
      title: "Таблетки",
      rule: { type: "daily", times: ["09:00"] },
      nagEvery: 5,
      nagMax: 2,
    });
    expect(res.status).toBe(200);
    pills = res.json.id;
    const r = await call(ANNA, "GET", `/reminders/${pills}`);
    expect(r.json.nextAt).toBe(msk("09:00"));
    expect(r.json.ruleText).toBe("Ежедневно в 09:00");
  });

  it("до времени ничего не приходит", async () => {
    await run(msk("08:59"));
    expect(of("sendMessage")).toHaveLength(0);
  });

  it("в 09:00 приходит сообщение с кнопками", async () => {
    await run(msk("09:00"));
    const m = shown();
    expect(m.chat_id).toBe(ANNA);
    expect(m.text).toContain("Таблетки");
    occId = Number(m.reply_markup.inline_keyboard[0][0].callback_data.split(":")[1]);
    expect(m.reply_markup.inline_keyboard[0].map((b: any) => b.text)).toEqual(["✅ Сделано", "⏰ Отложить"]);
  });

  it("через 5 минут — повтор, старое сообщение удаляется", async () => {
    await run(msk("09:04"));
    expect(of("sendMessage")).toHaveLength(0);
    await run(msk("09:05"));
    expect(of("deleteMessage")).toHaveLength(1);
    expect(shown().text).toContain("повтор 1 из 2");
  });

  it("после последнего повтора бот замолкает", async () => {
    await run(msk("09:10"));
    expect(shown().text).toContain("повтор 2 из 2");
    sent = [];
    await run(msk("09:15"));
    await run(msk("09:30"));
    expect(of("sendMessage")).toHaveLength(0);
  });

  it("«Сделано» закрывает срабатывание и присылает список на сегодня", async () => {
    sent = [];
    await press(ANNA, `d:${occId}`);
    // Напоминание убрано из чата, вместо него — экран со списком
    expect(of("deleteMessage")).not.toHaveLength(0);
    expect(of("editMessageText").some((e) => e.params.text.includes("Сделано в"))).toBe(false);
    expect(last("answerCallbackQuery").text).toBe("Отмечено ✅");
    expect(shown().text).toMatch(/<b>Готово<\/b>\n✅ <b>\d+\.<\/b> 09:00 Таблетки/);
    sent = [];
    await press(ANNA, `d:${occId}`);
    // Повторное нажатие списка не присылает
    expect(of("sendMessage")).toHaveLength(0);
    expect(last("answerCallbackQuery").text).toBe("Уже закрыто");
  });

  it("чужой пользователь не может нажать на чужое напоминание", async () => {
    await press(BORIS, `d:${occId}`);
    expect(last("answerCallbackQuery").text).toBe("Напоминание не найдено");
    expect((await call(BORIS, "GET", `/reminders/${pills}`)).status).toBe(404);
    expect((await call(BORIS, "GET", `/occurrences/${occId}`)).status).toBe(400);
  });
});

describe("отложить", () => {
  let occ2: number;
  it("назавтра можно отложить на 30 минут", async () => {
    await run(msk("09:00", "2026-12-08"));
    occ2 = Number(shown().reply_markup.inline_keyboard[0][0].callback_data.split(":")[1]);
    await press(ANNA, `s:${occ2}`);
    const kb = last("editMessageReplyMarkup").reply_markup.inline_keyboard;
    expect(kb[0].map((b: any) => b.text)).toEqual(["10 мин", "30 мин", "1 час"]);
    // Приложение открывается только командой /app — своего времени в чате нет
    expect(kb.flat().some((b: any) => b.web_app)).toBe(false);
    await run(msk("09:02", "2026-12-08"));
    sent = [];
    await press(ANNA, `z:${occ2}:30`);
    expect(last("answerCallbackQuery").text).toBe("Отложено на 30 мин");
    expect(of("deleteMessage")).toHaveLength(1);
  });

  it("отложенное не повторяется раньше времени и приходит в срок", async () => {
    sent = [];
    await run(msk("09:07", "2026-12-08")); // время повтора настойчивого режима прошло бы, но напоминание отложено
    await run(msk("09:31", "2026-12-08"));
    expect(of("sendMessage")).toHaveLength(0);
    await run(msk("09:32", "2026-12-08"));
    expect(shown().text).toContain("Таблетки");
    expect(shown().text).not.toContain("повтор");
  });

  it("отложить на своё время через приложение", async () => {
    const until = msk("12:00", "2026-12-09");
    expect((await call(ANNA, "POST", `/occurrences/${occ2}/snooze`, { until })).status).toBe(200);
    expect((await call(ANNA, "GET", `/occurrences/${occ2}`)).json.fireAt).toBe(until);
    expect((await call(ANNA, "POST", `/occurrences/${occ2}/snooze`, { until: msk("08:00", "2026-12-08") })).status).toBe(400);
  });

  it("неотмеченное прошлое срабатывание становится пропущенным, когда приходит новое", async () => {
    await run(msk("09:00", "2026-12-09"));
    // occ2 ещё отложено до 12:00 — его не трогаем
    expect((await call(ANNA, "GET", `/occurrences/${occ2}`)).json.state).toBe("snoozed");
    const occ3 = Number(shown().reply_markup.inline_keyboard[0][0].callback_data.split(":")[1]);
    sent = [];
    await run(msk("09:00", "2026-12-10"));
    expect((await call(ANNA, "GET", `/occurrences/${occ3}`)).json.state).toBe("missed");
    expect(of("editMessageText").some((m) => m.params.text.includes("Не отмечено"))).toBe(true);
  });
});

describe("разбор фраз", () => {
  it("фраза превращается в черновик, «Сохранить» создаёт напоминание", async () => {
    claudeReply = reply(item({ title: "Полить цветы", type: "weekly", days: [6], times: ["12:00"], persistent: true }));
    await dm(ANNA, "полить цветы по субботам в 12, не дай забыть");
    const m = shown();
    expect(m.text).toContain("Полить цветы");
    expect(m.text).toContain("По сб в 12:00");
    expect(m.text).toContain("Настойчиво");
    const save = m.reply_markup.inline_keyboard[0][0].callback_data;
    await press(ANNA, save);
    expect(last("answerCallbackQuery").text).toBe("✅ Полить цветы — 12 декабря в 12:00");
    // Экран снова — список дня
    expect(shown().text).toContain("<b>Сегодня</b>");
    const list = (await call(ANNA, "GET", "/reminders")).json.reminders;
    const flowers = list.find((r: any) => r.title === "Полить цветы");
    expect(flowers.nagEvery).toBe(5);
    await press(ANNA, save);
    expect(last("answerCallbackQuery").text).toBe("Уже обработано");
  });

  it("непонятная фраза — уточняющий вопрос", async () => {
    claudeReply = unclear("Когда напомнить?");
    await dm(ANNA, "купить молоко");
    expect(shown().text).toBe("Когда сделать?\n\n• Купить молоко");
  });

  it("если модель ошиблась в расписании, бот не сохраняет ерунду", async () => {
    claudeReply = reply(item({ title: "X", type: "weekly", days: [9], times: ["10:00"] }));
    await dm(ANNA, "что-то странное");
    expect(shown().text).toContain("Не совсем понял");
  });

  it("черновик можно сохранить из приложения (кнопки на приложение в чате нет)", async () => {
    claudeReply = reply(item({ title: "Позвонить маме", date: "2026-12-11", times: ["10:00"] }));
    await dm(ANNA, "в пятницу в 10 позвонить маме");
    expect(shown().reply_markup.inline_keyboard.flat().some((b: any) => b.web_app)).toBe(false);
    const draftId = (await env.DB.prepare(`SELECT MAX(id) AS id FROM drafts WHERE user_id = ?1`).bind(ANNA).first<{ id: number }>())!.id;
    const draft = (await call(ANNA, "GET", `/drafts/${draftId}`)).json;
    expect(draft.rule).toEqual({ type: "once", date: "2026-12-11", times: ["10:00"] });
    expect((await call(ANNA, "POST", "/reminders", { ...draft, title: "Позвонить маме вечером", draftId })).status).toBe(200);
    expect(last("editMessageText").text).toContain("Сохранено в приложении");
    expect((await call(ANNA, "GET", `/drafts/${draftId}`)).status).toBe(404);
  });

  it("список дел одним сообщением: черновик, убрать пункт, сохранить все", async () => {
    const day = { date: "2027-01-15", times: ["09:00"] };
    claudeReply = reply(item({ title: "Выставить бокалы", ...day }), item({ title: "Заказать на Bricklink", ...day }), item({ title: "Разобраться с финансами", ...day }), item({ title: "Старое", date: "2020-01-01", times: ["09:00"] }));
    await dm(ANNA, "15 января в 9: бокалы, bricklink, финансы, старое");
    const m = shown();
    // Расписание разное — у каждого пункта своё
    expect(m.text).toContain("Понял так — 4 напоминания:");
    expect(m.text).toContain("1. <b>Выставить бокалы</b> — 15 января");
    const rows = m.reply_markup.inline_keyboard;
    expect(rows[0][0].text).toBe("✅ Сохранить все (4)");
    expect(rows[1].map((b: any) => b.text)).toEqual(["✖️ 1", "✖️ 2", "✖️ 3", "✖️ 4"]);
    const draftId = rows[0][0].callback_data.split(":")[1];
    await press(ANNA, `r:${draftId}:1`);
    const edited = last("editMessageText");
    expect(edited.text).toContain("3 напоминания");
    expect(edited.text).not.toContain("Bricklink");
    expect(edited.reply_markup.inline_keyboard[0][0].text).toBe("✅ Сохранить все (3)");
    await press(ANNA, `c:${draftId}`);
    const done = shown().text as string;
    expect(done).toContain("Сохранено 2 из 3");
    expect(done).toContain("⚠️ <b>Старое</b>: это время уже прошло");
    expect(last("answerCallbackQuery").text).toBe("Сохранено 2 из 3");
    const titles = (await call(ANNA, "GET", "/reminders")).json.reminders.map((r: any) => r.title);
    expect(titles).toEqual(expect.arrayContaining(["Выставить бокалы", "Разобраться с финансами"]));
    expect(titles).not.toContain("Заказать на Bricklink");
  });

  it("ответ на уточнение разбирается вместе с исходным сообщением", async () => {
    claudeReply = unclear("Во сколько напомнить?");
    await dm(ANNA, "сегодня напомни выставить бокалы и отсканировать документы");
    expect(shown().text).toBe("Во сколько напомнить?");
    claudeReply = reply(item({ title: "Выставить бокалы", date: "2027-01-16", times: ["09:00"] }), item({ title: "Отсканировать документы", date: "2027-01-16", times: ["09:00"] }));
    await dm(ANNA, "в 9 утра");
    const prompt = claudeBody.messages[0].content as string;
    expect(prompt).toContain("Earlier message:\nсегодня напомни выставить бокалы");
    expect(prompt).toContain("The bot asked:\nВо сколько напомнить?");
    expect(prompt).toContain("Latest message (the answer):\nв 9 утра");
    // Расписание общее — оно в заголовке, а не у каждого пункта
    expect(shown().text).toContain("2 напоминания, 16 января");
    expect(shown().text).toContain("2. <b>Отсканировать документы</b>\n");
    // После удачного разбора бот уже ничего не помнит
    await dm(ANNA, "в 10 позвонить");
    expect(claudeBody.messages[0].content).not.toContain("Earlier message");
  });

  it("уточнение забывается через 15 минут", async () => {
    claudeReply = unclear("Во сколько?");
    await dm(ANNA, "купить хлеб");
    now += 16 * 60_000;
    vi.setSystemTime(now);
    await dm(ANNA, "в 9");
    expect(claudeBody.messages[0].content).not.toContain("Earlier message");
  });

  it("лимит фраз в день", async () => {
    await env.DB.prepare(`UPDATE users SET parse_count = 50 WHERE id = ?1`).bind(ANNA).run();
    const before = claudeCalls;
    await dm(ANNA, "завтра в 10 что-нибудь");
    expect(claudeCalls).toBe(before);
    expect(shown().text).toContain("лимит");
  });
});

describe("приложение", () => {
  it("категории: создать, привязать, удалить", async () => {
    const cat = (await call(ANNA, "POST", "/categories", { name: "Здоровье", color: "#46a758" })).json.id;
    const r = (await call(ANNA, "GET", `/reminders/${pills}`)).json;
    expect((await call(ANNA, "PUT", `/reminders/${pills}`, { ...r, categoryId: cat })).status).toBe(200);
    expect((await call(ANNA, "GET", `/reminders/${pills}`)).json.categoryId).toBe(cat);
    expect((await call(BORIS, "PUT", `/categories/${cat}`, { name: "Чужое" })).status).toBe(400);
    await call(ANNA, "DELETE", `/categories/${cat}`);
    expect((await call(ANNA, "GET", `/reminders/${pills}`)).json.categoryId).toBeNull();
  });

  it("календарь: прошлое из истории, будущее по правилам", async () => {
    const res = await call(ANNA, "GET", "/calendar?from=2026-12-07&to=2026-12-14");
    const pillsItems = res.json.items.filter((i: any) => i.reminderId === pills);
    expect(pillsItems.map((i: any) => i.state)).toEqual(["done", "missed", "missed", "active", "planned", "planned", "planned"]);
  });

  it("неверные данные отклоняются с понятной ошибкой", async () => {
    const res = await call(ANNA, "POST", "/reminders", { title: "X", rule: { type: "weekly", days: [], times: ["10:00"] } });
    expect(res.status).toBe(400);
    expect(res.json.error).toBe("Выберите дни недели");
    expect((await call(ANNA, "POST", "/reminders", { title: "X", rule: { type: "once", date: "2020-01-01", times: ["10:00"] } })).json.error).toBe("Это время уже прошло");
  });

  it("выключенное и удалённое напоминание не приходит", async () => {
    await call(ANNA, "PATCH", `/reminders/${pills}`, { enabled: false });
    sent = [];
    await run(msk("09:00", "2026-12-11"));
    expect(of("sendMessage").filter((m) => m.params.text.includes("Таблетки"))).toHaveLength(0);
    await call(ANNA, "PATCH", `/reminders/${pills}`, { enabled: true });
    await call(ANNA, "DELETE", `/reminders/${pills}`);
    await run(msk("09:00", "2026-12-12"));
    expect(of("sendMessage").filter((m) => m.params.text.includes("Таблетки"))).toHaveLength(0);
    expect((await call(ANNA, "GET", `/reminders/${pills}`)).status).toBe(404);
  });

  it("смена пояса сдвигает напоминания", async () => {
    const id = (await call(ANNA, "POST", "/reminders", { title: "Вода", rule: { type: "daily", times: ["20:00"] } })).json.id;
    await call(ANNA, "PUT", "/me/tz", { tz: "Europe/Berlin" });
    expect((await call(ANNA, "GET", `/reminders/${id}`)).json.nextAt).toBe(Date.parse("2026-12-12T20:00:00+01:00"));
  });

  it("без входа через Telegram — 401", async () => {
    const res = await app.request("/api/me", {}, env);
    expect(res.status).toBe(401);
  });
});

describe("бот", () => {
  it("«Дела на сегодня» показывает план на сегодня", async () => {
    await dm(ANNA, "📋 Дела на сегодня");
    expect(shown().text).toContain("Вода");
  });

  it("заблокировавшему бота не пишем", async () => {
    blockedUsers.add(BORIS);
    await call(BORIS, "PUT", "/me/tz", { tz: "Europe/Moscow" });
    await call(BORIS, "POST", "/reminders", { title: "Б", rule: { type: "daily", times: ["10:00"] } });
    await run(msk("10:00", "2026-12-13"));
    const user = await env.DB.prepare(`SELECT blocked FROM users WHERE id = ?1`).bind(BORIS).first<{ blocked: number }>();
    expect(user?.blocked).toBe(1);
    sent = [];
    await run(msk("10:00", "2026-12-14"));
    expect(of("sendMessage").filter((m) => m.params.chat_id === BORIS)).toHaveLength(0);
  });
});

describe("похвала", () => {
  let reminderId = 0;
  const fire = async (day: string) => {
    await run(msk("07:00", day));
    const m = of("sendMessage").filter((x) => x.params.chat_id === VERA).at(-1)!.params;
    return Number(m.reply_markup.inline_keyboard[0][0].callback_data.split(":")[1]);
  };
  const lastEdit = () => of("editMessageText").filter((x) => x.params.chat_id === VERA).at(-1)?.params.text as string | undefined;

  it("по умолчанию «иногда» и тёплый тон; настройки сохраняются", async () => {
    await call(VERA, "PUT", "/me/tz", { tz: "Europe/Moscow" });
    expect((await call(VERA, "GET", "/me")).json.praise).toEqual({ mode: "sometimes", tone: "warm" });
    expect((await call(VERA, "PUT", "/me/praise", { mode: "always", tone: "calm" })).status).toBe(200);
    expect((await call(VERA, "GET", "/me")).json.praise).toEqual({ mode: "always", tone: "calm" });
    expect((await call(VERA, "PUT", "/me/praise", { mode: "loud", tone: "calm" })).status).toBe(400);
    expect((await call(VERA, "PUT", "/me/praise", { mode: "always", tone: "sweet" })).status).toBe(400);
  });

  it("«Сделано» дописывает в сообщение похвалу от Claude с учётом дела и тона", async () => {
    reminderId = (await call(VERA, "POST", "/reminders", { title: "Зарядка", rule: { type: "daily", times: ["07:00"] } })).json.id;
    const occ = await fire("2026-12-15");
    claudeReply = "«Утро началось с движения. Хороший старт.»";
    const calls = claudeCalls;
    await press(VERA, `d:${occ}`);
    expect(claudeCalls).toBe(calls + 1);
    expect(claudeBody.model).toBe("claude-haiku-5-5");
    expect(claudeBody.messages[0].content).toContain("<task>Зарядка</task>");
    expect(claudeBody.messages[0].content).toContain("calm");
    // Напоминание убрано, похвала — над списком в экране
    expect(lastEdit()).toMatch(/^✅ Зарядка\n<i>Утро началось с движения\. Хороший старт\.<\/i>\n\n<b>Сегодня<\/b>/);
  });

  it("на второй день подряд модель знает про серию", async () => {
    const occ = await fire("2026-12-16");
    claudeReply = "Второй день подряд.";
    await press(VERA, `d:${occ}`);
    expect(claudeBody.messages[0].content).toContain("Streak for this task: 2");
  });

  it("если Claude не отвечает — готовая фраза нужного тона", async () => {
    const occ = await fire("2026-12-17");
    claudeDown = true;
    await press(VERA, `d:${occ}`);
    claudeDown = false;
    const praise = /^✅ Зарядка\n<i>(.*?)<\/i>/.exec(lastEdit()!)![1];
    expect(TEMPLATES.calm).toContain(praise);
  });

  it("выключенная похвала не зовёт Claude и не трогает сообщение второй раз", async () => {
    await call(VERA, "PUT", "/me/praise", { mode: "off", tone: "calm" });
    const occ = await fire("2026-12-18");
    const calls = claudeCalls;
    sent = [];
    await press(VERA, `d:${occ}`);
    expect(claudeCalls).toBe(calls);
    expect(of("editMessageText").some((e) => e.params.text.startsWith("✅ Зарядка"))).toBe(false);
  });

  it("режим «иногда»: случайно, но не реже раза в четыре", () => {
    expect(shouldPraise("sometimes", 0, 0.1)).toBe(true);
    expect(shouldPraise("sometimes", 0, 0.9)).toBe(false);
    expect(shouldPraise("sometimes", 2, 0.9)).toBe(false);
    expect(shouldPraise("sometimes", 3, 0.9)).toBe(true);
    expect(shouldPraise("always", 0, 0.9)).toBe(true);
    expect(shouldPraise("off", 5, 0)).toBe(false);
  });

  it("ответ модели чистится от кавычек и переносов, слишком длинный отбрасывается", () => {
    expect(cleanPraise(" «Готово.\nДальше — легче.» ")).toBe("Готово. Дальше — легче.");
    expect(cleanPraise("")).toBeNull();
    expect(cleanPraise("а".repeat(300))).toBeNull();
  });

  it("в готовых фразах нет глаголов прошедшего времени про пользователя", () => {
    for (const phrase of Object.values(TEMPLATES).flat()) expect(phrase).not.toMatch(/(ал|ала|ил|ила|ов|ова)(?![а-яё])/iu);
  });
});

describe("замеры", () => {
  let mail = 0;
  let steps = 0;
  let measureOcc = 0;
  const toGleb = () => of("sendMessage").filter((x) => x.params.chat_id === GLEB);
  const lastToGleb = () => toGleb().at(-1)!.params;

  it("/measure без показателей предлагает их завести", async () => {
    await call(GLEB, "PUT", "/me/tz", { tz: "Europe/Moscow" });
    await call(GLEB, "PUT", "/me/praise", { mode: "off", tone: "warm" });
    await dm(GLEB, "/measure");
    expect(lastToGleb().text).toContain("нет ни одного показателя");
  });

  it("первый показатель заводит еженедельное напоминание о замере — один раз", async () => {
    mail = (await call(GLEB, "POST", "/metrics", { name: "Письма", unit: "писем", howto: "Почта → Все", color: "#0090ff", goal: 15000 })).json.id;
    steps = (await call(GLEB, "POST", "/metrics", { name: "Шаги", better: "more" })).json.id;
    const list = (await call(GLEB, "GET", "/reminders")).json.reminders;
    expect(list.filter((r: any) => r.title === "Замер показателей")).toHaveLength(1);
    expect(list[0].ruleText).toBe("По вс в 11:00");
    expect((await call(GLEB, "POST", "/metrics", { name: "" })).status).toBe(400);
  });

  it("замер из приложения: за прошлый день, повтор заменяет, будущее нельзя", async () => {
    expect((await call(GLEB, "POST", "/measurements", { day: "2026-11-15", values: { [mail]: 20000, [steps]: "4 000" } })).json.saved).toBe(2);
    expect((await call(GLEB, "POST", "/measurements", { day: "2026-11-15", values: { [mail]: 19800 } })).status).toBe(200);
    expect((await call(GLEB, "POST", "/measurements", { day: "2027-01-01", values: { [mail]: 1 } })).status).toBe(400);
    expect((await call(GLEB, "POST", "/measurements", { day: "2026-11-16", values: { [mail]: "много" } })).status).toBe(400);
    const data = (await call(GLEB, "GET", "/metrics")).json;
    expect(data.points.filter((p: any) => p.metricId === mail)).toEqual([expect.objectContaining({ day: "2026-11-15", value: 19800 })]);
    // Чужой показатель не трогаем
    expect((await call(ANNA, "POST", "/measurements", { day: "2026-11-15", values: { [mail]: 1 } })).status).toBe(400);
  });

  it("в воскресенье приходит напоминание с кнопкой ввода в чате", async () => {
    await run(msk("11:00", "2026-12-20"));
    const m = lastToGleb();
    expect(m.text).toContain("Замер показателей");
    const buttons = m.reply_markup.inline_keyboard.flat();
    expect(buttons.map((b: any) => b.text)).toEqual(["📝 Ввести в чате", "⏰ Отложить", "✖️ Закрыть"]);
    measureOcc = Number(buttons[0].callback_data.split(":")[1]);
  });

  it("ввод в чате по одному: подсказка, проверка числа, итог и «Сделано»", async () => {
    const occ = measureOcc;
    await press(GLEB, `m:${occ}`);
    expect(lastToGleb().text).toContain("Письма");
    expect(lastToGleb().text).toContain("Где посмотреть: Почта → Все");
    expect(lastToGleb().text).toContain("В прошлый раз: 19");
    await dm(GLEB, "много");
    expect(lastToGleb().text).toContain("не похоже на число");
    await dm(GLEB, "18 500");
    expect(lastToGleb().text).toContain("Шаги");
    await dm(GLEB, "6000,5");
    const summary = lastToGleb().text as string;
    expect(summary).toContain("Замер записан");
    expect(summary).toContain("🟢 <b>Письма</b>: 18");
    expect(summary).toContain("🟢 <b>Шаги</b>: 6");
    expect(summary).toContain("Идёт в нужную сторону: 2 из 2");
    const st = await env.DB.prepare(`SELECT state FROM occurrences WHERE id = ?1`).bind(occ).first<{ state: string }>();
    expect(st?.state).toBe("done");
    // Сессия закончилась — обычный текст снова идёт в разбор фраз
    claudeReply = unclear("Когда напомнить?");
    await dm(GLEB, "123");
    expect(lastShownTo(GLEB).text).toContain("Когда сделать?");
  });

  it("/measure в любой момент; «Пропустить» и «Закончить»", async () => {
    await dm(GLEB, "/measure");
    await press(GLEB, "mk");
    expect(lastToGleb().text).toContain("Шаги");
    await press(GLEB, "mf");
    expect(lastToGleb().text).toContain("ничего не записываю");
  });

  it("удалённый показатель пропадает из графиков", async () => {
    await call(GLEB, "DELETE", `/metrics/${steps}`);
    const data = (await call(GLEB, "GET", "/metrics")).json;
    expect(data.metrics.map((m: any) => m.name)).toEqual(["Письма"]);
    expect(data.points.every((p: any) => p.metricId === mail)).toBe(true);
  });

  it("список команд уходит в Telegram один раз", async () => {
    sent = [];
    await syncCommands(env);
    await syncCommands(env);
    expect(of("setMyCommands")).toHaveLength(1);
    expect(of("setMyCommands")[0].params.commands.map((c: any) => c.command)).toContain("measure");
  });
});

describe("команды", () => {
  const DAY = "2026-12-21";
  let team = 0;
  let code = "";
  let secret = 0;
  let run1 = 0;
  let cat = 0;
  const to = (uid: number) => of("sendMessage").filter((x) => x.params.chat_id === uid);
  const feedOf = async (uid: number) => (await call(uid, "GET", `/teams/${team}/feed`)).json.items as any[];

  /** Разовое дело на время hhmm: приходит напоминание, человек жмёт «Сделано». Возвращает id события. */
  async function doneTask(uid: number, title: string, hhmm: string, categoryId: number | null = null, shown = true) {
    const rid = (await call(uid, "POST", "/reminders", { title, categoryId, rule: { type: "once", date: DAY, times: [hhmm] } })).json.id;
    // Новые дела скрыты; для проверок ленты по умолчанию открываем «✅ Дело сделано» (как кнопкой в карточке)
    if (shown) await env.DB.prepare(`UPDATE reminders SET share_hide = 0, share_cat = 0, share_title = 0 WHERE id = ?1`).bind(rid).run();
    await run(msk(hhmm, DAY));
    const m = to(uid).at(-1)!.params;
    await press(uid, m.reply_markup.inline_keyboard.flat().find((b: any) => b.text === "✅ Сделано").callback_data);
    return (await env.DB.prepare(`SELECT MAX(id) AS id FROM events WHERE user_id = ?1 AND type = 'done'`).bind(uid).first<{ id: number }>())!.id;
  }

  it("создатель заводит команду и получает ссылку-приглашение", async () => {
    for (const u of [DASHA, EGOR, ZHENYA]) {
      await call(u, "PUT", "/me/tz", { tz: "Europe/Moscow" });
      await call(u, "PUT", "/me/praise", { mode: "off", tone: "warm" });
    }
    // Дело до создания команды — его не увидит никто, даже позже вступившие
    secret = await doneTask(DASHA, "Тайное дело", "08:30");
    now = msk("08:45", DAY);
    vi.setSystemTime(now);
    expect((await call(DASHA, "POST", "/teams", { name: "  " })).status).toBe(400);
    team = (await call(DASHA, "POST", "/teams", { name: "Бег по утрам" })).json.id;
    const t = (await call(DASHA, "GET", `/teams/${team}`)).json;
    expect(t.isOwner).toBe(true);
    expect(t.link).toMatch(/^https:\/\/t\.me\/test_bot\?start=team_[A-Za-z0-9]{10}$/);
    code = t.link.split("team_")[1];
  });

  it("вступление по ссылке: приглашение с пояснением приватности, повторно — «уже в команде»", async () => {
    await dm(EGOR, `/start team_${code}`);
    const inv = to(EGOR).at(-1)!.params;
    expect(inv.text).toContain("Бег по утрам");
    expect(inv.text).toContain("участников: 1");
    expect(inv.text).toContain("Новые дела команда не видит");
    await press(EGOR, `tj:${code}`);
    expect(last("editMessageText").text).toContain("Вы в команде");
    expect((await call(EGOR, "GET", "/teams")).json.teams).toEqual([{ id: team, name: "Бег по утрам", isOwner: false, members: 2 }]);
    await press(EGOR, `tj:${code}`);
    expect(last("editMessageText").text).toContain("уже в команде");
    // Посторонний не видит команду
    expect((await call(ZHENYA, "GET", `/teams/${team}`)).status).toBe(400);
  });

  it("новое дело скрыто от команды, пока его не откроют в карточке; история до вступления скрыта", async () => {
    run1 = await doneTask(DASHA, "Пробежка", "10:00", null, false);
    expect(await feedOf(EGOR)).toEqual([]);
    const rid = await reminderIdByTitle(DASHA, "Пробежка");
    sent = [];
    await press(DASHA, `V:${rid}:0`, 700);
    const card = shown();
    expect(card.text).toContain("👥 Не показывается в ленте команды");
    expect(card.reply_markup.inline_keyboard.flat().map((b: any) => b.text)).toContain("👥 Команде: не показывать");
    await press(DASHA, `K:${cardId(card)}:vs`);
    expect(last("editMessageText").text).toContain("Команда увидит: «✅ Дело сделано»");
    const items = await feedOf(EGOR);
    expect(items.map((i) => i.id)).toEqual([run1]);
    expect(items[0]).toMatchObject({ author: { id: DASHA, name: "U15" }, title: null, category: null, own: false });
    // Своё видно так же, как его видят другие
    expect((await feedOf(DASHA))[0]).toMatchObject({ id: run1, own: true, title: null });
  });

  it("у категорий нет своей видимости — только у дел", async () => {
    cat = (await call(DASHA, "POST", "/categories", { name: "Здоровье", color: "#30a46c" })).json.id;
    expect((await call(DASHA, "GET", "/me")).json.categories[0].share).toBeUndefined();
    const ex = await doneTask(DASHA, "Зарядка", "11:00", cat);
    expect((await feedOf(EGOR))[0]).toMatchObject({ id: ex, title: null, category: null });
    // Фильтр по человеку
    expect((await call(EGOR, "GET", `/teams/${team}/feed?author=${EGOR}`)).json.items).toEqual([]);
  });

  it("видимость дела: кнопка в карточке переключает варианты по кругу", async () => {
    const rid = await reminderIdByTitle(DASHA, "Зарядка");
    sent = [];
    await press(DASHA, `V:${rid}:0`, 800);
    const card = shown();
    expect(card.text).toContain("Команда увидит: «✅ Дело сделано»");
    expect(card.text).not.toContain("Как у");
    const cid = cardId(card);
    const button = () => last("editMessageText").reply_markup.inline_keyboard.flat().find((b: any) => b.callback_data === `K:${cid}:vs`).text;
    expect(card.reply_markup.inline_keyboard.flat().map((b: any) => b.text)).toContain("👥 Команде: ✅ Дело сделано");

    // → с категорией
    await press(DASHA, `K:${cid}:vs`);
    expect(button()).toBe("👥 Команде: ✅ Здоровье");
    expect(last("editMessageText").text).toContain("«✅ Дело сделано в категории 🔴 Здоровье»");
    expect((await feedOf(EGOR))[0]).toMatchObject({ title: null, category: { name: "Здоровье" } });

    // → с названием и категорией
    await press(DASHA, `K:${cid}:vs`);
    expect(last("editMessageText").text).toContain("«✅ Зарядка сделано в категории 🔴 Здоровье»");
    expect(button()).toBe("👥 Команде: ✅ Зарядка · Здоровье");
    expect((await feedOf(EGOR))[0]).toMatchObject({ title: "Зарядка", category: { name: "Здоровье" } });

    // → не показывать: из ленты пропадает и прошлая запись
    await press(DASHA, `K:${cid}:vs`);
    expect(last("answerCallbackQuery").text).toBe("Команда не увидит это дело");
    expect(button()).toBe("👥 Команде: не показывать");
    expect(last("editMessageText").text).toContain("👥 Не показывается в ленте команды");
    expect((await feedOf(EGOR)).map((i) => i.id)).toEqual([run1]);
  });

  it("в самом напоминании видно и можно переключить, что увидит команда; без команды — ничего лишнего", async () => {
    await call(DASHA, "POST", "/reminders", { title: "Стирка", rule: { type: "once", date: DAY, times: ["12:00"] } });
    await call(ZHENYA, "POST", "/reminders", { title: "Стирка", rule: { type: "once", date: DAY, times: ["12:00"] } });
    sent = [];
    await run(msk("12:00", DAY));
    const m = to(DASHA).at(-1)!.params;
    const msgId = 1;
    expect(m.text).toContain("👥 Не показывается в ленте команды");
    expect(m.reply_markup.inline_keyboard.map((r: any[]) => r.map((b) => b.text))).toEqual([["👥 Команде: не показывать"], ["✅ Сделано", "⏰ Отложить"], ["✖️ Закрыть"]]);
    // Не в команде — ни строки, ни кнопки
    const z = to(ZHENYA).at(-1)!.params;
    expect(z.text).not.toContain("👥");
    expect(z.reply_markup.inline_keyboard).toEqual([[{ text: "✅ Сделано", callback_data: expect.stringMatching(/^d:/) }, { text: "⏰ Отложить", callback_data: expect.stringMatching(/^s:/) }], [{ text: "✖️ Закрыть", callback_data: expect.stringMatching(/^q:/) }]]);

    const w = m.reply_markup.inline_keyboard[0][0].callback_data;
    await press(DASHA, w, msgId);
    expect(last("answerCallbackQuery").text).toBe("Команда увидит: «✅ Дело сделано»");
    let edit = last("editMessageText");
    expect(edit.text).toContain("👥 Команда увидит: «✅ Дело сделано»");
    expect(edit.reply_markup.inline_keyboard[0][0].text).toBe("👥 Команде: ✅ Дело сделано");
    await press(DASHA, w, msgId);
    expect(last("editMessageText").reply_markup.inline_keyboard[0][0].text).toBe("👥 Команде: ✅ Стирка");

    // Отметили — в сообщении видно, с какой видимостью дело ушло в ленту
    await press(DASHA, edit.reply_markup.inline_keyboard[1][0].callback_data, msgId);
    expect(last("answerCallbackQuery").text).toContain("👥 Команда видит: «✅ Стирка сделано»");
    expect((await feedOf(EGOR))[0].title).toBe("Стирка");
    // После отметки переключать в напоминании уже нельзя — только в карточке
    await press(DASHA, w, msgId);
    expect(last("answerCallbackQuery").text).toContain("в карточке дела");
    await env.DB.prepare(`UPDATE reminders SET share_hide = 1 WHERE id = ?1`).bind(await reminderIdByTitle(DASHA, "Стирка")).run();
  });

  it("реакции: переключаются, только из набора, не на свои и не на невидимое", async () => {
    expect((await call(EGOR, "POST", `/feed/${run1}/react`, { emoji: "👏" })).json.on).toBe(true);
    expect((await feedOf(DASHA))[0].reactions).toEqual([{ emoji: "👏", count: 1, mine: false }]);
    expect((await feedOf(EGOR))[0].reactions).toEqual([{ emoji: "👏", count: 1, mine: true }]);
    expect((await call(EGOR, "POST", `/feed/${run1}/react`, { emoji: "👏" })).json.on).toBe(false);
    expect((await feedOf(EGOR))[0].reactions).toEqual([]);
    expect((await call(EGOR, "POST", `/feed/${run1}/react`, { emoji: "👎" })).status).toBe(400);
    expect((await call(DASHA, "POST", `/feed/${run1}/react`, { emoji: "👏" })).status).toBe(400);
    expect((await call(ZHENYA, "POST", `/feed/${run1}/react`, { emoji: "👏" })).status).toBe(400);
    expect((await call(EGOR, "POST", `/feed/${secret}/react`, { emoji: "👏" })).status).toBe(400);
  });

  it("по умолчанию реакции приходят сводкой в 20:00, один раз", async () => {
    sent = [];
    await call(EGOR, "POST", `/feed/${run1}/react`, { emoji: "👏" });
    await call(EGOR, "POST", `/feed/${run1}/react`, { emoji: "❤️" });
    expect(to(DASHA)).toHaveLength(0);
    await sendDigests(env, msk("19:59", DAY));
    expect(to(DASHA)).toHaveLength(0);
    await sendDigests(env, msk("20:00", DAY));
    expect(to(DASHA)).toHaveLength(1);
    expect(to(DASHA)[0].params.text).toContain("👏 1 · ❤️ 1");
    expect(to(DASHA)[0].params.text).toContain("От: U16");
    await sendDigests(env, msk("20:05", DAY));
    expect(to(DASHA)).toHaveLength(1);
  });

  it("режим «сразу»: сообщение автору с названием его дела", async () => {
    sent = [];
    await call(DASHA, "PUT", "/me/react-notify", { mode: "now" });
    await call(EGOR, "POST", `/feed/${run1}/react`, { emoji: "💪" });
    expect(to(DASHA).at(-1)!.params.text).toBe("💪 U16 — за «Пробежка»");
    expect((await call(DASHA, "PUT", "/me/react-notify", { mode: "loud" })).status).toBe(400);
  });

  it("новую ссылку делает только создатель, старая перестаёт работать", async () => {
    expect((await call(EGOR, "POST", `/teams/${team}/invite`)).status).toBe(400);
    const fresh = (await call(DASHA, "POST", `/teams/${team}/invite`)).json.link.split("team_")[1];
    await dm(ZHENYA, `/start team_${code}`);
    expect(to(ZHENYA).at(-1)!.params.text).toContain("больше не действует");
    code = fresh;
    await dm(ZHENYA, `/start team_${code}`);
    await press(ZHENYA, `tj:${code}`);
    expect((await call(ZHENYA, "GET", `/teams/${team}`)).json.members.map((m: any) => m.id)).toEqual([DASHA, EGOR, ZHENYA]);
  });

  it("удалить участника может только создатель; ушёл создатель — команда переходит дальше; ушли все — команды нет", async () => {
    expect((await call(EGOR, "DELETE", `/teams/${team}/members/${ZHENYA}`)).status).toBe(400);
    expect((await call(EGOR, "PUT", `/teams/${team}`, { name: "Моя" })).status).toBe(400);
    await call(DASHA, "DELETE", `/teams/${team}/members/${ZHENYA}`);
    expect((await call(ZHENYA, "GET", `/teams/${team}`)).status).toBe(400);
    expect((await call(ZHENYA, "POST", `/feed/${run1}/react`, { emoji: "🔥" })).status).toBe(400);
    await call(DASHA, "DELETE", `/teams/${team}/members/${DASHA}`);
    const t = (await call(EGOR, "GET", `/teams/${team}`)).json;
    expect(t.isOwner).toBe(true);
    expect(t.members.map((m: any) => m.id)).toEqual([EGOR]);
    // Дела ушедшей больше не видны
    expect(await feedOf(EGOR)).toEqual([]);
    await call(EGOR, "DELETE", `/teams/${team}/members/${EGOR}`);
    expect((await call(EGOR, "GET", "/teams")).json.teams).toEqual([]);
    await dm(ZHENYA, `/start team_${code}`);
    expect(to(ZHENYA).at(-1)!.params.text).toContain("больше не действует");
  });

  it("лимиты: 20 команд на человека и 100 участников в команде", async () => {
    let id = 0;
    for (let i = 0; i < 20; i++) id = (await call(ILYA, "POST", "/teams", { name: `Команда ${i}` })).json.id;
    expect((await call(ILYA, "POST", "/teams", { name: "Лишняя" })).status).toBe(400);
    const t = (await call(ILYA, "GET", `/teams/${id}`)).json;
    const stmts = [];
    for (let u = 1000; u < 1099; u++) {
      stmts.push(env.DB.prepare(`INSERT INTO users (id, first_name, created_at) VALUES (?1, 'X', 0)`).bind(u));
      stmts.push(env.DB.prepare(`INSERT INTO team_members (team_id, user_id, joined_at) VALUES (?1, ?2, 0)`).bind(id, u));
    }
    await env.DB.batch(stmts);
    const c = t.link.split("team_")[1];
    await dm(ZHENYA, `/start team_${c}`);
    await press(ZHENYA, `tj:${c}`);
    expect(last("answerCallbackQuery").text).toContain("100");
  });
});

describe("чтение", () => {
  let anna = 0;
  let story = 0;
  const day = "2027-02-01";
  const toKira = () => of("sendMessage").filter((x) => x.params.chat_id === KIRA);
  const lastToKira = () => toKira().at(-1)!.params;
  const at = (hhmm: string) => {
    now = msk(hhmm, day);
    vi.setSystemTime(now);
  };

  it("книга из приложения: страница пишется в журнал, исправление назад снимает лишнее", async () => {
    at("10:00");
    await call(KIRA, "PUT", "/me/tz", { tz: "Europe/Moscow" });
    await call(KIRA, "PUT", "/me/praise", { mode: "off", tone: "warm" });
    anna = (await call(KIRA, "POST", "/books", { title: "Анна Каренина", author: "Л. Н. Толстой", firstPage: 5, lastPage: 798, pos: 228 })).json.id;
    expect((await call(KIRA, "POST", "/books", { title: "Пусто", lastPage: 0 })).status).toBe(400);
    const rems = (await call(KIRA, "GET", "/reminders")).json.reminders.filter((r: any) => r.title === "Почитать");
    expect(rems).toHaveLength(1);
    expect(rems[0].ruleText).toBe("Ежедневно в 21:00");

    expect((await call(KIRA, "POST", `/books/${anna}/position`, { page: 252 })).json.delta).toBe(24);
    expect((await call(KIRA, "POST", `/books/${anna}/position`, { page: 240 })).json.delta).toBe(-12);
    const data = (await call(KIRA, "GET", "/reading")).json;
    expect(data.today).toBe(day);
    expect(data.log).toEqual([{ bookId: anna, day, pages: 12 }]);
    expect(data.books[0]).toMatchObject({ pos: 240, status: "reading", startedDay: day });
    // Чужую книгу не трогаем
    expect((await call(ANNA, "POST", `/books/${anna}/position`, { page: 300 })).status).toBe(404);
  });

  it("в 21:00 приходит «Почитать»; страница в чате — прогресс, серия и «Сделано»", async () => {
    await run(msk("21:00", day));
    const m = lastToKira();
    expect(m.text).toContain("Почитать");
    const buttons = m.reply_markup.inline_keyboard.flat();
    expect(buttons.map((b: any) => b.text)).toEqual(["📖 Записать", "⏰ Отложить", "✖️ Закрыть"]);
    const occ = Number(buttons[0].callback_data.split(":")[1]);
    await press(KIRA, `p:${occ}`);
    expect(lastToKira().text).toContain("Анна Каренина");
    expect(lastToKira().text).toContain("На какой странице остановились?");
    expect(lastToKira().reply_markup.inline_keyboard[0].map((b: any) => b.text)).toEqual(["стр. 250", "стр. 260", "стр. 270"]);
    await dm(KIRA, "стр. 260");
    const text = lastToKira().text as string;
    expect(text).toContain("+20 стр.");
    expect(text).toContain("Сейчас стр. 260 из 798");
    expect(text).toContain("Сегодня: 32 из 10 стр. ✅");
    expect(text).toContain("дочитаете к");
    const st = await env.DB.prepare(`SELECT state FROM occurrences WHERE id = ?1`).bind(occ).first<{ state: string }>();
    expect(st?.state).toBe("done");
  });

  it("несколько книг: бот спрашивает какую; быстрые кнопки; дочитанная книга", async () => {
    story = (await call(KIRA, "POST", "/books", { title: "Рассказ", firstPage: 1, lastPage: 30 })).json.id;
    await dm(KIRA, "/read");
    expect(lastToKira().text).toBe("Какую книгу читали?");
    await press(KIRA, `rb:${story}:0`);
    expect(lastToKira().text).toContain("Текст начинается со стр. 1");
    await press(KIRA, `ra:${story}:20:0`);
    expect(lastToKira().text).toContain("+20 стр.");
    await dm(KIRA, "/read");
    await press(KIRA, `rb:${story}:0`);
    await dm(KIRA, "30");
    expect(lastToKira().text).toContain("Книга дочитана");
    expect(lastToKira().text).toContain("30 страниц");
    const data = (await call(KIRA, "GET", "/reading")).json;
    expect(data.books.find((b: any) => b.id === story)).toMatchObject({ status: "done", finishedDay: day });
    const ev = await env.DB.prepare(`SELECT COUNT(*) AS n FROM events WHERE user_id = ?1 AND type = 'book_done'`).bind(KIRA).first<{ n: number }>();
    expect(ev?.n).toBe(1);
  });

  it("не номер страницы — бот перестаёт ждать и разбирает фразу как обычно", async () => {
    await dm(KIRA, "/read");
    expect(lastToKira().text).toContain("Анна Каренина");
    const before = claudeCalls;
    claudeReply = unclear("Во сколько?");
    await dm(KIRA, "позвонить маме");
    expect(claudeCalls).toBe(before + 1);
    expect(lastShownTo(KIRA).text).toBe("Во сколько?");
  });

  it("чтение появляется в Замерах как показатель, который считается сам", async () => {
    const data = (await call(KIRA, "GET", "/metrics")).json;
    const reading = data.metrics.find((m: any) => m.auto);
    expect(reading).toMatchObject({ name: "Чтение", unit: "стр. за неделю", better: "more", goal: 70 });
    expect(data.points.filter((p: any) => p.metricId === reading.id).at(-1)).toMatchObject({ day, value: 62 });
    // Вносить его вручную нельзя
    expect((await call(KIRA, "POST", "/measurements", { day, values: { [reading.id]: 5 } })).status).toBe(400);
  });
});

describe("чат вместо приложения", () => {
  let pillsId = 0;
  const day = "2027-03-01";
  const toLena = () => sent.filter((x) => (x.method === "sendMessage" || x.method === "editMessageText") && x.params.chat_id === LENA);
  const lastToLena = () => toLena().at(-1)!.params;
  const confirmOf = () => lastToLena().reply_markup.inline_keyboard[0][0].callback_data as string;
  const rem = async (id: number) => (await call(LENA, "GET", `/reminders/${id}`)).json;

  it("«перенеси таблетки на 10»: бот показывает было/станет и меняет после подтверждения", async () => {
    now = msk("09:30", day);
    vi.setSystemTime(now);
    await call(LENA, "PUT", "/me/tz", { tz: "Europe/Moscow" });
    await call(LENA, "PUT", "/me/praise", { mode: "off", tone: "warm" });
    pillsId = (await call(LENA, "POST", "/reminders", { title: "Выпить таблетки", rule: { type: "daily", times: ["09:00"] } })).json.id;
    claudeReply = act({ action: "update", ids: [pillsId], items: [item({ type: "daily", every_days: 1, times: ["10:00"] })] });
    await dm(LENA, "перенеси таблетки на 10");
    expect(claudeBody.messages[0].content).toContain(`#${pillsId} «Выпить таблетки» — Ежедневно в 09:00`);
    const m = lastToLena();
    expect(m.text).toContain("Было: Ежедневно в 09:00");
    expect(m.text).toContain("Станет: <b>Ежедневно в 10:00</b>");
    expect(m.reply_markup.inline_keyboard[0].map((b: any) => b.text)).toEqual(["✅ Изменить", "✖️ Отмена"]);
    await press(LENA, confirmOf());
    // Подтверждение убрано, итог — над списком дня
    expect(shown().text).toMatch(/^✅ Изменено\n\n<b>Сегодня<\/b>/);
    expect((await rem(pillsId)).rule).toEqual({ type: "daily", every: 1, times: ["10:00"] });
    await press(LENA, `C:${pillsId}`);
    expect(lastToLena().text).toContain("Выпить таблетки");
    expect(lastToLena().reply_markup.inline_keyboard.flat().map((b: any) => b.text)).toContain("✖️ Закрыть");
  });

  it("чужие напоминания модель выбрать не может", async () => {
    claudeReply = act({ action: "delete", ids: [pills] });
    await dm(LENA, "удали таблетки Анны");
    expect(lastToLena().text).toContain("Не нашёл такого напоминания");
  });

  it("выключить, включить и удалить — с подтверждением; «Отмена» ничего не меняет", async () => {
    claudeReply = act({ action: "disable", ids: [pillsId] });
    await dm(LENA, "выключи таблетки");
    expect(lastToLena().text).toContain("Выключить?");
    await press(LENA, confirmOf());
    expect((await rem(pillsId)).enabled).toBe(false);
    claudeReply = act({ action: "enable", ids: [pillsId] });
    await dm(LENA, "включи таблетки");
    await press(LENA, confirmOf());
    expect((await rem(pillsId)).enabled).toBe(true);
    claudeReply = act({ action: "delete", ids: [pillsId] });
    await dm(LENA, "удали таблетки");
    const cancel = lastToLena().reply_markup.inline_keyboard[0][1].callback_data;
    await press(LENA, cancel);
    expect(last("answerCallbackQuery").text).toContain("Отменено");
    expect((await call(LENA, "GET", `/reminders/${pillsId}`)).status).toBe(200);
  });

  it("«что у меня завтра?» — план на день без подтверждения", async () => {
    claudeReply = act({ action: "agenda", date: "2027-03-02", agenda_days: 1 });
    await dm(LENA, "что у меня завтра?");
    const text = lastToLena().text as string;
    expect(text).toContain("<b>Завтра</b>");
    expect(text).toContain("10:00 Выпить таблетки");
  });

  it("книга словами и запись страницы словами", async () => {
    claudeReply = act({ action: "add_book", book_title: "Мастер и Маргарита", book_author: "М. Булгаков", last_page: 480 });
    await dm(LENA, "начал читать Мастера и Маргариту, 480 страниц");
    expect(lastToLena().text).toContain("Страницы 1–480 · читаю сейчас");
    await press(LENA, confirmOf());
    expect(last("editMessageText").text).toContain("Добавлено");
    const books = (await call(LENA, "GET", "/reading")).json.books;
    expect(books).toEqual([expect.objectContaining({ title: "Мастер и Маргарита", lastPage: 480, status: "reading" })]);
    claudeReply = act({ action: "read", page: 50 });
    await dm(LENA, "дочитал до 50");
    expect(lastToLena().text).toContain("+50 стр.");
    // Без числа страниц книгу не заводим, а спрашиваем
    claudeReply = act({ action: "add_book", book_title: "Идиот" });
    await dm(LENA, "хочу почитать Идиота");
    expect(lastToLena().text).toContain("Сколько страниц");
  });

  it("/list: карточка напоминания в том же экране, выключить и удалить кнопками", async () => {
    await dm(LENA, "/list");
    const m = lastToLena();
    expect(m.text).toContain("<b>Напоминания</b>");
    const btn = m.reply_markup.inline_keyboard.flat().find((b: any) => b.text === "Выпить таблетки");
    expect(btn.callback_data).toBe(`V:${pillsId}:0`);
    sent = [];
    await press(LENA, btn.callback_data, 700);
    const card = shown();
    expect(card.text).toContain("Ближайшее:");
    const cid = cardId(card);
    // Отмечать нечего — ряда «Сделано» нет, «Изменить» сразу под видимостью и оценкой
    expect(card.reply_markup.inline_keyboard.slice(0, 3).map((r: any[]) => r[0].text)).toEqual(["👥 Команде: не показывать", "15м", "✏️ Изменить"]);
    await press(LENA, `K:${cid}:em`);
    const edit = last("editMessageText");
    expect(edit.text).toContain("Что изменить?");
    expect(edit.reply_markup.inline_keyboard.map((r: any[]) => r.map((b) => b.text))).toEqual([
      ["✏️ Название", "🕐 Расписание"],
      ["🏷 Категория"],
      ["🔁 Настойчивый режим: выкл"],
      ["🔕 Не напоминать"],
      ["← Назад"],
    ]);
    await press(LENA, `K:${cid}:e`);
    expect(last("answerCallbackQuery").text).toBe("Не буду напоминать");
    const edits = of("editMessageText");
    expect(edits.some((e) => e.params.text.includes("🔕 Не напоминаю") && e.params.reply_markup.inline_keyboard.flat().some((b: any) => b.text === "🔔 Напоминать снова"))).toBe(true);
    // Подтверждение — на той же кнопке: карточка та же, «🗑 Удалить» стала «❗ Точно удалить?»
    await press(LENA, `K:${cid}:d`);
    const ask = last("editMessageText");
    expect(ask.text).toContain("<b>Выпить таблетки</b>");
    const askRows = ask.reply_markup.inline_keyboard.map((r: any[]) => r.map((b) => b.text));
    expect(askRows).toContainEqual(["✏️ Изменить", "❗ Точно удалить?"]);
    // Другая кнопка — подтверждение снимается
    await press(LENA, `K:${cid}:vs`);
    expect(last("editMessageText").reply_markup.inline_keyboard.map((r: any[]) => r.map((b) => b.text))).toContainEqual(["✏️ Изменить", "🗑 Удалить"]);
    await press(LENA, `K:${cid}:vs`);
    await press(LENA, `K:${cid}:vs`);
    await press(LENA, `K:${cid}:vs`);
    await press(LENA, `K:${cid}:d`);
    sent = [];
    await press(LENA, `K:${cid}:dy`);
    expect(last("answerCallbackQuery").text).toBe("Удалено");
    // Экран вернулся к списку — уже без удалённого
    expect(shown().text).toContain("<b>Напоминания</b>");
    expect(shown().text).toContain("<i>Выпить таблетки — удалено 🗑</i>");
    expect(listBody(shown().text)).not.toContain("Выпить таблетки");
    expect((await call(LENA, "GET", `/reminders/${pillsId}`)).status).toBe(404);
    // Чужую карточку не открыть
    await press(LENA, `V:${pills}:0`);
    expect(last("answerCallbackQuery").text).toBe("Этого напоминания больше нет");
  });

  it("/settings: похвала, цель чтения и реакции кнопками", async () => {
    await dm(LENA, "/settings");
    expect(lastToLena().text).toContain("<b>Настройки</b>");
    await press(LENA, "S:pm:always");
    await press(LENA, "S:pt:business");
    await press(LENA, "S:rg:5");
    await press(LENA, "S:rn:off");
    const me = (await call(LENA, "GET", "/me")).json;
    expect(me.praise).toEqual({ mode: "always", tone: "business" });
    const u = await env.DB.prepare(`SELECT reading_goal, react_notify FROM users WHERE id = ?1`).bind(LENA).first<any>();
    expect(u).toEqual({ reading_goal: 15, react_notify: "off" });
    expect(last("editMessageText").text).toContain("Цель чтения: <b>15 стр.</b>");
    await press(LENA, "S:tz");
    expect(lastToLena().text).toContain("часовой пояс");
  });
});

describe("кнопки в чате и обратная связь", () => {
  const raw = (userId: number, m: Record<string, unknown>) =>
    handleUpdate(env, { message: { message_id: ++msgSeq, chat: { id: userId, type: "private" }, from: { id: userId, first_name: `U${userId}`, username: "mira" }, ...m } }, now);

  beforeAll(async () => {
    now = msk("09:00", "2026-12-28");
    vi.setSystemTime(now);
    await dm(MIRA, "/start");
    await press(MIRA, "tz:Europe/Moscow");
    await dm(NIKO, "/start");
    await press(NIKO, "tz:Europe/Moscow");
    await env.DB.prepare(`UPDATE users SET kb_version = 0 WHERE id = ?1`).bind(NIKO).run();
  });

  it("после выбора пояса приходят нижние кнопки", async () => {
    await dm(LENA + 100, "/start");
    sent = [];
    await press(LENA + 100, "tz:Europe/Moscow");
    const kb = shown().reply_markup;
    expect(kb.keyboard.map((r: any[]) => r.map((b) => b.text))).toEqual([["📋 Дела на сегодня", "🗂 Бэклог"], ["🛒 Покупки", "💬 Обратная связь"]]);
    expect(kb.is_persistent).toBe(true);
    const u = await env.DB.prepare(`SELECT kb_version FROM users WHERE id = ?1`).bind(LENA + 100).first<{ kb_version: number }>();
    expect(u!.kb_version).toBe(KB_VERSION);
  });

  it("крон один раз рассылает кнопки тем, у кого их нет", async () => {
    sent = [];
    await rolloutKeyboard(env);
    const toNiko = of("sendMessage").filter((m) => m.params.chat_id === NIKO);
    expect(toNiko).toHaveLength(1);
    expect(toNiko[0].params.text).toContain("кнопки-вкладки");
    expect(of("sendMessage").filter((m) => m.params.chat_id === MIRA)).toHaveLength(0);
    sent = [];
    await rolloutKeyboard(env);
    expect(of("sendMessage").filter((m) => m.params.chat_id === NIKO)).toHaveLength(0);
  });

  it("кнопка меню — список команд (приложение только через /app), уходит один раз", async () => {
    sent = [];
    await syncMenuButton(env);
    await syncMenuButton(env);
    expect(of("setChatMenuButton")).toHaveLength(1);
    expect(of("setChatMenuButton")[0].params.menu_button).toEqual({ type: "commands" });
  });

  it("«Дела на сегодня» показывает план и не тратит лимит", async () => {
    const calls = claudeCalls;
    sent = [];
    await dm(MIRA, "📋 Дела на сегодня");
    expect(claudeCalls).toBe(calls);
    expect(shown().text).toContain("Сегодня");
    const kb = shown().reply_markup.inline_keyboard;
    // «Бэклог» — вкладкой внизу, под списком его нет; стрелки листают дни в том же сообщении
    expect(kb.at(-1).map((b: any) => b.text)).toEqual(["◀️ Вчера", "Завтра ▶️"]);
    const listId = msgSeq;
    sent = [];
    await press(MIRA, kb.at(-1)[1].callback_data, listId);
    expect(of("sendMessage")).toHaveLength(0);
    const tomorrow = last("editMessageText");
    expect(tomorrow.message_id).toBe(listId);
    expect(tomorrow.text).toMatch(/^<b>Завтра<\/b>/);
    expect(tomorrow.reply_markup.inline_keyboard.at(-1).map((b: any) => b.text)).toEqual(["◀️ Сегодня", expect.stringMatching(/^\d+ [а-я]+ ▶️$/)]);
    await press(MIRA, tomorrow.reply_markup.inline_keyboard.at(-1)[0].callback_data, listId);
    await press(MIRA, last("editMessageText").reply_markup.inline_keyboard.at(-1)[0].callback_data, listId);
    expect(last("editMessageText").text).toMatch(/^<b>Вчера<\/b>/);

    // Вкладка «Бэклог» внизу: сообщение человека убирается, экран меняется на месте
    sent = [];
    await dm(MIRA, "🗂 Бэклог");
    expect(of("deleteMessage").length).toBeGreaterThan(0);
    expect(shown().text).toContain("Бэклог");
    expect(JSON.stringify(shown().reply_markup)).not.toContain("Дела на сегодня");
  });

  it("обратная связь: подсказка, пересылка разработчику, ответ на альбом один раз", async () => {
    sent = [];
    await dm(MIRA, "💬 Обратная связь");
    expect(shown().text).toContain("голосовым");
    expect(shown().text).toContain("скриншоты");
    expect(shown().reply_markup.inline_keyboard[0][0].callback_data).toBe("fb:done");

    const calls = claudeCalls;
    sent = [];
    await raw(MIRA, { text: "хочу тёмную тему" });
    expect(claudeCalls).toBe(calls);
    const toAdmin = of("sendMessage").filter((m) => m.params.chat_id === 999);
    expect(toAdmin).toHaveLength(1);
    expect(toAdmin[0].params.text).toContain("@mira");
    expect(of("copyMessage")).toHaveLength(1);
    expect(of("copyMessage")[0].params).toMatchObject({ chat_id: 999, from_chat_id: MIRA });
    expect(shown().text).toContain("Передал");

    sent = [];
    await raw(MIRA, { voice: { file_id: "v1" } });
    await raw(MIRA, { photo: [{ file_id: "p1s" }, { file_id: "p1" }], media_group_id: "g1", caption: "вот тут" });
    await raw(MIRA, { photo: [{ file_id: "p2" }], media_group_id: "g1" });
    expect(of("copyMessage")).toHaveLength(3);
    // заголовок — только перед первым сообщением захода
    expect(of("sendMessage").filter((m) => m.params.chat_id === 999)).toHaveLength(0);
    // голосовое + альбом = два ответа
    expect(of("sendMessage").filter((m) => m.params.chat_id === MIRA)).toHaveLength(2);

    const rows = await env.DB.prepare(`SELECT kind, text, file_id FROM feedback WHERE user_id = ?1 ORDER BY id`).bind(MIRA).all<any>();
    expect(rows.results.map((r) => r.kind)).toEqual(["text", "voice", "photo", "photo"]);
    expect(rows.results[2]).toMatchObject({ file_id: "p1" });
    expect(isEncrypted(rows.results[2].text)).toBe(true);
    expect(await plain(MIRA, rows.results[2].text)).toBe("вот тут");
  });

  it("«Готово» закрывает режим, дальше снова напоминания", async () => {
    sent = [];
    await press(MIRA, "fb:done", 555);
    expect(last("editMessageText").text).toContain("закрыта");
    claudeReply = reply(item({ title: "Позвонить", date: "2026-12-29", times: ["10:00"] }));
    sent = [];
    await dm(MIRA, "завтра в 10 позвонить");
    expect(of("copyMessage")).toHaveLength(0);
    expect(shown().text).toContain("Позвонить");
  });

  it("режим закрывается сам через 30 минут тишины и при нажатии другой кнопки", async () => {
    await dm(MIRA, "💬 Обратная связь");
    now += 31 * 60_000;
    vi.setSystemTime(now);
    claudeReply = reply(item({ title: "Купить хлеб", date: "2026-12-28", times: ["18:00"] }));
    sent = [];
    await dm(MIRA, "в 18 купить хлеб");
    expect(of("copyMessage")).toHaveLength(0);

    await dm(MIRA, "💬 Обратная связь");
    sent = [];
    await dm(MIRA, "📋 Дела на сегодня");
    expect(of("copyMessage")).toHaveLength(0);
    expect(shown().text).toContain("Сегодня");
    const u = await env.DB.prepare(`SELECT feedback FROM users WHERE id = ?1`).bind(MIRA).first<{ feedback: string | null }>();
    expect(u!.feedback).toBeNull();
  });

  it("голосовое вне режима — подсказка про обратную связь", async () => {
    sent = [];
    await raw(MIRA, { voice: { file_id: "v2" } });
    expect(of("copyMessage")).toHaveLength(0);
    expect(shown().text).toContain("Обратная связь");
  });

  it("план на день — с кнопками дел; карточка меняет название, расписание и закрывается", async () => {
    now = msk("12:00", "2026-12-28");
    vi.setSystemTime(now);
    await call(MIRA, "POST", "/reminders", { title: "Купить хлеб", rule: { type: "once", date: "2026-12-28", times: ["18:00"] } });
    sent = [];
    await dm(MIRA, "📋 Дела на сегодня");
    const list = shown();
    // В тексте дела пронумерованы, под ним — кнопки-номера по 5 в ряд
    const n = list.text.match(/<b>(\d+)\.<\/b> [^\n]*18:00 Купить хлеб/)![1];
    const nums = list.reply_markup.inline_keyboard.slice(0, -1);
    expect(nums.every((r: any[]) => r.length <= 5 && r.every((b) => /^\d+$/.test(b.text)))).toBe(true);
    expect(list.text).toContain("Нажмите на номер дела");
    const btn = nums.flat().find((b: any) => b.text === n);
    expect(btn.callback_data).toMatch(/^O:\d+:\d+$/);
    const rid = Number(btn.callback_data.split(":")[2]);

    sent = [];
    await press(MIRA, btn.callback_data, 900);
    const card = shown();
    expect(card.text).toContain("<b>Купить хлеб</b>");
    expect(card.text).toContain("🏷 Без категории");
    expect(card.text).toContain("🔁 Настойчивый режим выключен");
    expect(card.text).toContain("👥 Не показывается в ленте команды");
    // заметки в чате нет; без категории — два варианта видимости
    const labels = card.reply_markup.inline_keyboard.flat().map((b: any) => b.text);
    expect(labels).not.toContain("📝 Заметка");
    const cid = cardId(card);
    // без категории круг короче: не показывать → дело сделано → с названием → не показывать
    const visText = () => last("editMessageText").reply_markup.inline_keyboard.flat().find((b: any) => b.callback_data === `K:${cid}:vs`).text;
    await press(MIRA, `K:${cid}:vs`);
    expect(visText()).toBe("👥 Команде: ✅ Дело сделано");
    await press(MIRA, `K:${cid}:vs`);
    expect(visText()).toBe("👥 Команде: ✅ Купить хлеб");
    expect(last("editMessageText").text).toContain("«✅ Купить хлеб сделано»");
    await press(MIRA, `K:${cid}:vs`);
    expect(visText()).toBe("👥 Команде: не показывать");

    // Новое название текстом: ответ убирается из чата, список обновляется, лимит не тратится
    await press(MIRA, `K:${cid}:t`);
    expect(last("editMessageText").text).toContain("Пришлите новое название");
    const calls = claudeCalls;
    sent = [];
    await dm(MIRA, "Купить батон");
    expect(claudeCalls).toBe(calls);
    expect(of("deleteMessage")).toHaveLength(1);
    expect(of("editMessageText").some((e) => e.params.text.includes("<b>Купить батон</b>"))).toBe(true);

    // Расписание словами — с подтверждением «Было → Станет»
    await press(MIRA, `K:${cid}:s`);
    claudeReply = reply(item({ title: "Купить батон", date: "2026-12-28", times: ["19:00"] }));
    await dm(MIRA, "в 19");
    expect(last("editMessageText").text).toContain("Станет:");
    await press(MIRA, `K:${cid}:sy`);
    expect(last("answerCallbackQuery").text).toBe("Расписание изменено");
    const r = await env.DB.prepare(`SELECT title, rule, nag_every FROM reminders WHERE id = ?1`).bind(rid).first<any>();
    expect(await plain(MIRA, r.title)).toBe("Купить батон");
    expect(JSON.parse(r.rule).times).toEqual(["19:00"]);

    // После правки карточка остаётся в окне «Изменить»
    expect(of("editMessageText").filter((e) => e.params.message_id !== 900).at(-1)!.params.text).toContain("Что изменить?");

    // Настойчивость одним нажатием — окно не закрывается; «← Назад» возвращает к карточке
    sent = [];
    await press(MIRA, `K:${cid}:p`);
    expect(of("editMessageText").some((e) => e.params.text.includes("🔁 Настойчиво: каждые") && e.params.text.includes("Что изменить?"))).toBe(true);
    await press(MIRA, `K:${cid}:v`);
    expect(last("editMessageText").reply_markup.inline_keyboard.flat().map((b: any) => b.text)).toContain("✏️ Изменить");

    // Пока карточка ждёт ввод, команда его отменяет и закрывает карточку под списком
    await press(MIRA, `K:${cid}:t`);
    const cardMsg = (await env.DB.prepare(`SELECT message_id FROM cards WHERE id = ?1`).bind(cid).first<{ message_id: number }>())!.message_id;
    sent = [];
    await dm(MIRA, "📋 Дела на сегодня");
    expect(of("deleteMessage").map((d) => d.params.message_id)).toContain(cardMsg);
    expect(await env.DB.prepare(`SELECT 1 FROM cards WHERE id = ?1`).bind(cid).first()).toBeNull();
    claudeReply = reply(item({ title: "Полить цветы", date: "2026-12-28", times: ["20:00"] }));
    await dm(MIRA, "в 20 полить цветы");
    expect(await plain(MIRA, (await env.DB.prepare(`SELECT title FROM reminders WHERE id = ?1`).bind(rid).first<any>()).title)).toBe("Купить батон");
  });

  it("прошедшее разовое дело можно править: категория и название сохраняются, новая прошедшая дата — нет", async () => {
    now = msk("12:00", "2026-12-28");
    vi.setSystemTime(now);
    const cat = (await call(NIKO, "POST", "/categories", { name: "Дом", color: "#30a46c" })).json.id;
    const rule = { type: "once", date: "2026-12-28", times: ["13:00"] };
    const id = (await call(NIKO, "POST", "/reminders", { title: "Вынести мусор", rule })).json.id;
    now = msk("15:00", "2026-12-28");
    vi.setSystemTime(now);
    const res = await call(NIKO, "PUT", `/reminders/${id}`, { title: "Вынести мусор и стекло", categoryId: cat, rule, enabled: true });
    expect(res.status).toBe(200);
    const r = await env.DB.prepare(`SELECT title, category_id, next_at FROM reminders WHERE id = ?1`).bind(id).first<any>();
    expect({ ...r, title: await plain(NIKO, r.title) }).toEqual({ title: "Вынести мусор и стекло", category_id: cat, next_at: null });
    const bad = await call(NIKO, "PUT", `/reminders/${id}`, { title: "x", categoryId: cat, rule: { ...rule, times: ["14:00"] }, enabled: true });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toContain("уже прошло");
    // В карточке выполненного разового дела паузы нет — ставить на паузу нечего
    sent = [];
    await press(NIKO, `V:${id}:0`, 940);
    const labels = shown().reply_markup.inline_keyboard.flat().map((b: any) => b.text);
    expect(labels).not.toContain("🔕 Не напоминать");
    // Дело и так было на один раз — «Больше не сработает» у разовых не пишем
    expect(shown().text).not.toContain("Больше не сработает");
  });

  it("категории в /settings: число задач, предупреждение и удаление — задачи остаются без категории", async () => {
    const cat = (await call(NIKO, "POST", "/categories", { name: "Спорт", color: "#e5484d" })).json.id;
    for (const title of ["Бег", "Растяжка"]) await call(NIKO, "POST", "/reminders", { title, categoryId: cat, rule: { type: "daily", every: 1, times: ["07:00"] } });
    expect((await call(NIKO, "GET", "/me")).json.categories.find((c: any) => c.id === cat).count).toBe(2);
    await dm(NIKO, "/settings");
    const settings = shown();
    expect(settings.reply_markup.inline_keyboard.flat().some((b: any) => b.callback_data === "G:l")).toBe(true);
    await press(NIKO, "G:l", 950);
    const listBtn = last("editMessageText").reply_markup.inline_keyboard.flat().find((b: any) => b.callback_data === `G:v:${cat}`);
    expect(listBtn.text).toContain("Спорт · 2");
    await press(NIKO, `G:d:${cat}`, 950);
    expect(last("editMessageText").text).toContain("2 напоминания");
    expect(last("editMessageText").text).toContain("останутся без категории");
    expect(last("editMessageText").reply_markup.inline_keyboard[0].map((b: any) => b.text)).toEqual(["❗ Точно удалить?", "← К категориям"]);
    await press(NIKO, `G:y:${cat}`, 950);
    expect(last("answerCallbackQuery").text).toBe("Категория «Спорт» удалена");
    for (const t of ["Бег", "Растяжка"]) {
      const r = await env.DB.prepare(`SELECT category_id FROM reminders WHERE id = ?1`).bind(await reminderIdByTitle(NIKO, t)).first<any>();
      expect(r.category_id).toBeNull();
    }
    expect(await env.DB.prepare(`SELECT 1 FROM categories WHERE id = ?1`).bind(cat).first()).toBeNull();
    await press(NIKO, "G:s", 950);
    expect(last("editMessageText").text).toContain("<b>Настройки</b>");
  });

  it("разработчик отвечает reply на отзыв, пользователь — reply на ответ", async () => {
    const ADMIN = 999;
    const fromAdmin = (m: Record<string, unknown>) =>
      handleUpdate(env, { message: { message_id: ++msgSeq, chat: { id: ADMIN, type: "private" }, from: { id: ADMIN, first_name: "Dev" }, ...m } }, now);
    const fromUser = (m: Record<string, unknown>) =>
      handleUpdate(env, { message: { message_id: ++msgSeq, chat: { id: MIRA, type: "private" }, from: { id: MIRA, first_name: `U${MIRA}` }, ...m } }, now);

    await dm(MIRA, "💬 Обратная связь");
    sent = [];
    await fromUser({ text: "кнопки мелкие" });
    const header = of("sendMessage").find((m) => m.params.chat_id === ADMIN)!;
    expect(header.params.text).toContain("Ответить");
    const headerId = (await env.DB.prepare(`SELECT header_msg, admin_msg, text FROM feedback WHERE user_id = ?1 AND direction = 'in' ORDER BY id DESC LIMIT 1`).bind(MIRA).first<any>())!;
    expect(await plain(MIRA, headerId.text)).toBe("кнопки мелкие");
    expect(headerId.header_msg).toBeTruthy();
    expect(headerId.admin_msg).toBeTruthy();
    await press(MIRA, "fb:done", 556);

    // reply на копию отзыва — ответ уходит пользователю, без разбора моделью
    const calls = claudeCalls;
    sent = [];
    await fromAdmin({ text: "Спасибо, увеличу!", reply_to_message: { message_id: headerId.admin_msg } });
    expect(claudeCalls).toBe(calls);
    const toUser = of("sendMessage").filter((m) => m.params.chat_id === MIRA);
    expect(toUser[0].params.text).toContain("Ответ разработчика");
    expect(of("copyMessage")[0].params).toMatchObject({ chat_id: MIRA, from_chat_id: ADMIN });
    expect(of("sendMessage").filter((m) => m.params.chat_id === ADMIN).at(-1)!.params.text).toContain("✅ Отправлено");

    // reply на строку «от кого» — тоже работает, голосовым
    sent = [];
    await fromAdmin({ voice: { file_id: "dv" }, reply_to_message: { message_id: headerId.header_msg } });
    expect(of("copyMessage")).toHaveLength(1);
    const out = await env.DB.prepare(`SELECT kind, user_msg, header_msg FROM feedback WHERE user_id = ?1 AND direction = 'out' ORDER BY id`).bind(MIRA).all<any>();
    expect(out.results.map((r) => r.kind)).toEqual(["text", "voice"]);

    // Пользователь отвечает reply на ответ — уходит разработчику, режим не включается
    sent = [];
    await fromUser({ text: "супер, жду", reply_to_message: { message_id: out.results[0].user_msg } });
    expect(of("copyMessage")[0].params).toMatchObject({ chat_id: ADMIN, from_chat_id: MIRA });
    expect(of("sendMessage").filter((m) => m.params.chat_id === MIRA).at(-1)!.params.text).toContain("Передал разработчику");
    expect((await env.DB.prepare(`SELECT feedback FROM users WHERE id = ?1`).bind(MIRA).first<any>()).feedback).toBeNull();

    // reply разработчика не на отзыв — обычная обработка
    claudeReply = reply(item({ title: "Созвон", date: "2026-12-29", times: ["11:00"] }));
    sent = [];
    await fromAdmin({ text: "завтра в 11 созвон", reply_to_message: { message_id: 12345 } });
    expect(of("copyMessage")).toHaveLength(0);
    expect(shown().text).toContain("Созвон");

    // Чужой человек не может «ответить» пользователю через reply
    sent = [];
    await handleUpdate(env, { message: { message_id: ++msgSeq, chat: { id: NIKO, type: "private" }, from: { id: NIKO, first_name: "U22" }, text: "привет", reply_to_message: { message_id: headerId.admin_msg } } }, now);
    expect(of("copyMessage")).toHaveLength(0);

    // Пользователь заблокировал бота — разработчик узнаёт
    blockedUsers.add(MIRA);
    sent = [];
    await fromAdmin({ text: "ещё вопрос", reply_to_message: { message_id: headerId.admin_msg } });
    expect(of("sendMessage").filter((m) => m.params.chat_id === ADMIN).at(-1)!.params.text).toContain("заблокировал");
    blockedUsers.delete(MIRA);
    await env.DB.prepare(`UPDATE users SET blocked = 0 WHERE id = ?1`).bind(MIRA).run();
  });
});

describe("шифрование и приватность", () => {
  it("новые названия в базе зашифрованы, а приложение видит их как обычно", async () => {
    const id = (await call(OLGA, "POST", "/reminders", { title: "Секретное дело", note: "заметка", rule: { type: "daily", every: 1, times: ["09:00"] } })).json.id;
    const raw = await env.DB.prepare(`SELECT title, note FROM reminders WHERE id = ?1`).bind(id).first<any>();
    expect(isEncrypted(raw.title)).toBe(true);
    expect(isEncrypted(raw.note)).toBe(true);
    expect(raw.title).not.toContain("Секрет");
    expect((await call(OLGA, "GET", `/reminders/${id}`)).json).toMatchObject({ title: "Секретное дело", note: "заметка" });
    // У другого пользователя свой ключ: чужим ключом не расшифровать
    await expect(dec(env, PAVEL, raw.title)).rejects.toThrow();
  });

  it("старые открытые записи читаются, а крон их шифрует", async () => {
    const t = Date.now();
    await env.DB.prepare(`INSERT INTO categories (user_id, name, color, created_at) VALUES (?1, 'Старая категория', '#e5484d', ?2)`).bind(OLGA, t).run();
    await env.DB.prepare(
      `INSERT INTO reminders (user_id, title, note, rule, enabled, created_at, updated_at) VALUES (?1, 'Старое дело', '', '{"type":"daily","every":1,"times":["10:00"]}', 1, ?2, ?2)`,
    )
      .bind(OLGA, t)
      .run();
    expect((await call(OLGA, "GET", "/reminders")).json.reminders.map((r: any) => r.title)).toContain("Старое дело");
    expect((await plainLeft(env)).reminders).toBeGreaterThan(0);
    while (await encryptBacklog(env)) {}
    expect(Object.values(await plainLeft(env)).every((n) => n === 0)).toBe(true);
    expect((await call(OLGA, "GET", "/reminders")).json.reminders.map((r: any) => r.title)).toContain("Старое дело");
    expect((await call(OLGA, "GET", "/me")).json.categories.map((c: any) => c.name)).toContain("Старая категория");
  });

  it("/privacy — краткая политика со ссылкой", async () => {
    await dm(OLGA, "/privacy");
    expect(shown().text).toContain("зашифрован");
    expect(shown().text).toContain("https://app.test/privacy/");
  });

  it("/delete_me удаляет все данные; команда переходит к другому участнику", async () => {
    await call(PAVEL, "POST", "/reminders", { title: "Дело Павла", rule: { type: "daily", every: 1, times: ["09:00"] } });
    await call(PAVEL, "POST", "/categories", { name: "Работа", color: "#e5484d" });
    await call(PAVEL, "POST", "/books", { title: "Книга", firstPage: 1, lastPage: 100, status: "reading" });
    const team = (await call(PAVEL, "POST", "/teams", { name: "Павел и Ольга" })).json.id;
    const code = (await call(PAVEL, "GET", `/teams/${team}`)).json.link.split("team_")[1];
    await dm(OLGA, `/start team_${code}`);
    await press(OLGA, `tj:${code}`);

    await dm(PAVEL, "В покупки: хлеб");
    await dm(PAVEL, "/delete_me");
    expect(shown().text).toContain("Удалить все ваши данные?");
    await press(PAVEL, "dm:n");
    expect((await env.DB.prepare(`SELECT COUNT(*) AS n FROM reminders WHERE user_id = ?1`).bind(PAVEL).first<any>()).n).toBe(2); // «Дело Павла» и «Почитать»

    await press(PAVEL, "dm:y");
    for (const table of ["reminders", "categories", "books", "team_members", "events", "drafts", "feedback", "shopping"]) {
      expect((await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?1`).bind(PAVEL).first<any>()).n).toBe(0);
    }
    expect(await env.DB.prepare(`SELECT 1 FROM users WHERE id = ?1`).bind(PAVEL).first()).toBeNull();
    const t = await env.DB.prepare(`SELECT owner_id, deleted_at FROM teams WHERE id = ?1`).bind(team).first<any>();
    expect(t).toEqual({ owner_id: OLGA, deleted_at: null });
    expect((await call(OLGA, "GET", `/teams/${team}`)).json.name).toBe("Павел и Ольга");
    expect(shown().reply_markup).toEqual({ remove_keyboard: true });
  });

  it("названия дел не попадают в логи", async () => {
    const logged: string[] = [];
    const spies = (["log", "info", "warn", "error"] as const).map((m) => vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(" "))));
    try {
      now = msk("08:00", "2027-01-05");
      vi.setSystemTime(now);
      await call(OLGA, "PUT", "/me/tz", { tz: "Europe/Moscow" });
      await call(OLGA, "POST", "/reminders", { title: "Тайный визит к врачу", rule: { type: "once", date: "2027-01-05", times: ["09:00"] } });
      await run(msk("09:00", "2027-01-05"));
      claudeDown = true;
      await dm(OLGA, "Тайный визит к врачу перенеси на 10");
      claudeDown = false;
    } finally {
      for (const s of spies) s.mockRestore();
    }
    expect(logged.some((l) => l.includes("Тайный визит"))).toBe(false);
  });

  it("смена ключа: записи старым ключом (и в раннем формате enc1) читаются и перешифровываются на новый", async () => {
    const OLD = env.ENCRYPTION_KEY!;
    const NEW = "bmV3LXRlc3Qta2V5LWZvci1yZW1pbmRlci1ib3QtMzItYnl0ZXMh";
    // Ранний формат enc1: тот же вывод ключа, но без отпечатка
    const raw = Uint8Array.from(atob(OLD), (c) => c.charCodeAt(0));
    const base = await crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveKey"]);
    const k = await crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt: new TextEncoder().encode("reminder-bot/v1"), info: new TextEncoder().encode(`owner:${OLGA}`) },
      base,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt"],
    );
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, k, new TextEncoder().encode("Дело в раннем формате")));
    const legacy = "enc1:" + btoa(String.fromCharCode(...iv, ...ct));
    await env.DB.prepare(
      `INSERT INTO reminders (user_id, title, note, rule, enabled, created_at, updated_at) VALUES (?1, ?2, '', '{"type":"daily","every":1,"times":["11:00"]}', 1, 0, 0)`,
    )
      .bind(OLGA, legacy)
      .run();
    const before = (await call(OLGA, "GET", "/reminders")).json.reminders.map((r: any) => r.title);
    expect(before).toContain("Дело в раннем формате");
    expect(before).toContain("Секретное дело");

    const saved = env;
    env = { ...env, ENCRYPTION_KEY: NEW, ENCRYPTION_KEY_V1: OLD };
    try {
      // Пока идёт перенос — читается всё
      expect((await call(OLGA, "GET", "/reminders")).json.reminders.map((r: any) => r.title)).toEqual(expect.arrayContaining(before));
      expect(Object.values(await plainLeft(env)).some((n) => n > 0)).toBe(true);
      while (await encryptBacklog(env)) {}
      expect(Object.values(await plainLeft(env)).every((n) => n === 0)).toBe(true);
      // Старый ключ больше не нужен
      env = { ...env, ENCRYPTION_KEY_V1: undefined };
      expect((await call(OLGA, "GET", "/reminders")).json.reminders.map((r: any) => r.title)).toEqual(expect.arrayContaining(before));
      expect((await call(OLGA, "GET", `/teams`)).status).toBe(200);
    } finally {
      // Возвращаем данные на ключ остальных тестов, чтобы крон дальше всё читал
      env = { ...saved, ENCRYPTION_KEY_V1: NEW };
      while (await encryptBacklog(env)) {}
      env = saved;
    }
  });
});

describe("дела без времени", () => {
  const QUINN = 31;
  const DAY = "2027-01-11"; // понедельник
  let washId: number;
  let washOcc: number;

  it("«сегодня постирать вещи» — дело на день без времени", async () => {
    now = msk("08:00", DAY);
    vi.setSystemTime(now);
    await dm(QUINN, "/start");
    await press(QUINN, "tz:Europe/Moscow");
    claudeReply = reply(item({ title: "Постирать вещи", date: DAY, all_day: true }));
    await dm(QUINN, "сегодня постирать вещи");
    expect(claudeBody.system).toContain("all-day task");
    const m = shown();
    expect(m.text).toContain("Постирать вещи");
    expect(m.text).toContain("11 января 2027, в течение дня");
    const draftId = m.reply_markup.inline_keyboard[0][0].callback_data.split(":")[1];
    await press(QUINN, `c:${draftId}`);
    expect(last("answerCallbackQuery").text).toBe("✅ Постирать вещи — сегодня, в течение дня");
    // Следом — список на сегодня, а не карточка и не приложение
    expect(shown().text).toContain("⚪ <b>1.</b> Постирать вещи");
    washId = await reminderIdByTitle(QUINN, "Постирать вещи");
  });

  it("в списке дня — отдельный блок «В течение дня» без времени, ещё до утреннего сообщения", async () => {
    await dm(QUINN, "📋 Дела на сегодня");
    const m = shown();
    expect(m.text).toContain("\n\n<b>В течение дня</b>\n⚪");
    expect(m.text).not.toMatch(/\d\d:\d\d Постирать/);
    expect(m.text).toContain("⚪ <b>1.</b> Постирать вещи");
    expect(m.reply_markup.inline_keyboard[0][0].text).toBe("1");
  });

  it("в 9:00 приходит одно сообщение с «Сделано» и «На завтра»", async () => {
    await run(msk("08:59", DAY));
    expect(of("sendMessage").filter((s) => s.params.chat_id === QUINN)).toHaveLength(0);
    await run(msk("09:00", DAY));
    const m = of("sendMessage").find((s) => s.params.chat_id === QUINN)!.params;
    expect(m.text).toContain("Сегодня, в течение дня");
    expect(m.reply_markup.inline_keyboard[0].map((b: any) => b.text)).toEqual(["✅ Сделано", "➡️ На завтра"]);
    washOcc = Number(m.reply_markup.inline_keyboard[0][1].callback_data.split(":")[1]);
  });

  it("«На завтра» переносит дело: сегодня его нет, завтра в 9:00 придёт снова", async () => {
    await press(QUINN, `n:${washOcc}`);
    expect(last("answerCallbackQuery").text).toBe("Перенесено на завтра ➡️");
    expect(of("deleteMessage").length).toBeGreaterThan(0);
    const r = (await call(QUINN, "GET", `/reminders/${washId}`)).json;
    expect(r.rule).toEqual({ type: "once", date: "2027-01-12", allDay: true });
    expect(r.nextAt).toBe(msk("09:00", "2027-01-12"));
    await dm(QUINN, "📋 Дела на сегодня");
    expect(shown().text).not.toContain("Постирать");
    await run(msk("09:00", "2027-01-12"));
    expect(of("sendMessage").some((s) => s.params.chat_id === QUINN && s.params.text.includes("Постирать вещи"))).toBe(true);
  });

  it("не отмеченное за день становится пропущенным после полуночи", async () => {
    await run(msk("23:59", "2027-01-12"));
    expect(of("editMessageText").some((s) => s.params.chat_id === QUINN)).toBe(false);
    await run(msk("00:01", "2027-01-13"));
    expect(of("editMessageText").find((s) => s.params.chat_id === QUINN)!.params.text).toContain("Не отмечено");
    const occ = await env.DB.prepare(`SELECT state FROM occurrences WHERE reminder_id = ?1`).bind(washId).first<{ state: string }>();
    expect(occ!.state).toBe("missed");
  });

  it("созданное днём (после 9:00) сразу в списке, без сообщения; отмечается из карточки", async () => {
    now = msk("15:00", "2027-01-13");
    vi.setSystemTime(now);
    const res = await call(QUINN, "POST", "/reminders", { title: "Позвонить врачу", rule: { type: "once", date: "2027-01-13", allDay: true } });
    expect(res.status).toBe(200);
    sent = [];
    await run(msk("15:01", "2027-01-13"));
    expect(of("sendMessage")).toHaveLength(0);
    await dm(QUINN, "📋 Дела на сегодня");
    const list = shown();
    expect(list.text).toContain("Позвонить врачу");
    const n = list.text.match(/<b>(\d+)\.<\/b> [^\n]*Позвонить врачу/)![1];
    const btn = list.reply_markup.inline_keyboard.flat().find((b: any) => b.text === n);
    await press(QUINN, btn.callback_data);
    const card = shown();
    expect(card.text).toContain("13 января 2027, в течение дня");
    // Порядок: видимость для команды, оценка времени, переносы, «Изменить» и удаление, «Сделано» и закрыть
    expect(card.reply_markup.inline_keyboard.map((r: any[]) => r.map((b) => b.text))).toEqual([
      ["👥 Команде: не показывать"],
      ["15м", "30м", "1ч", "2ч", "4ч", "0"],
      ["➡️ На завтра", "🗓 На неделю", "🗂 В бэклог"],
      ["✏️ Изменить", "🗑 Удалить"],
      ["✅ Сделано", "✖️ Закрыть"],
    ]);
    sent = [];
    await press(QUINN, `K:${cardId(card)}:ok`);
    expect(last("answerCallbackQuery").text).toBe("Отмечено ✅");
    // Карточка в том же экране сменилась свежим списком: дело уже в «Готово», новых сообщений нет
    expect(of("sendMessage")).toHaveLength(0);
    const fresh = shown();
    expect(fresh.text).toMatch(/<b>Готово<\/b>\n✅ <b>1\.<\/b> Позвонить врачу/);
    // Сделанное уходит вниз, в «Готово», с тем же сквозным номером и своей кнопкой
    await call(QUINN, "POST", "/reminders", { title: "Полить цветы", rule: { type: "once", date: "2027-01-13", times: ["18:00"] } });
    await dm(QUINN, "📋 Дела на сегодня");
    const after = shown();
    expect(after.text).toMatch(/<b>По времени<\/b>\n⚪ <b>1\.<\/b> 18:00 Полить цветы\n\n<b>Готово<\/b>\n✅ <b>2\.<\/b> Позвонить врачу\n\n<i>Нажмите/);
    expect(after.reply_markup.inline_keyboard[0].map((b: any) => b.text)).toEqual(["1", "2"]);
  });

  it("модель спросила «когда?», не назвав дело, — кнопка «Сделать сегодня» берёт название из сообщения", async () => {
    now = msk("09:15", "2027-01-14");
    vi.setSystemTime(now);
    claudeReply = act({ action: "unclear", question: "Создать новое напоминание «Проверить статус ВНЖ»? Укажите, когда напомнить.", undated: [] });
    sent = [];
    await dm(QUINN, "проверить статус ВНЖ");
    const q = shown();
    expect(q.reply_markup.inline_keyboard.flat().map((b: any) => b.text)).toEqual(["📌 Сегодня", "🗓 На этой неделе", "🗂 В бэклог", "✖️ Отмена"]);
    await press(QUINN, "tdy", (await dialogOf(QUINN))!);
    expect(last("answerCallbackQuery").text).toBe("Добавлено на сегодня 📌");
    const id = await reminderIdByTitle(QUINN, "Проверить статус ВНЖ");
    expect((await call(QUINN, "GET", `/reminders/${id}`)).json.rule).toEqual({ type: "once", date: "2027-01-14", allDay: true });
    await env.DB.prepare(`UPDATE reminders SET deleted_at = 1, enabled = 0, next_at = NULL WHERE id = ?1`).bind(id).run();
  });

  it("«Когда напомнить?» о делах без дня — кнопка «Сделать сегодня» добавляет их на сегодня", async () => {
    now = msk("10:00", "2027-01-14");
    vi.setSystemTime(now);
    claudeReply = act({ action: "unclear", question: "Когда напомнить: «Вынести сор» и «Обновить бота»?", undated: ["Вынести сор", "Обновить бота"] });
    sent = [];
    await dm(QUINN, "Вынести сор, обновить бота");
    expect(claudeBody.system).toContain('"undated"');
    const q = shown();
    const qId = (await dialogOf(QUINN))!;
    const screen = await screenOf(QUINN);
    // Вопрос — отдельным сообщением под списком дня, сам список не тронут
    expect(qId).toBeGreaterThan(screen);
    expect(q.reply_markup.inline_keyboard.flat().map((b: any) => b.text)).toEqual(["📌 Сегодня", "🗓 На этой неделе", "🗂 В бэклог", "✖️ Отмена"]);
    const calls = claudeCalls;

    // Чужое или старое сообщение с такой кнопкой ничего не добавляет
    await press(QUINN, "tdy", qId - 1);
    expect(last("answerCallbackQuery").text).toContain("устарел");

    await press(QUINN, "tdy", qId);
    expect(claudeCalls).toBe(calls);
    expect(last("answerCallbackQuery").text).toBe("Добавлено на сегодня 📌");
    const r = (await call(QUINN, "GET", `/reminders/${await reminderIdByTitle(QUINN, "Обновить бота")}`)).json;
    expect(r.rule).toEqual({ type: "once", date: "2027-01-14", allDay: true });
    // Вопрос убран из чата, список дня обновлён на месте
    expect(of("deleteMessage").map((d) => d.params.message_id)).toContain(qId);
    expect(last("editMessageText").message_id).toBe(screen);
    expect(await dialogOf(QUINN)).toBeNull();
    expect(shown().text).toContain("Вынести сор");
    expect(shown().text).toContain("<b>1.</b>");
    // Старая кнопка «📋 Дела на сегодня» в прежних сообщениях по-прежнему работает
    sent = [];
    await press(QUINN, "tdl", qId);
    expect(shown().text).toContain("Обновить бота");

    // Повторное нажатие — вопрос уже обработан
    await press(QUINN, "tdy", qId);
    expect(last("answerCallbackQuery").text).toContain("устарел");
    expect((await env.DB.prepare(`SELECT COUNT(*) AS n FROM reminders WHERE user_id = ?1 AND deleted_at IS NULL`).bind(QUINN).first<{ n: number }>())!.n).toBe(5);
  });

  it("если переспросили не про день (например, про время повтора) — кнопки «Сделать сегодня» нет", async () => {
    claudeReply = unclear("Во сколько напоминать каждый день?");
    await dm(QUINN, "каждый день пить воду");
    expect(shown().reply_markup.inline_keyboard.flat().map((b: any) => b.text)).toEqual(["✖️ Закрыть"]);
  });

  it("сменили расписание дела «в течение дня» на время — в списке одно дело, без «пропущенного»", async () => {
    now = msk("15:40", "2027-01-15");
    vi.setSystemTime(now);
    const id = (await call(QUINN, "POST", "/reminders", { title: "Стирка", rule: { type: "once", date: "2027-01-15", allDay: true } })).json.id;
    now = msk("16:13", "2027-01-15");
    vi.setSystemTime(now);
    expect((await call(QUINN, "PUT", `/reminders/${id}`, { title: "Стирка", rule: { type: "once", date: "2027-01-15", times: ["17:13"] } })).status).toBe(200);
    await dm(QUINN, "📋 Дела на сегодня");
    let text = shown().text as string;
    expect(text.match(/Стирка/g)).toHaveLength(1);
    expect(text).not.toContain("В течение дня");
    await run(msk("17:13", "2027-01-15"));
    await dm(QUINN, "📋 Дела на сегодня");
    text = shown().text as string;
    expect(text.match(/Стирка/g)).toHaveLength(1);
    expect(text).not.toContain("⏭");
  });

  it("пришедшее дело со временем перенесли на другой день — в сегодняшнем списке его нет, у напоминания сняты кнопки", async () => {
    now = msk("10:00", "2027-01-16");
    vi.setSystemTime(now);
    const id = (await call(QUINN, "POST", "/reminders", { title: "Отправить подарок", rule: { type: "once", date: "2027-01-16", times: ["12:00"] } })).json.id;
    sent = [];
    await run(msk("12:00", "2027-01-16"));
    const msg = shown();
    expect(msg.text).toContain("Отправить подарок");
    now = msk("19:00", "2027-01-16");
    vi.setSystemTime(now);
    sent = [];
    // Смена только названия срабатывание не трогает
    expect((await call(QUINN, "PUT", `/reminders/${id}`, { title: "Отправить подарок Санте", rule: { type: "once", date: "2027-01-16", times: ["12:00"] } })).status).toBe(200);
    await dm(QUINN, "📋 Дела на сегодня");
    expect(shown().text).toContain("Отправить подарок Санте");
    sent = [];
    expect((await call(QUINN, "PUT", `/reminders/${id}`, { title: "Отправить подарок Санте", rule: { type: "once", date: "2027-01-22", allDay: true } })).status).toBe(200);
    const edited = last("editMessageText");
    expect(edited.text).toContain("Расписание изменено");
    expect(edited.reply_markup?.inline_keyboard ?? []).toEqual([]);
    await dm(QUINN, "📋 Дела на сегодня");
    expect(shown().text).not.toContain("Отправить подарок");
    const r = (await call(QUINN, "GET", `/reminders/${id}`)).json;
    expect(r.rule).toEqual({ type: "once", date: "2027-01-22", allDay: true });
  });

  it("удалённое дело пропадает из списка на сегодня, у пришедшего напоминания сняты кнопки", async () => {
    now = msk("08:00", "2027-01-17");
    vi.setSystemTime(now);
    const gone = (await call(QUINN, "POST", "/reminders", { title: "Обновить бота", rule: { type: "once", date: "2027-01-17", allDay: true } })).json.id;
    const doneGone = (await call(QUINN, "POST", "/reminders", { title: "Вынести сор", rule: { type: "once", date: "2027-01-17", allDay: true } })).json.id;
    await run(msk("09:00", "2027-01-17"));
    await dm(QUINN, "📋 Дела на сегодня");
    expect(shown().text).toContain("Обновить бота");
    // Одно отмечаем, потом удаляем оба
    const occ = await env.DB.prepare(`SELECT id FROM occurrences WHERE reminder_id = ?1`).bind(doneGone).first<{ id: number }>();
    await press(QUINN, `d:${occ!.id}`);
    sent = [];
    expect((await call(QUINN, "DELETE", `/reminders/${gone}`)).status).toBe(200);
    expect(last("editMessageText").text).toContain("🗑 <b>Обновить бота</b>");
    expect(last("editMessageText").reply_markup?.inline_keyboard ?? []).toEqual([]);
    await call(QUINN, "DELETE", `/reminders/${doneGone}`);
    await dm(QUINN, "📋 Дела на сегодня");
    const text = shown().text as string;
    expect(text).not.toContain("Обновить бота");
    expect(text).not.toContain("Вынести сор");
  });

  it("дело без времени бывает и с повтором; прошедший день не принимается", async () => {
    const daily = await call(QUINN, "POST", "/reminders", { title: "Вода", rule: { type: "daily", allDay: true, times: ["10:00"] } });
    expect(daily.status).toBe(200);
    const r = (await call(QUINN, "GET", `/reminders/${daily.json.id}`)).json;
    expect(r.rule).toEqual({ type: "daily", every: 1, allDay: true });
    expect(r.ruleText).toBe("Ежедневно, в течение дня");
    await call(QUINN, "DELETE", `/reminders/${daily.json.id}`);
    const past = await call(QUINN, "POST", "/reminders", { title: "Вчера", rule: { type: "once", date: "2027-01-12", allDay: true } });
    expect(past.status).toBe(400);
  });
});

describe("одна нечитаемая запись не останавливает рассылку", () => {
  const RITA = 32;
  const SAVA = 33;
  const DAY = "2027-02-01";

  it("битое напоминание пропускается, остальные приходят; после починки приходит и оно", async () => {
    now = msk("08:00", DAY);
    vi.setSystemTime(now);
    for (const u of [RITA, SAVA]) {
      await dm(u, "/start");
      await press(u, "tz:Europe/Moscow");
    }
    const a = await call(RITA, "POST", "/reminders", { title: "Полить цветы", rule: { type: "once", date: DAY, times: ["09:00"] } });
    const b = await call(SAVA, "POST", "/reminders", { title: "Купить хлеб", rule: { type: "once", date: DAY, times: ["09:00"] } });
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    // У Риты название как будто зашифровано ключом, которого у бота нет
    const good = (await env.DB.prepare(`SELECT title FROM reminders WHERE id = ?1`).bind(a.json.id).first<{ title: string }>())!.title;
    await env.DB.prepare(`UPDATE reminders SET title = ?1 WHERE id = ?2`).bind("enc2:deadbeef:AAAAAAAAAAAAAAAAAAAAAAAA", a.json.id).run();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      sent = [];
      await run(msk("09:00", DAY));
      const to = (u: number) => of("sendMessage").filter((s) => s.params.chat_id === u);
      expect(to(SAVA).some((s) => s.params.text.includes("Купить хлеб"))).toBe(true);
      expect(to(RITA)).toHaveLength(0);
      // В лог — только номер записи, без содержимого
      expect(errors.mock.calls.flat().join(" ")).toMatch(/occurrences#\d+/);
    } finally {
      errors.mockRestore();
    }
    // Ключ вернулся — напоминание приходит в следующую минуту
    await env.DB.prepare(`UPDATE reminders SET title = ?1 WHERE id = ?2`).bind(good, a.json.id).run();
    sent = [];
    await run(msk("09:01", DAY));
    expect(of("sendMessage").some((s) => s.params.chat_id === RITA && s.params.text.includes("Полить цветы"))).toBe(true);
  });
});

describe("деньги в делах", () => {
  const FIN = 40;
  const money = (o: Record<string, unknown>) => item({ all_day: true, until_done: true, type: "monthly", ...o });

  it("три денежных дела одной фразой: суммы в черновике, сохраняются зашифрованными", async () => {
    now = msk("12:00", "2027-03-20");
    vi.setSystemTime(now);
    await dm(FIN, "/start");
    await press(FIN, "tz:Europe/Moscow");
    claudeReply = reply(
      money({ title: "Оплатить аренду", days: [25], money: "pay 1150 EUR" }),
      money({ title: "Получить аренду", days: [25], money: "receive 65 000 RUB" }),
      money({ title: "Вернуть долг Евгению", days: [5], all_day: false, times: ["10:00"], money: "pay 50000 RUB -> EUR min 500" }),
    );
    await dm(FIN, "аренда, получение аренды и долг Евгению");
    expect(claudeBody.system).toContain("until_done");
    const d = shown();
    expect(d.text).toContain("<b>Оплатить аренду</b> — Каждый месяц: 25-го, в течение дня, до отметки · 💸 1 150 €");
    expect(d.text).toContain("<b>Получить аренду</b> — Каждый месяц: 25-го, в течение дня, до отметки · 💰 65 000 ₽");
    expect(d.text).toContain("<b>Вернуть долг Евгению</b> — Каждый месяц: 5-го в 10:00, до отметки · 💸 50 000 ₽ → €");
    await press(FIN, d.reply_markup.inline_keyboard[0][0].callback_data);
    const rent = await reminderIdByTitle(FIN, "Оплатить аренду");
    const row = await env.DB.prepare(`SELECT money, rule FROM reminders WHERE id = ?1`).bind(rent).first<{ money: string; rule: string }>();
    expect(row!.money.startsWith("enc2:")).toBe(true);
    expect(JSON.parse(await plain(FIN, row!.money))).toEqual({ dir: "pay", amount: 1150, cur: "EUR" });
    expect(JSON.parse(row!.rule)).toEqual({ type: "monthly", days: [25], allDay: true, carry: true });
    const api = (await call(FIN, "GET", `/reminders/${rent}`)).json;
    expect(api.money).toEqual({ dir: "pay", amount: 1150, cur: "EUR" });
    // Правка из приложения без поля money сумму не стирает
    expect((await call(FIN, "PUT", `/reminders/${rent}`, { title: "Оплатить аренду", rule: api.rule })).status).toBe(200);
    expect((await call(FIN, "GET", `/reminders/${rent}`)).json.money).toEqual({ dir: "pay", amount: 1150, cur: "EUR" });
  });

  it("25-го в 9:00 — напоминание с суммой и без «На завтра»; в списке дня сумма", async () => {
    sent = [];
    await run(msk("09:00", "2027-03-25"));
    const rent = of("sendMessage").find((s) => s.params.text.includes("Оплатить аренду"))!.params;
    expect(rent.text).toContain("💸 Заплатить 1 150 €");
    expect(rent.reply_markup.inline_keyboard.flat().map((b: any) => b.text)).toEqual(["✅ Сделано", "✖️ Закрыть"]);
    const get = of("sendMessage").find((s) => s.params.text.includes("Получить аренду"))!.params;
    expect(get.text).toContain("💰 Получить 65 000 ₽");
    await dm(FIN, "📋 Дела на сегодня");
    expect(shown().text).toContain("Оплатить аренду · 💸 1 150 €");
  });

  const rentOn = async (d: string) => {
    await press(FIN, "D:" + Math.floor(Date.parse(d) / 86_400_000), (await screenOf(FIN))!);
    return (last("editMessageText").text as string).includes("Оплатить аренду");
  };
  const rentInCalendar = async () =>
    (await call(FIN, "GET", "/calendar?from=2027-03-22&to=2027-04-05")).json.items
      .filter((i: any) => i.title === "Оплатить аренду")
      .map((i: any) => ({ day: new Date(i.at + 3 * 3_600_000).toISOString().slice(0, 10), state: i.state }));

  it("не отмечено — не сгорает: на следующее утро напоминает снова и ждёт в списке", async () => {
    await run(msk("00:05", "2027-03-26"));
    const occ = await env.DB.prepare(`SELECT state FROM occurrences WHERE reminder_id = ?1`).bind(await reminderIdByTitle(FIN, "Оплатить аренду")).first<{ state: string }>();
    expect(occ!.state).toBe("active");
    sent = [];
    await run(msk("09:00", "2027-03-26"));
    expect(of("deleteMessage").length).toBe(2);
    const again = of("sendMessage").find((s) => s.params.text.includes("Оплатить аренду"))!.params;
    expect(again.text).toContain("ждёт с 25 марта · 1 день");
    await dm(FIN, "📋 Дела на сегодня");
    const list = shown().text as string;
    expect(list).toContain("Оплатить аренду · 💸 1 150 € <i>· ждёт с 25 марта · 1 день</i>");
    // На исходном дне его больше нет — ни в чате, ни в календаре приложения
    expect(await rentOn("2027-03-25")).toBe(false);
    expect(await rentInCalendar()).toEqual([{ day: "2027-03-26", state: "active" }]);
    // На другие дни такое дело не переносится
    await press(FIN, "D:" + (Math.floor(Date.parse("2027-03-27") / 86_400_000)), msgSeq);
    expect(last("editMessageText").text).not.toContain("ждёт с");
  });

  it("«Сделано» и «Другая сумма»: можно записать, сколько заплатили на самом деле", async () => {
    const occ = await env.DB.prepare(`SELECT id, message_id FROM occurrences WHERE reminder_id = ?1`).bind(await reminderIdByTitle(FIN, "Оплатить аренду")).first<{ id: number; message_id: number }>();
    sent = [];
    await press(FIN, `d:${occ!.id}`, occ!.message_id);
    const done = of("editMessageText").find((s) => s.params.message_id === occ!.message_id)!.params;
    expect(done.text).toContain("💸 Заплатить 1 150 €");
    expect(done.reply_markup.inline_keyboard).toEqual([[{ text: "✏️ Другая сумма", callback_data: `$:${occ!.id}` }]]);
    expect(shown().text).toMatch(/<b>Готово<\/b>\n✅ <b>\d+\.<\/b> Оплатить аренду · 💸 1 150 €/);
    await press(FIN, `$:${occ!.id}`);
    expect(shown().text).toContain("Сколько заплатили за «<b>Оплатить аренду</b>»? Сейчас записано 1 150 €.");
    sent = [];
    await dm(FIN, "1 200,50");
    expect(shown().text).toBe("✅ Записал: заплачено 1 200,50 € за «<b>Оплатить аренду</b>».");
    expect(last("editMessageText").text).toContain("Заплачено: 1 200,50 €");
    await dm(FIN, "📋 Дела на сегодня");
    expect(shown().text).toContain("Оплатить аренду · 💸 1 200,50 €");
    const raw = await env.DB.prepare(`SELECT money FROM occurrences WHERE id = ?1`).bind(occ!.id).first<{ money: string }>();
    expect(raw!.money.startsWith("enc2:")).toBe(true);
    // Не число после «Другая сумма» — обычное сообщение, а не сумма
    await press(FIN, `$:${occ!.id}`);
    claudeReply = act({ action: "unclear", question: "Что сделать?" });
    await dm(FIN, "привет");
    expect(shown().text).toBe("Что сделать?");
  });

  it("отмеченное дело «до отметки» остаётся в дне отметки, а не в исходном", async () => {
    await dm(FIN, "📋 Дела на сегодня");
    expect(await rentOn("2027-03-25")).toBe(false);
    const was = now;
    now = msk("10:00", "2027-03-27");
    vi.setSystemTime(now);
    expect(await rentOn("2027-03-26")).toBe(true);
    expect(await rentOn("2027-03-27")).toBe(false);
    expect(await rentInCalendar()).toEqual([{ day: "2027-03-26", state: "done" }]);
    // Следующий раз — по расписанию
    expect(await rentOn("2027-04-25")).toBe(true);
    now = was;
    vi.setSystemTime(now);
  });

  it("долг Евгению: 5-го в 10:00 сумма считается по курсу, не меньше минимума", async () => {
    rubEur = 0.0111;
    rateCalls = 0;
    sent = [];
    await run(msk("10:00", "2027-04-05"));
    const msg = of("sendMessage").find((s) => s.params.text.includes("Вернуть долг Евгению"))!.params;
    expect(rateCalls).toBe(1);
    expect(msg.text).toContain("💸 Заплатить 555 € — 50 000 ₽ по курсу 1 € = 90,09 ₽");
    await dm(FIN, "📋 Дела на сегодня");
    expect(shown().text).toContain("10:00 Вернуть долг Евгению · 💸 555 €");

    // Месяц спустя рубль подешевел: 50 000 ₽ = 450 € — платим минимум
    rubEur = 0.009;
    sent = [];
    await run(msk("10:00", "2027-05-05"));
    const may = of("sendMessage").find((s) => s.params.text.includes("Вернуть долг Евгению") && !s.params.text.includes("ждёт с"))!.params;
    expect(may.text).toContain("💸 Заплатить 500 € — 50 000 ₽ по курсу 1 € = 111,11 ₽; меньше 500 € нельзя");
  });

  it("курс недоступен — напоминание всё равно приходит, без суммы в евро", async () => {
    rubEur = null;
    const id = await reminderIdByTitle(FIN, "Вернуть долг Евгению");
    await env.DB.prepare(`UPDATE reminders SET next_at = ?1 WHERE id = ?2`).bind(msk("10:00", "2027-06-05"), id).run();
    sent = [];
    await run(msk("10:00", "2027-06-05"));
    const jun = of("sendMessage").find((s) => s.params.text.includes("Вернуть долг Евгению") && !s.params.text.includes("ждёт с"))!.params;
    expect(jun.text).toContain("💸 Заплатить 50 000 ₽ в € по курсу, не меньше 500 €");
    rubEur = 0.0111;
  });
});

describe("разбор фраз сломан", () => {
  const OLGA = 41;
  it("длинное сообщение — совет разбить на части; разработчику — одно предупреждение в час", async () => {
    now = msk("12:00", "2027-07-01");
    vi.setSystemTime(now);
    await dm(OLGA, "/start");
    await press(OLGA, "tz:Europe/Moscow");
    claudeBadRequest = true;
    sent = [];
    await dm(OLGA, "оплатить аренду\nполучить аренду\nвернуть долг");
    expect(shown().text).toContain("разбить его на части");
    const alert = of("sendMessage").find((m) => m.params.chat_id === 999)!.params;
    expect(alert.text).toContain("Разбор фраз не работает");
    expect(alert.text).toContain("grammar is too large");
    expect(alert.text).not.toContain("аренду");
    sent = [];
    await dm(OLGA, "завтра в 10 позвонить маме");
    expect(shown().text).toContain("Попробуйте чуть позже");
    expect(of("sendMessage").some((m) => m.params.chat_id === 999)).toBe(false);
    claudeBadRequest = false;
  });
});

describe("дела на неделю", () => {
  const RITA = 42;
  const THU = "2027-01-14"; // четверг, неделя 11–17 января
  let articleId: number;
  const listMsg = () => sent.filter((m) => (m.method === "sendMessage" || m.method === "editMessageText") && m.params.chat_id === RITA && String(m.params.text).includes("Нажмите на номер")).at(-1)!.params;
  const openFromList = async (title: string) => {
    const l = listMsg();
    const n = l.text.split("\n").find((x: string) => x.includes(title)).match(/<b>\u2007?(\d+)\.<\/b>/)[1];
    const btn = l.reply_markup.inline_keyboard.flat().find((b: any) => b.text === n);
    sent = [];
    await press(RITA, btn.callback_data, 900);
    return shown();
  };

  it("кнопка «Сделать на этой неделе» — дело в разделе «На неделе» без напоминаний", async () => {
    now = msk("10:00", THU);
    vi.setSystemTime(now);
    await dm(RITA, "/start");
    await press(RITA, "tz:Europe/Moscow");
    claudeReply = act({ action: "unclear", question: "Когда напомнить?", undated: ["Написать статью про римский додекаэдр"] });
    await dm(RITA, "написать статью про римский додекаэдр");
    expect(claudeBody.system).toContain('type "week"');
    sent = [];
    await press(RITA, "twk", (await dialogOf(RITA))!);
    expect(last("answerCallbackQuery").text).toBe("Добавлено на неделю 🗓");
    articleId = await reminderIdByTitle(RITA, "Написать статью про римский додекаэдр");
    const r = (await call(RITA, "GET", `/reminders/${articleId}`)).json;
    expect(r.rule).toEqual({ type: "once", date: "2027-01-11", week: true });
    expect(r.nextAt ?? null).toBeNull();
    expect(listMsg().text).toMatch(/<b>На неделе<\/b>\n⚪ <b>1\.<\/b> Написать статью про римский додекаэдр/);
    // Утром ничего не приходит
    sent = [];
    await run(msk("09:01", "2027-01-15"));
    expect(of("sendMessage").filter((m) => m.params.chat_id === RITA)).toEqual([]);
  });

  it("из фразы «на этой неделе» — тоже дело на неделю", async () => {
    claudeReply = reply(item({ title: "Позвонить в банк", type: "week", date: "2027-01-15" }));
    sent = [];
    await dm(RITA, "на этой неделе позвонить в банк");
    const draft = shown();
    expect(draft.text).toContain("На неделе 11–17 января");
    await press(RITA, draft.reply_markup.inline_keyboard.flat().find((b: any) => b.text.startsWith("✅ Сохранить")).callback_data, msgSeq);
    const id = await reminderIdByTitle(RITA, "Позвонить в банк");
    expect((await call(RITA, "GET", `/reminders/${id}`)).json.rule).toEqual({ type: "once", date: "2027-01-11", week: true });
  });

  it("карточка: «Взять на сегодня» переносит дело в «В течение дня»", async () => {
    await dm(RITA, "📋 Дела на сегодня");
    const card = await openFromList("Позвонить в банк");
    expect(card.text).toContain("На неделе 11–17 января");
    // Неделя названа в строке «🕐» — подсказки «возьмите его на день» нет
    expect(card.text).not.toContain("возьмите");
    expect(card.reply_markup.inline_keyboard[2].map((b: any) => b.text)).toEqual(["📌 На сегодня", "➡️ На завтра", "🗂 В бэклог"]);
    expect(card.reply_markup.inline_keyboard.at(-1).map((b: any) => b.text)).toEqual(["✅ Сделано", "✖️ Закрыть"]);
    await press(RITA, `K:${cardId(card)}:gt`);
    expect(last("answerCallbackQuery").text).toBe("Перенесено на сегодня 📌");
    const l = listMsg().text;
    expect(l).toMatch(/<b>В течение дня<\/b>\n⚪ <b>1\.<\/b> Позвонить в банк/);
    expect(l).toMatch(/<b>На неделе<\/b>\n⚪ <b>2\.<\/b> Написать статью/);
  });

  it("неотмеченное переезжает на следующую неделю, «Сделано» убирает его в «Готово»", async () => {
    now = msk("10:00", "2027-01-19");
    vi.setSystemTime(now);
    sent = [];
    await dm(RITA, "📋 Дела на сегодня");
    expect(listMsg().text).toContain("Написать статью про римский додекаэдр <i>· с прошлой недели</i>");
    const card = await openFromList("Написать статью");
    await press(RITA, `K:${cardId(card)}:wd`);
    expect(last("answerCallbackQuery").text).toBe("Отмечено ✅");
    const l = listMsg().text;
    expect(l).not.toContain("<b>На неделе</b>");
    expect(l).toMatch(/<b>Готово<\/b>\n✅ <b>\d\.<\/b> Написать статью про римский додекаэдр/);
    // На завтра уже не висит
    const lm = msgSeq;
    sent = [];
    await press(RITA, "D:" + (Date.UTC(2027, 0, 20) / 86_400_000), lm);
    expect(last("editMessageText").text).not.toContain("Написать статью");
  });
});

describe("бэклог", () => {
  const SAM = 43;
  const DAY = "2027-01-14"; // четверг
  const backlogMsg = () => sent.filter((m) => (m.method === "sendMessage" || m.method === "editMessageText") && m.params.chat_id === SAM && String(m.params.text).startsWith("<b>🗂 Бэклог")).at(-1)?.params;
  const sendDoc = (file_name: string) =>
    handleUpdate(env, { message: { message_id: ++msgSeq, from: { id: SAM, first_name: "Sam" }, chat: { id: SAM, type: "private" }, date: 0, document: { file_id: "F1", file_name } } } as any, now);

  it("кнопка «Когда-нибудь» кладёт дело в бэклог; в списке дня его нет", async () => {
    now = msk("10:00", DAY);
    vi.setSystemTime(now);
    await dm(SAM, "/start");
    await press(SAM, "tz:Europe/Moscow");
    claudeReply = act({ action: "unclear", question: "Когда напомнить?", undated: ["Починить велосипед"] });
    await dm(SAM, "починить велосипед");
    expect(claudeBody.system).toContain('type "backlog"');
    sent = [];
    await press(SAM, "tbl", (await dialogOf(SAM))!);
    expect(last("answerCallbackQuery").text).toBe("Добавлено в бэклог 🗂");
    // Экран — бэклог с новым делом
    expect(shown().text).toContain("<b>🗂 Бэклог</b>");
    expect(shown().text).toContain("Починить велосипед");
    const id = await reminderIdByTitle(SAM, "Починить велосипед");
    expect((await call(SAM, "GET", `/reminders/${id}`)).json.rule).toEqual({ type: "once", backlog: true });
    await dm(SAM, "📋 Дела на сегодня");
    expect(shown().text).not.toContain("Починить велосипед");
    // В /list бэклога нет
    await dm(SAM, "/list");
    expect(shown().text).not.toContain("Починить велосипед");
  });

  it("файл переноса: дела в бэклог и на неделю, категории, повтор не дублирует", async () => {
    tgFile = JSON.stringify({
      categories: [{ name: "Дом", color: "#ff0000" }],
      tasks: [
        { title: "Помыть зеркало в ванной", category: "Дом", status: "backlog", created: "2026-10-17T07:47:21.000Z" },
        { title: "Съездить на римскую виллу", note: "https://example.com/villa", category: "Развитие", status: "backlog", created: "2026-10-18T09:15:31.000Z" },
        { title: "Разобраться, где мои ETF", category: "Финансы", status: "week" },
        { title: "Починить велосипед", status: "backlog" },
      ],
    });
    sent = [];
    await sendDoc("memoreto-import.json");
    const done = shown();
    expect(done.text).toContain("Перенос готов");
    expect(done.text).toContain("В бэклог: 2");
    expect(done.text).toContain("На эту неделю: 1");
    expect(done.text).toContain("Новых категорий: 3");
    expect(done.text).toContain("Уже были, пропустил: 1");
    const villa = (await call(SAM, "GET", `/reminders/${await reminderIdByTitle(SAM, "Съездить на римскую виллу")}`)).json;
    expect(villa.note).toBe("https://example.com/villa");
    expect(villa.categoryId).toBeTruthy();
    const etf = (await call(SAM, "GET", `/reminders/${await reminderIdByTitle(SAM, "Разобраться, где мои ETF")}`)).json;
    expect(etf.rule).toEqual({ type: "once", date: "2027-01-11", week: true });
    // Повторная загрузка ничего не добавляет
    await sendDoc("memoreto-import.json");
    expect(shown().text).toContain("Уже были, пропустил: 4");
    // Посторонний файл — не перенос
    sent = [];
    await sendDoc("photo.json");
    expect(shown().text).not.toContain("Перенос");
    tgFile = null;
  });

  it("листалка страниц бэклога — первой строкой кнопок, над категориями", async () => {
    const PAGER = 56;
    await dm(PAGER, "/start");
    const cat = await env.DB.prepare(`INSERT INTO categories (user_id, name, color, position, created_at) VALUES (?1, 'Дом', 'green', 0, 0) RETURNING id`).bind(PAGER).first<{ id: number }>();
    const stmts = [];
    for (let i = 0; i < 22; i++)
      stmts.push(
        env.DB.prepare(
          `INSERT INTO reminders (user_id, title, note, rule, enabled, category_id, created_at, updated_at) VALUES (?1, ?2, '', '{"type":"once","backlog":true}', 1, ?3, ?4, ?4)`,
        ).bind(PAGER, `Дело ${i}`, i % 2 ? cat!.id : null, i),
      );
    await env.DB.batch(stmts);
    sent = [];
    await dm(PAGER, "🗂 Бэклог");
    const kb = sent.filter((m) => m.params.chat_id === PAGER && String(m.params.text).startsWith("<b>🗂 Бэклог")).at(-1)!.params.reply_markup.inline_keyboard;
    expect(kb[0].map((b: any) => b.text)).toEqual(["1 / 2", "▶️"]);
    expect(kb[1].map((b: any) => b.text)).toContain("✓ Все 22");
    expect(kb[2][0].text).toBe("1");
  });

  it("экран бэклога: фильтр по категории, карточка «На эту неделю» и «Сделано»", async () => {
    sent = [];
    await dm(SAM, "🗂 Бэклог");
    const b = backlogMsg();
    expect(b.text).toContain("<b>🗂 Бэклог</b> · 3");
    // Новые сверху
    expect(b.text.indexOf("Починить велосипед")).toBeLessThan(b.text.indexOf("Помыть зеркало"));
    const chips = b.reply_markup.inline_keyboard.flat().map((x: any) => x.text);
    expect(chips).toContain("✓ Все 3");
    const home = b.reply_markup.inline_keyboard.flat().find((x: any) => String(x.text).includes("Дом"));
    await press(SAM, home.callback_data, msgSeq);
    const filtered = last("editMessageText");
    expect(filtered.text).toContain("· Дом");
    expect(filtered.text).toContain("Помыть зеркало");
    expect(filtered.text).not.toContain("Починить велосипед");

    // Карточка из бэклога → «На эту неделю»
    const listId = msgSeq;
    const one = filtered.reply_markup.inline_keyboard.flat().find((x: any) => x.text === "1");
    sent = [];
    await press(SAM, one.callback_data, listId);
    const card = shown();
    expect(card.text).toContain("🕐 Когда-нибудь, в бэклоге");
    expect(card.text).not.toContain("возьмите на неделю");
    expect(card.reply_markup.inline_keyboard[2].map((x: any) => x.text)).toEqual(["📌 На сегодня", "➡️ На завтра", "🗓 На неделю"]);
    expect(card.reply_markup.inline_keyboard.at(-1).map((x: any) => x.text)).toEqual(["✅ Сделано", "✖️ Закрыть"]);
    await press(SAM, `K:${cardId(card)}:gw`);
    expect(last("answerCallbackQuery").text).toBe("Перенесено на неделю 🗓");
    // Список бэклога обновился на месте: дела в нём нет, сверху — что с ним сделали
    expect(last("editMessageText").message_id).toBe(listId);
    expect(last("editMessageText").text).toContain("<i>Помыть зеркало в ванной — перенесено на неделю 🗓</i>");
    expect(listBody(last("editMessageText").text)).not.toContain("Помыть зеркало");
    await dm(SAM, "📋 Дела на сегодня");
    expect(shown().text).toContain("Помыть зеркало");

    // «Сделано» прямо из бэклога — в «Готово» сегодня
    sent = [];
    await dm(SAM, "🗂 Бэклог");
    const b2 = backlogMsg();
    const n = b2.text.split("\n").find((x: string) => x.includes("Починить велосипед")).match(/<b>\u2007?(\d+)\.<\/b>/)[1];
    await press(SAM, b2.reply_markup.inline_keyboard.flat().find((x: any) => x.text === n).callback_data, msgSeq);
    await press(SAM, `K:${cardId(shown())}:bd`);
    expect(last("answerCallbackQuery").text).toBe("Отмечено ✅");
    await dm(SAM, "📋 Дела на сегодня");
    expect(shown().text).toMatch(/<b>Готово<\/b>\n✅ <b>\d\.<\/b> Починить велосипед/);
  });

  it("дело на неделю можно вернуть в бэклог", async () => {
    sent = [];
    await dm(SAM, "📋 Дела на сегодня");
    const l = shown();
    const n = l.text.split("\n").find((x: string) => x.includes("Помыть зеркало")).match(/<b>\u2007?(\d+)\.<\/b>/)[1];
    await press(SAM, l.reply_markup.inline_keyboard.flat().find((x: any) => x.text === n).callback_data, msgSeq);
    const card = shown();
    expect(card.reply_markup.inline_keyboard.flat().map((x: any) => x.text)).toContain("🗂 В бэклог");
    now += 60_000;
    await press(SAM, `K:${cardId(card)}:gb`);
    expect(last("answerCallbackQuery").text).toBe("Перенесено в бэклог 🗂");
    expect(listBody(shown().text)).not.toContain("Помыть зеркало");
    await press(SAM, "bl", msgSeq);
    // Перенесённое дело — первым в бэклоге, хотя создано раньше остальных
    const first = backlogMsg().text.split("\n\n")[1].split("\n")[0];
    expect(first).toContain("Помыть зеркало");
  });

  const draftOf = () => shown();
  const confirmDraft = () => press(SAM, draftOf().reply_markup.inline_keyboard[0][0].callback_data, msgSeq);

  it("«Добавь в бэклог:» с делами по строкам — черновик с категориями, после подтверждения в бэклоге", async () => {
    claudeReply = { items: [{ title: "x", category: null }, { title: "x", category: "Развитие" }, { title: "x", category: "дом" }] };
    sent = [];
    await dm(SAM, "Добавь в бэклог: пригласить сестру в Люксембург\nпосмотреть билеты на Порто-Санто\n- сделать псевдоскоп.");
    expect(claudeBody.system).toContain("personal backlog");
    expect(claudeBody.messages[0].content).toContain("Keep these lines");
    expect(claudeBody.messages[0].content).not.toContain("С кольца");
    const d = draftOf();
    expect(d.text).toContain("в бэклог 3 дела");
    expect(d.text).toContain("1. <b>Пригласить сестру в Люксембург</b>\n");
    expect(d.text).toContain("<b>Посмотреть билеты на Порто-Санто</b> · 🏷 Развитие");
    expect(d.text).toContain("<b>Сделать псевдоскоп</b> · 🏷 Дом");
    expect(d.reply_markup.inline_keyboard[0][0].text).toBe("✅ Сохранить все (3)");
    await confirmDraft();
    expect(last("answerCallbackQuery").text).toBe("🗂 В бэклог: 3 дела");
    expect(shown().text).toContain("<b>🗂 Бэклог</b>");
    expect(shown().text).toContain("Сделать псевдоскоп");
    const ps = (await call(SAM, "GET", `/reminders/${await reminderIdByTitle(SAM, "Сделать псевдоскоп")}`)).json;
    expect(ps.rule).toEqual({ type: "once", backlog: true });
    expect(ps.categoryId).toBeTruthy();
    expect((await call(SAM, "GET", `/reminders/${await reminderIdByTitle(SAM, "Пригласить сестру в Люксембург")}`)).json.categoryId).toBeNull();
  });

  it("одна строка через запятые — делит Claude; повтор пропускается", async () => {
    claudeReply = { items: [{ title: "Пригласить сестру в Люксембург", category: null }, { title: "купить хлеб, молоко и сыр", category: "Несуществующая" }] };
    sent = [];
    await dm(SAM, "Когда-нибудь пригласить сестру в Люксембург, купить хлеб, молоко и сыр");
    expect(claudeBody.messages[0].content).toContain("Split this message");
    const d = draftOf();
    expect(d.text).toContain("<b>Купить хлеб, молоко и сыр</b>\n");
    await confirmDraft();
    expect(last("answerCallbackQuery").text).toBe("🗂 В бэклог: 1 дело, уже были: 1");
  });

  it("«когда-нибудь» в ответ на «когда?» — дела из того сообщения в бэклог", async () => {
    claudeReply = act({ action: "unclear", question: "Когда напомнить?", undated: ["Заточить ножи"] });
    await dm(SAM, "заточить ножи");
    claudeReply = { items: [{ title: "Заточить ножи", category: "Дом" }] };
    sent = [];
    await dm(SAM, "Когда-нибудь");
    expect(draftOf().text).toContain("Понял так — в бэклог:\n\n<b>Заточить ножи</b> · 🏷 Дом");
  });
});

describe("один экран", () => {
  const TOM = 44;
  const DAY = "2027-02-10";
  const sends = () => of("sendMessage").filter((m) => m.params.chat_id === TOM);

  it("«Дела на сегодня» и «Бэклог» сменяют друг друга в одном сообщении; сообщения человека убираются", async () => {
    now = msk("10:00", DAY);
    vi.setSystemTime(now);
    await dm(TOM, "/start");
    await press(TOM, "tz:Europe/Moscow");
    await call(TOM, "POST", "/reminders", { title: "Купить лампу", rule: { type: "once", date: DAY, allDay: true } });
    sent = [];
    await dm(TOM, "📋 Дела на сегодня");
    expect(of("deleteMessage")).toHaveLength(1);
    expect(sends()).toHaveLength(1);
    const screen = await screenOf(TOM);
    await dm(TOM, "📋 Дела на сегодня");
    await press(TOM, "bl", screen);
    expect(shown().text).toContain("<b>🗂 Бэклог</b>");
    await press(TOM, "tdl", screen);
    expect(shown().text).toContain("Купить лампу");
    await dm(TOM, "🗂 Бэклог");
    // Всё в одном сообщении: новых нет, правки — только экрана
    expect(sends()).toHaveLength(1);
    expect(of("editMessageText").every((e) => e.params.message_id === screen)).toBe(true);
    expect(await screenOf(TOM)).toBe(screen);
  });

  it("карточка открывается под списком, а после закрытия уходит, и список обновляется на месте", async () => {
    await dm(TOM, "📋 Дела на сегодня");
    const screen = await screenOf(TOM);
    const btn = shown().reply_markup.inline_keyboard[0][0];
    sent = [];
    await press(TOM, btn.callback_data, screen);
    // Список остаётся, карточка — новым сообщением под ним
    expect(sends()).toHaveLength(1);
    const card = shown();
    expect(card.text).toContain("<b>Купить лампу</b>");
    const cardMsg = msgSeq;
    // Другое дело из того же списка — прежняя карточка заменяется
    sent = [];
    await press(TOM, btn.callback_data, screen);
    expect(of("deleteMessage").map((d) => d.params.message_id)).toContain(cardMsg);
    const card2 = shown();
    const card2Msg = msgSeq;
    sent = [];
    await press(TOM, `K:${cardId(card2)}:x`, card2Msg);
    expect(of("deleteMessage").map((d) => d.params.message_id)).toContain(card2Msg);
    expect(shown().text).toContain("<b>Сегодня</b>");
    expect(sends()).toHaveLength(0);
    expect(of("editMessageText").every((e) => e.params.message_id === screen)).toBe(true);
    expect(await screenOf(TOM)).toBe(screen);
  });

  it("если ниже экрана пришло напоминание, экран присылается заново внизу, а старый удаляется", async () => {
    const old = await screenOf(TOM);
    await call(TOM, "POST", "/reminders", { title: "Позвонить маме", rule: { type: "once", date: DAY, times: ["10:05"] } });
    await run(msk("10:05", DAY));
    expect(sends().some((m) => m.params.text.includes("Позвонить маме"))).toBe(true);
    sent = [];
    await dm(TOM, "📋 Дела на сегодня");
    expect(sends()).toHaveLength(1);
    expect(of("deleteMessage").map((d) => d.params.message_id)).toContain(old);
    expect(await screenOf(TOM)).not.toBe(old);
  });

  it("«Сделано» и «Отложить» убирают напоминание из чата; экран приходит без звука", async () => {
    await call(TOM, "POST", "/reminders", { title: "Выпить воды", rule: { type: "once", date: DAY, times: ["10:10"] } });
    await call(TOM, "POST", "/reminders", { title: "Размяться", rule: { type: "once", date: DAY, times: ["10:10"] } });
    sent = [];
    await run(msk("10:10", DAY));
    const notes = sends().map((m) => ({ text: m.params.text as string, data: m.params.reply_markup.inline_keyboard[0][0].callback_data as string }));
    const ids = new Map<string, number>();
    let seq = msgSeq - notes.length;
    for (const n of notes) ids.set(n.text.includes("Выпить воды") ? "water" : "stretch", ++seq);
    const water = notes.find((n) => n.text.includes("Выпить воды"))!;
    const stretch = notes.find((n) => n.text.includes("Размяться"))!;
    sent = [];
    await press(TOM, water.data, ids.get("water"));
    expect(of("deleteMessage").map((d) => d.params.message_id)).toContain(ids.get("water"));
    const screen = sends().at(-1)!.params;
    expect(screen.disable_notification).toBe(true);
    expect(screen.text).toMatch(/<b>Готово<\/b>[\s\S]*Выпить воды/);
    sent = [];
    await press(TOM, `z:${stretch.data.split(":")[1]}:30`, ids.get("stretch"));
    expect(last("answerCallbackQuery").text).toBe("Отложено на 30 мин");
    expect(of("deleteMessage").map((d) => d.params.message_id)).toEqual([ids.get("stretch")]);
  });
});

describe("просроченные дела, «На завтра» в «Изменить» и похвала без напоминания", () => {
  const UMA = 45;
  const D = "2027-02-01"; // понедельник
  const mk = async (title: string, rule: unknown) => (await call(UMA, "POST", "/reminders", { title, rule })).json.id as number;
  const openCard = async (rid: number) => {
    sent = [];
    await press(UMA, `C:${rid}`, await screenOf(UMA));
    return shown();
  };
  const rows = (m: any) => m.reply_markup.inline_keyboard.map((r: any[]) => r.map((b) => b.text));
  const ruleOf = async (rid: number) => (await call(UMA, "GET", `/reminders/${rid}`)).json.rule;

  it("дело без времени, отмеченное из карточки, хвалят над списком", async () => {
    now = msk("10:00", D);
    vi.setSystemTime(now);
    await dm(UMA, "/start");
    await press(UMA, "tz:Europe/Moscow");
    await call(UMA, "PUT", "/me/praise", { mode: "always", tone: "calm" });
    const rid = await mk("Полить цветы", { type: "once", date: D, allDay: true });
    const card = await openCard(rid);
    expect(rows(card)).toContainEqual(["➡️ На завтра", "🗓 На неделю", "🗂 В бэклог"]);
    expect(rows(card)).toContainEqual(["✅ Сделано", "✖️ Закрыть"]);
    claudeReply = "Цветы политы.";
    const calls = claudeCalls;
    await press(UMA, `K:${cardId(card)}:ok`, await screenOf(UMA));
    expect(claudeCalls).toBe(calls + 1);
    expect(shown().text).toMatch(/^✅ Полить цветы\n<i>Цветы политы\.<\/i>/);
  });

  it("вчерашнее дело без времени можно закрыть из карточки", async () => {
    await call(UMA, "PUT", "/me/praise", { mode: "off", tone: "calm" });
    const rid = await mk("Вынести мусор", { type: "once", date: D, allDay: true });
    await run(msk("00:10", "2027-02-02"));
    expect((await env.DB.prepare(`SELECT state FROM occurrences WHERE reminder_id = ?1`).bind(rid).first<{ state: string }>())!.state).toBe("missed");
    await run(msk("10:00", "2027-02-02"));
    const card = await openCard(rid);
    expect(card.text).toContain("⏰ Не отмечено 1 февраля — можно закрыть сейчас");
    // Следующий день после пропущенного — уже сегодня
    expect(rows(card)).toContainEqual(["📌 На сегодня", "🗓 На неделю", "🗂 В бэклог"]);
    expect(rows(card)).toContainEqual(["✅ Сделано", "✖️ Закрыть"]);
    await press(UMA, `K:${cardId(card)}:ok`, await screenOf(UMA));
    expect(last("answerCallbackQuery").text).toBe("Отмечено ✅");
    expect((await env.DB.prepare(`SELECT state FROM occurrences WHERE reminder_id = ?1`).bind(rid).first<{ state: string }>())!.state).toBe("done");
    // Старше недели — уже не предлагаем
    const old = await mk("Старое дело", { type: "once", date: "2027-02-05", allDay: true });
    await env.DB.prepare(`INSERT INTO occurrences (reminder_id, user_id, due_at, state, created_at) VALUES (?1, ?2, ?3, 'missed', ?3)`).bind(old, UMA, msk("00:00", "2027-01-20")).run();
    // Закрыть старый пропуск нельзя (дело на будущую дату ещё можно отметить заранее — это другая кнопка)
    expect(JSON.stringify((await openCard(old)).reply_markup)).not.toMatch(/:ok"/);
  });

  it("просроченное «📌 На сегодня» переносит на сегодня, и дело сразу ждёт отметки", async () => {
    const rid = await mk("Позвонить в банк", { type: "once", date: "2027-02-02", allDay: true });
    await run(msk("00:10", "2027-02-03"));
    await run(msk("11:00", "2027-02-03"));
    const card = await openCard(rid);
    expect(rows(card)).toContainEqual(["📌 На сегодня", "🗓 На неделю", "🗂 В бэклог"]);
    await press(UMA, `K:${cardId(card)}:gm`, await screenOf(UMA));
    expect(last("answerCallbackQuery").text).toBe("Перенесено на сегодня 📌");
    expect(await ruleOf(rid)).toEqual({ type: "once", date: "2027-02-03", allDay: true });
    expect((await env.DB.prepare(`SELECT state FROM occurrences WHERE reminder_id = ?1 ORDER BY id DESC`).bind(rid).first<{ state: string }>())!.state).toBe("active");
    // Сегодняшнее — по-прежнему на завтра
    const again = await openCard(rid);
    expect(rows(again)).toContainEqual(["➡️ На завтра", "🗓 На неделю", "🗂 В бэклог"]);
    await run(msk("10:00", "2027-02-02"));
  });

  it("переносы в карточке: «Завтра» с временем, из бэклога, «Неделя», «Бэклог»; у повторяющегося их нет", async () => {
    const bread = await mk("Купить хлеб", { type: "once", date: "2027-02-02", times: ["18:00"] });
    let card = await openCard(bread);
    // В «Изменить» переноса больше нет — он в самой карточке
    await press(UMA, `K:${cardId(card)}:em`, await screenOf(UMA));
    expect(rows(shown()).flat().join(" ")).not.toMatch(/Завтра|завтра/);
    card = await openCard(bread);
    await press(UMA, `K:${cardId(card)}:gm`, await screenOf(UMA));
    expect(last("answerCallbackQuery").text).toBe("Перенесено на завтра ➡️");
    expect(await ruleOf(bread)).toEqual({ type: "once", date: "2027-02-03", times: ["18:00"] });

    const someday = await mk("Псевдоскоп", { type: "once", backlog: true });
    card = await openCard(someday);
    await press(UMA, `K:${cardId(card)}:gm`, await screenOf(UMA));
    expect(await ruleOf(someday)).toEqual({ type: "once", date: "2027-02-03", allDay: true });
    card = await openCard(someday);
    await press(UMA, `K:${cardId(card)}:gw`, await screenOf(UMA));
    expect(await ruleOf(someday)).toEqual({ type: "once", date: "2027-02-01", week: true });
    card = await openCard(someday);
    await press(UMA, `K:${cardId(card)}:gb`, await screenOf(UMA));
    expect(await ruleOf(someday)).toEqual({ type: "once", backlog: true });

    // Повторяющееся: ни переносов, ни «Сделано», пока не пришло
    const daily = await mk("Зарядка", { type: "daily", times: ["07:00"] });
    card = await openCard(daily);
    expect(rows(card).flat().join(" ")).not.toMatch(/На завтра|На неделю|В бэклог|На сегодня/);
    expect(rows(card).at(-1)).toEqual(["✖️ Закрыть"]);
  });

  /** Список дня: «📋 Дела на сегодня», при back — на день назад */
  const dayList = async (uid: number, back = false) => {
    await dm(uid, "📋 Дела на сегодня");
    if (back) await press(uid, shown().reply_markup.inline_keyboard.flat().find((b: any) => String(b.text).startsWith("◀️")).callback_data, await screenOf(uid));
    return shown();
  };
  const cardFrom = async (uid: number, list: any, title: string) => {
    const n = list.text.split("\n").find((x: string) => x.includes(title)).match(/<b> ?(\d+)\.<\/b>/)[1];
    await press(uid, list.reply_markup.inline_keyboard.flat().find((x: any) => x.text === n).callback_data, await screenOf(uid));
    return shown();
  };
  const tap = async (uid: number, card: any, label: string) => {
    await press(uid, card.reply_markup.inline_keyboard.flat().find((b: any) => b.text === label).callback_data, await screenOf(uid));
    return last("answerCallbackQuery").text;
  };

  it("вчерашнее пропущенное дело, перенесённое в бэклог и оттуда на сегодня, во вчерашнем дне не остаётся", async () => {
    const U = 58;
    const D = "2027-03-01";
    now = msk("08:00", D);
    vi.setSystemTime(now);
    await dm(U, "/start");
    await press(U, "tz:Europe/Moscow");
    await call(U, "POST", "/reminders", { title: "Статья про додекаэдр", rule: { type: "once", date: D, allDay: true } });
    await run(msk("09:00", D));
    await run(msk("00:10", "2027-03-02"));
    await run(msk("10:00", "2027-03-02"));
    let card = await cardFrom(U, await dayList(U, true), "Статья про додекаэдр");
    expect(await tap(U, card, "🗂 В бэклог")).toBe("Перенесено в бэклог 🗂");
    expect((await dayList(U, true)).text).not.toContain("Статья про додекаэдр");
    // Из бэклога — на сегодня: сегодня есть, вчера по-прежнему нет
    await press(U, "bl", await screenOf(U));
    const b = sent.filter((m) => m.params.chat_id === U && String(m.params.text).startsWith("<b>🗂 Бэклог")).at(-1)!.params;
    card = await cardFrom(U, b, "Статья про додекаэдр");
    expect(await tap(U, card, "📌 На сегодня")).toBe("Перенесено на сегодня 📌");
    expect(listBody((await dayList(U)).text)).toContain("Статья про додекаэдр");
    expect((await dayList(U, true)).text).not.toContain("Статья про додекаэдр");
  });

  it("«На сегодня» у вчерашнего дела со временем, которое сегодня уже прошло, — сегодня в течение дня, а не завтра", async () => {
    const U = 59;
    const D = "2027-03-01";
    now = msk("08:00", D);
    vi.setSystemTime(now);
    await dm(U, "/start");
    await press(U, "tz:Europe/Moscow");
    const rid = (await call(U, "POST", "/reminders", { title: "Додекаэдр", rule: { type: "once", date: D, times: ["09:00"] } })).json.id as number;
    await run(msk("09:00", D));
    await run(msk("10:00", "2027-03-02"));
    const card = await cardFrom(U, await dayList(U, true), "Додекаэдр");
    expect(await tap(U, card, "📌 На сегодня")).toBe("Перенесено на сегодня 📌");
    expect((await call(U, "GET", `/reminders/${rid}`)).json.rule).toEqual({ type: "once", date: "2027-03-02", allDay: true });
    const today = listBody((await dayList(U)).text);
    expect(today).toMatch(/<b>В течение дня<\/b>\n[^\n]*Додекаэдр/);
    expect((await dayList(U, true)).text).not.toContain("Додекаэдр");
  });
});

describe("диалог под списком дня", () => {
  const VIC = 46;
  const D = "2027-03-01";

  it("фраза остаётся, под ней «⏳ Разбираю…», ниже черновик; по кнопке уходят все три, список не трогается", async () => {
    now = msk("10:00", D);
    vi.setSystemTime(now);
    await dm(VIC, "/start");
    await press(VIC, "tz:Europe/Moscow");
    await dm(VIC, "📋 Дела на сегодня");
    const screen = await screenOf(VIC);
    sent = [];
    claudeReply = reply(item({ title: "Позвонить маме", date: "2027-03-05", times: ["10:00"] }));
    const phrase = await dmN(VIC, "в пятницу в 10 позвонить маме");
    const sends = of("sendMessage").map((m) => m.params);
    expect(sends.map((m) => m.text)).toEqual(["⏳ Разбираю…", expect.stringContaining("Позвонить маме")]);
    expect(sends.every((m) => m.disable_notification)).toBe(true);
    const thinking = phrase + 1;
    const dialog = (await dialogOf(VIC))!;
    expect(dialog).toBe(phrase + 2);
    // До ответа ничего не удаляется: ни фраза, ни «Разбираю…», ни список
    expect(of("deleteMessage")).toHaveLength(0);
    expect(of("editMessageText").filter((e) => e.params.message_id === screen)).toHaveLength(0);

    // Сохранить: фраза, «Разбираю…» и черновик удаляются, список обновляется на месте
    const draftId = sends[1].reply_markup.inline_keyboard[0][0].callback_data.split(":")[1];
    sent = [];
    await press(VIC, `c:${draftId}`, dialog);
    expect(of("deleteMessage").map((d) => d.params.message_id).sort()).toEqual([phrase, thinking, dialog].sort());
    expect(last("editMessageText").message_id).toBe(screen);
    expect(await dialogOf(VIC)).toBeNull();
    expect(await screenOf(VIC)).toBe(screen);
    expect(of("sendMessage")).toHaveLength(0);
  });

  it("новая фраза при открытом черновике: старый черновик уходит сразу, фразы копятся; «✖️ Отмена» убирает всё", async () => {
    claudeReply = reply(item({ title: "Купить молоко", date: "2027-03-02", times: ["09:00"] }));
    const p1 = await dmN(VIC, "завтра в 9 купить молоко");
    const dialog = (await dialogOf(VIC))!;
    sent = [];
    claudeReply = unclear("Когда напомнить?");
    const p2 = await dmN(VIC, "полить цветы");
    expect(of("deleteMessage").map((d) => d.params.message_id)).toEqual([dialog]);
    const q = (await dialogOf(VIC))!;
    expect(q).toBe(msgSeq);
    expect(shown().text).toBe("Когда сделать?\n\n• Полить цветы");
    expect(shown().reply_markup.inline_keyboard.flat().map((b: any) => b.text)).toContain("✖️ Отмена");
    sent = [];
    await press(VIC, "dlx", q);
    expect(of("deleteMessage").map((d) => d.params.message_id).sort()).toEqual([p1, p1 + 1, p2, p2 + 1, q].sort());
    expect(await dialogOf(VIC)).toBeNull();
  });

  it("сразу ответ без черновика («что у меня завтра?») — фраза и «Разбираю…» уходят сразу", async () => {
    claudeReply = act({ action: "agenda", date: "2027-03-02", agenda_days: 1 });
    sent = [];
    const phrase = await dmN(VIC, "что у меня завтра?");
    expect(of("deleteMessage").map((d) => d.params.message_id).sort()).toEqual([phrase, phrase + 1].sort());
    expect(await dialogOf(VIC)).toBeNull();
  });
});

describe("кольцо Pebble Index 01", () => {
  const WES = 47;
  const D = "2027-03-10";
  let key = "";
  const ring = (k: string, fields: Record<string, string>, delivery?: string) => {
    const form = new FormData();
    for (const [n, v] of Object.entries(fields)) form.append(n, v);
    return app.request(`/bot/ring/${k}`, { method: "POST", body: form, headers: { "X-Index-Webhook-Version": "1", ...(delivery ? { "X-Index-Delivery": delivery } : {}) } }, env);
  };
  const keyFrom = (text: string) => /\/bot\/ring\/([A-Za-z0-9_-]+)/.exec(text)![1];
  const backlogTitles = async () => {
    const { results } = await env.DB.prepare(
      `SELECT r.title, c.name FROM reminders r LEFT JOIN categories c ON c.id = r.category_id WHERE r.user_id = ?1 AND r.deleted_at IS NULL AND r.rule LIKE '%"backlog":true%'`,
    ).bind(WES).all<{ title: string; name: string | null }>();
    return Promise.all(results.map(async (r) => [await plain(WES, r.title), r.name ? await plain(WES, r.name) : null]));
  };

  it("/ring присылает личную ссылку; сказанное в кольцо сразу попадает в бэклог «💍 С кольца»", async () => {
    now = msk("10:00", D);
    vi.setSystemTime(now);
    await dm(WES, "/start");
    await press(WES, "tz:Europe/Moscow");
    sent = [];
    await dm(WES, "/ring");
    const m = last("sendMessage");
    expect(m.text).toContain("Webhook");
    key = keyFrom(m.text);
    expect(key.length).toBeGreaterThanOrEqual(24);

    sent = [];
    const res = await ring(key, { transcription: "купить батарейки.", recordedAt: String(now), client: "ring" }, "d1");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, saved: 1 });
    expect(await backlogTitles()).toEqual([["Купить батарейки", "💍 С кольца"]]);
    const note = last("sendMessage");
    expect(note.text).toBe("💍 В бэклог:\n• Купить батарейки");
    expect(note.disable_notification).toBe(true);

    // Та же запись повторно — не задваивается
    sent = [];
    expect(await (await ring(key, { transcription: "купить батарейки" }, "d1")).json()).toMatchObject({ duplicate: true });
    expect(of("sendMessage")).toHaveLength(0);
    expect(await backlogTitles()).toHaveLength(1);
  });

  it("одна запись — одно дело, даже с запятыми; пустая запись — «Не расслышал»; чужой ключ — 404", async () => {
    const calls = claudeCalls;
    sent = [];
    await ring(key, { transcription: "Проверка связи: 1, 3, 3, 7." }, "d2");
    expect(claudeCalls).toBe(calls);
    expect((await backlogTitles()).map((t) => t[0]).sort()).toEqual(["Купить батарейки", "Проверка связи: 1, 3, 3, 7"]);
    expect(last("sendMessage").text).toBe("💍 В бэклог:\n• Проверка связи: 1, 3, 3, 7");
    // Категория «С кольца» одна, Claude её не предлагают
    expect((await env.DB.prepare(`SELECT COUNT(*) AS n FROM categories WHERE user_id = ?1`).bind(WES).first<{ n: number }>())!.n).toBe(1);

    sent = [];
    await ring(key, { recordedAt: String(now) }, "d3");
    expect(last("sendMessage").text).toContain("Не расслышал");

    expect((await ring("x".repeat(32), { transcription: "взлом" }, "d4")).status).toBe(404);
  });

  it("«Send test event» не добавляет дело, а подтверждает подключение", async () => {
    sent = [];
    const form = new FormData();
    form.append("transcription", "This is a test event");
    form.append("test", "true");
    const res = await app.request(`/bot/ring/${key}`, { method: "POST", body: form, headers: { "X-Index-Test": "true", "X-Index-Trigger": "test-event", "X-Index-Delivery": "t1" } }, env);
    expect(await res.json()).toMatchObject({ ok: true, test: true });
    expect(last("sendMessage").text).toContain("Кольцо подключено");
    expect((await backlogTitles()).map((t) => t[0])).not.toContain("This is a test event");
  });

  it("«🔄 Новая ссылка» — старая перестаёт работать", async () => {
    sent = [];
    await dm(WES, "/ring");
    const msgId = 777;
    await press(WES, "ringnew", msgId);
    const fresh = keyFrom(last("editMessageText").text);
    expect(fresh).not.toBe(key);
    expect((await ring(key, { transcription: "старое" }, "d5")).status).toBe(404);
    expect((await ring(fresh, { transcription: "новое" }, "d6")).status).toBe(200);
  });
});

describe("выполненное разовое дело не мешает создать такое же", () => {
  const XAN = 48;
  const D = "2027-04-14";

  it("в списке для модели закрытые разовые дела помечены «(выполнено)», пропущенные — «(прошло)»", async () => {
    now = msk("08:00", D);
    vi.setSystemTime(now);
    await dm(XAN, "/start");
    await press(XAN, "tz:Europe/Moscow");
    const ids: number[] = [];
    for (const title of ["Помедитировать", "Погладить рубашки", "Купить хлеб"]) {
      const r = await call(XAN, "POST", "/reminders", { title, rule: { type: "once", date: D, times: ["20:00"] } });
      expect(r.status).toBe(200);
      ids.push(r.json.id);
    }
    expect(ids.length).toBe(3);
    const [med, iron] = ids;
    await env.DB.prepare(`INSERT OR IGNORE INTO occurrences (reminder_id, user_id, due_at, state, created_at) VALUES (?1, ?2, ?3, 'pending', ?3)`).bind(med, XAN, now).run();
    await env.DB.prepare(`INSERT OR IGNORE INTO occurrences (reminder_id, user_id, due_at, state, created_at) VALUES (?1, ?2, ?3, 'pending', ?3)`).bind(iron, XAN, now).run();
    await env.DB.prepare(`UPDATE occurrences SET state = 'done', done_at = ?2 WHERE reminder_id = ?1`).bind(med, now).run();
    await env.DB.prepare(`UPDATE occurrences SET state = 'missed' WHERE reminder_id = ?1`).bind(iron).run();

    claudeReply = unclear("Когда?");
    await dm(XAN, "помедитировать");
    const prompt = claudeBody.messages[0].content as string;
    expect(prompt).toMatch(new RegExp(`#${med} «Помедитировать» — [^\\n]*\\(выполнено\\)`));
    expect(prompt).toMatch(new RegExp(`#${iron} «Погладить рубашки» — [^\\n]*\\(прошло\\)`));
    expect(prompt).not.toMatch(/«Купить хлеб» — [^\n]*\((выполнено|прошло)\)/);
    expect(claudeBody.system?.[0]?.text ?? JSON.stringify(claudeBody.system)).toContain("(выполнено)");
  });
});

describe("дело без срока: бот спрашивает «когда?», а не решает за человека", () => {
  const YAN = 49;
  const D = "2027-04-20";

  it("Claude отправил дело в бэклог без слова «бэклог» — бот спрашивает «когда?» с четырьмя кнопками", async () => {
    now = msk("10:00", D);
    vi.setSystemTime(now);
    await dm(YAN, "/start");
    await press(YAN, "tz:Europe/Moscow");
    claudeReply = reply(item({ title: "Foldlet: Сделать разговорник исландского языка", type: "backlog" }));
    sent = [];
    await dm(YAN, "Foldlet: Сделать разговорник исландского языка");
    const q = shown();
    expect(q.text).toBe("Когда сделать?\n\n• Foldlet: Сделать разговорник исландского языка");
    expect(q.reply_markup.inline_keyboard.flat().map((b: any) => b.text)).toEqual(["📌 Сегодня", "🗓 На этой неделе", "🗂 В бэклог", "✖️ Отмена"]);
    expect(claudeBody.system).toContain("Never drop project or context prefixes");
    await press(YAN, "tdy", (await dialogOf(YAN))!);
    expect(last("answerCallbackQuery").text).toBe("Добавлено на сегодня 📌");
    const id = await reminderIdByTitle(YAN, "Foldlet: Сделать разговорник исландского языка");
    expect((await call(YAN, "GET", `/reminders/${id}`)).json.rule).toEqual({ type: "once", date: D, allDay: true });
  });

  it("со словом «когда-нибудь» — сразу черновик в бэклог", async () => {
    claudeReply = reply(item({ title: "Выучить латынь", type: "backlog" }));
    sent = [];
    await dm(YAN, "выучить латынь как-нибудь");
    expect(shown().text).toContain("Понял так — в бэклог");
  });
});

describe("фраза, которую модель не поняла, — тоже вопрос «когда?»", () => {
  const ZOE = 50;
  const D = "2027-04-22";
  const TEXT = "Добавить в чатик бота функцию чтобы он генерировал картинку вместе с результатами теста";

  it("вместо «Не понял, что сделать» — четыре кнопки, название — весь текст (87 символов)", async () => {
    now = msk("10:00", D);
    vi.setSystemTime(now);
    await dm(ZOE, "/start");
    await press(ZOE, "tz:Europe/Moscow");
    claudeReply = act({ action: "unclear", question: null, undated: [] });
    sent = [];
    await dm(ZOE, TEXT);
    const q = shown();
    expect(q.text).not.toContain("Не понял");
    expect(q.text).toBe(`Когда сделать?\n\n• ${TEXT}`);
    expect(q.reply_markup.inline_keyboard.flat().map((b: any) => b.text)).toEqual(["📌 Сегодня", "🗓 На этой неделе", "🗂 В бэклог", "✖️ Отмена"]);
    await press(ZOE, "tbl", (await dialogOf(ZOE))!);
    expect(last("answerCallbackQuery").text).toBe("Добавлено в бэклог 🗂");
    expect(await reminderIdByTitle(ZOE, TEXT)).toBeGreaterThan(0);
  });

  it("«создать» без дел (модель не вернула пунктов) — тоже вопрос «когда?»", async () => {
    claudeReply = act({ action: "create", question: null, undated: [] });
    sent = [];
    await dm(ZOE, "Купить новые струны для гитары");
    expect(shown().text).toBe("Когда сделать?\n\n• Купить новые струны для гитары");
  });
});

describe("название дела без срока — дословно", () => {
  const LEO = 51;
  const TEXT = "Написать менеджеру из Лемана Про о том что электрик со мной ещё не связывался";

  it("модель пересказала фразу — бот берёт текст человека и сам пишет вопрос с этим названием", async () => {
    now = msk("23:37", "2027-04-25");
    vi.setSystemTime(now);
    await dm(LEO, "/start");
    await press(LEO, "tz:Europe/Moscow");
    claudeReply = act({ action: "unclear", question: "Когда напомнить написать менеджеру из Лемана? Можно сделать сегодня.", undated: ["Написать менеджеру из Лемана о том, что электрик с ним ещё не связывался"] });
    await dm(LEO, TEXT);
    expect(shown().text).toBe(`Когда сделать?\n\n• ${TEXT}`);
    expect(claudeBody.system).toContain('"со мной" stays «со мной»');
    await press(LEO, "twk", (await dialogOf(LEO))!);
    expect(await reminderIdByTitle(LEO, TEXT)).toBeGreaterThan(0);
  });

  it("несколько дел — названия от модели, списком в вопросе", async () => {
    claudeReply = act({ action: "unclear", question: "Когда?", undated: ["Купить хлеб", "Позвонить Ане"] });
    await dm(LEO, "купить хлеб, позвонить Ане");
    expect(shown().text).toBe("Когда сделать?\n\n• Купить хлеб\n• Позвонить Ане");
  });
});

describe("дубль незакрытого дела — кнопки", () => {
  const MAX = 52;
  const D = "2027-04-28";
  const TEXT = "Спросить на техосмотре почему у меня в машине срабатывает автозапуск когда я вынимаю ремень безопасности";
  let old = 0;

  it("бот сам пишет, какое дело уже есть, и даёт перенести старое, открыть его или создать новое", async () => {
    now = msk("01:03", D);
    vi.setSystemTime(now);
    await dm(MAX, "/start");
    await press(MAX, "tz:Europe/Moscow");
    old = (await call(MAX, "POST", "/reminders", { title: TEXT, rule: { type: "once", backlog: true } })).json.id;
    claudeReply = act({ action: "unclear", same_as: old, undated: [TEXT] });
    const phrase = await dmN(MAX, TEXT);
    expect(claudeBody.system).toContain("same_as");
    const q = shown();
    expect(q.text).toBe(`Такое дело уже есть:\n\n<b>${TEXT}</b> — в бэклоге`);
    expect(q.reply_markup.inline_keyboard.flat().map((b: any) => b.text)).toEqual(["📌 Старое — на сегодня", "🗓 Старое — на неделю", "📂 Открыть старое", "➕ Создать новое", "✖️ Отмена"]);
    const dialog = (await dialogOf(MAX))!;
    sent = [];
    await press(MAX, `dpt:${old}`, dialog);
    expect(last("answerCallbackQuery").text).toBe("Взято на сегодня 📌");
    expect((await call(MAX, "GET", `/reminders/${old}`)).json.rule).toEqual({ type: "once", date: D, allDay: true });
    expect(of("deleteMessage").map((d) => d.params.message_id)).toEqual(expect.arrayContaining([phrase, phrase + 1, dialog]));
    expect(await dialogOf(MAX)).toBeNull();
  });

  it("«➕ Создать новое» — следом «Когда сделать?» с тем же названием", async () => {
    claudeReply = act({ action: "unclear", same_as: old, undated: [TEXT] });
    await dm(MAX, TEXT);
    const dialog = (await dialogOf(MAX))!;
    await press(MAX, "dpn", dialog);
    expect(shown().text).toBe(`Когда сделать?\n\n• ${TEXT}`);
    const q = (await dialogOf(MAX))!;
    await press(MAX, "tbl", q);
    expect(last("answerCallbackQuery").text).toBe("Добавлено в бэклог 🗂");
    const { results } = await env.DB.prepare(`SELECT id FROM reminders WHERE user_id = ?1 AND deleted_at IS NULL`).bind(MAX).all();
    expect(results).toHaveLength(2);
  });

  it("у повторяющегося дела нет кнопок переноса; «Открыть старое» — его карточка", async () => {
    const daily = (await call(MAX, "POST", "/reminders", { title: "Зарядка", rule: { type: "daily", every: 1, times: ["07:00"] } })).json.id;
    claudeReply = act({ action: "unclear", same_as: daily, undated: ["Зарядка"] });
    await dm(MAX, "зарядка");
    expect(shown().reply_markup.inline_keyboard.flat().map((b: any) => b.text)).toEqual(["📂 Открыть старое", "➕ Создать новое", "✖️ Отмена"]);
    await press(MAX, `dpo:${daily}`, (await dialogOf(MAX))!);
    expect(shown().text).toContain("Зарядка");
    expect(await dialogOf(MAX)).toBeNull();
  });
});

describe("настойчивый режим — только у дел со временем", () => {
  const NED = 53;
  const D = "2027-05-03";

  it("у дела без времени нет строки и кнопки, режим выключается; со временем — есть", async () => {
    now = msk("10:00", D);
    vi.setSystemTime(now);
    await dm(NED, "/start");
    await press(NED, "tz:Europe/Moscow");
    const allDay = (await call(NED, "POST", "/reminders", { title: "Постирать", rule: { type: "once", date: D, allDay: true }, nagEvery: 10, nagMax: 5 })).json.id;
    const nag = await env.DB.prepare(`SELECT nag_every FROM reminders WHERE id = ?1`).bind(allDay).first<{ nag_every: number | null }>();
    expect(nag?.nag_every).toBeNull();

    await press(NED, `C:${allDay}`);
    const card = shown();
    expect(card.text).not.toContain("Настойчив");
    // У разового дела строка «Ближайшее» не повторяет дату
    expect(card.text).not.toContain("Ближайшее");
    const cardNo = /K:(\d+):/.exec(JSON.stringify(card.reply_markup))![1];
    await press(NED, `K:${cardNo}:em`, await screenOf(NED));
    expect(shown().reply_markup.inline_keyboard.flat().map((b: any) => b.text).join(" ")).not.toContain("Настойчивый");

    const timed = (await call(NED, "POST", "/reminders", { title: "Позвонить", rule: { type: "once", date: D, times: ["18:00"] } })).json.id;
    await press(NED, `C:${timed}`);
    expect(shown().text).toContain("🔁 Настойчивый режим выключен");
  });
});

describe("«Сделано» у дела, которое ещё не пришло", () => {
  const OLA = 54;
  const D = "2027-05-10";

  it("дело на весь день до утра и дело со временем отмечаются заранее, напоминание не приходит", async () => {
    now = msk("01:10", D);
    vi.setSystemTime(now);
    await dm(OLA, "/start");
    await press(OLA, "tz:Europe/Moscow");
    const allDay = (await call(OLA, "POST", "/reminders", { title: "Проверить статус", rule: { type: "once", date: D, allDay: true } })).json.id;
    const timed = (await call(OLA, "POST", "/reminders", { title: "Позвонить маме", rule: { type: "once", date: D, times: ["18:00"] } })).json.id;
    const daily = (await call(OLA, "POST", "/reminders", { title: "Зарядка", rule: { type: "daily", times: ["08:00"] } })).json.id;

    // У повторяющегося — кнопки нет
    await press(OLA, `C:${daily}`);
    expect(shown().reply_markup.inline_keyboard.flat().map((b: any) => b.text)).not.toContain("✅ Сделано");

    for (const id of [allDay, timed]) {
      await press(OLA, `C:${id}`);
      const btn = shown().reply_markup.inline_keyboard.flat().find((b: any) => b.text === "✅ Сделано");
      expect(btn.callback_data).toMatch(/:ea$/);
      await press(OLA, btn.callback_data, await screenOf(OLA));
      // Повторное нажатие на ту же кнопку ничего не ломает
      await press(OLA, btn.callback_data, await screenOf(OLA));
    }
    const done = await env.DB.prepare(`SELECT COUNT(*) AS n FROM occurrences WHERE reminder_id IN (?1, ?2) AND state = 'done'`).bind(allDay, timed).first<{ n: number }>();
    expect(done?.n).toBe(2);

    // Оба — в «Готово», а не в планах на день
    await dm(OLA, "📋 Дела на сегодня");
    const plan = lastShownTo(OLA).text as string;
    const ready = plan.split("<b>Готово</b>")[1] ?? "";
    expect(ready).toContain("Проверить статус");
    expect(ready).toContain("Позвонить маме");
    expect(plan.split("<b>Готово</b>")[0]).not.toContain("Проверить статус");
    expect(plan.split("<b>Готово</b>")[0]).not.toContain("Позвонить маме");

    // Утро и вечер — напоминания не приходят
    sent = [];
    await run(msk("09:00", D));
    await run(msk("18:00", D));
    expect(of("sendMessage").filter((m) => /Проверить статус|Позвонить маме/.test(m.params.text ?? ""))).toHaveLength(0);
  });
});

describe("значок и номер дела в списке — ссылка на карточку", () => {
  const PIA = 55;
  const D = "2027-05-17";

  it("ссылка из списка дня и из бэклога открывает карточку, а /start убирается из чата", async () => {
    now = msk("10:00", D);
    vi.setSystemTime(now);
    await dm(PIA, "/start");
    await press(PIA, "tz:Europe/Moscow");
    const today = (await call(PIA, "POST", "/reminders", { title: "Полить фикус", rule: { type: "once", date: D, allDay: true } })).json.id;
    const later = (await call(PIA, "POST", "/reminders", { title: "Выучить танго", rule: { type: "once", backlog: true } })).json.id;

    await dm(PIA, "📋 Дела на сегодня");
    const list = shown().rawText as string;
    const href = new RegExp(`<a href="https://t\\.me/test_bot\\?start=(o_\\d+_${today})">[^<]*<b>[^<]*1\\.</b></a> Полить фикус`).exec(list);
    expect(href).not.toBeNull();

    sent = [];
    const msgId = await dmN(PIA, `/start ${href![1]}`);
    expect(of("deleteMessage").some((m) => m.params.message_id === msgId)).toBe(true);
    expect(shown().text).toContain("<b>Полить фикус</b>");
    expect(JSON.stringify(shown().reply_markup)).toContain("✏️ Изменить");

    await dm(PIA, "🗂 Бэклог");
    const bl = /start=(y_\d+_\d+)">/.exec(shown().rawText)![1];
    expect(bl.endsWith(`_${later}`)).toBe(true);
    await dmN(PIA, `/start ${bl}`);
    expect(shown().text).toContain("<b>Выучить танго</b>");
    expect(JSON.stringify(shown().reply_markup)).toContain("📌 На сегодня");

    // Чужое или удалённое дело не открывается
    await dmN(PIA, `/start o_1_999999`);
    expect(shown().text).toContain("Этого дела больше нет");
  });
});

describe("«✖️ Закрыть» под напоминанием", () => {
  const LEV = 60;
  const D = "2027-06-07";
  const note = (title: string) => {
    const all = of("sendMessage").filter((m) => m.params.chat_id === LEV);
    const i = all.findIndex((m) => m.params.text.includes(title));
    const kb = all[i].params.reply_markup.inline_keyboard as { text: string; callback_data: string }[][];
    return { kb, msg: msgSeq - all.length + 1 + i, close: kb.at(-1)![0] };
  };
  const occOf = (id: number) => env.DB.prepare(`SELECT state, message_id, fire_at FROM occurrences WHERE reminder_id = ?1`).bind(id).first<any>();

  it("убирает сообщение, а дело остаётся неотмеченным в списке дня", async () => {
    now = msk("08:00", D);
    vi.setSystemTime(now);
    await dm(LEV, "/start");
    await press(LEV, "tz:Europe/Moscow");
    const id = (await call(LEV, "POST", "/reminders", { title: "Полить кактус", rule: { type: "once", date: D, allDay: true } })).json.id;
    sent = [];
    await run(msk("09:00", D));
    const n = note("Полить кактус");
    expect(n.kb.map((r) => r.map((b) => b.text))).toEqual([["✅ Сделано", "➡️ На завтра"], ["✖️ Закрыть"]]);
    sent = [];
    await press(LEV, n.close.callback_data, n.msg);
    expect(of("deleteMessage").map((d) => d.params.message_id)).toEqual([n.msg]);
    expect(of("sendMessage")).toHaveLength(0);
    expect(await occOf(id)).toMatchObject({ state: "active", message_id: null });
    await dm(LEV, "📋 Дела на сегодня");
    expect(shown().text.split("<b>Готово</b>")[0]).toContain("Полить кактус");
  });

  it("повтор настойчивого дела всё равно приходит", async () => {
    const id = (await call(LEV, "POST", "/reminders", { title: "Принять таблетку", rule: { type: "once", date: D, times: ["12:00"] }, nagEvery: 10, nagMax: 3 })).json.id;
    sent = [];
    await run(msk("12:00", D));
    const n = note("Принять таблетку");
    await press(LEV, n.close.callback_data, n.msg);
    expect((await occOf(id)).fire_at).toBe(msk("12:10", D));
    sent = [];
    await run(msk("12:10", D));
    expect(of("sendMessage").filter((m) => m.params.text.includes("Принять таблетку"))).toHaveLength(1);
  });

  it("сообщение удалённого дела тоже закрывается", async () => {
    sent = [];
    await press(LEV, "q:999999", 4242);
    expect(of("deleteMessage").map((d) => d.params.message_id)).toEqual([4242]);
  });
});

describe("команды исчезают из чата, /keys возвращает кнопки", () => {
  const NINA = 61;
  const deleted = () => of("deleteMessage").map((d) => d.params.message_id);

  it("команда и «Обратная связь» удаляются после ответа", async () => {
    await dm(NINA, "/start");
    await press(NINA, "tz:Europe/Moscow");
    for (const cmd of ["/start", "/app", "/help", "/tz", "/privacy", "/ring", "/measure", "/read", "/delete_me", "💬 Обратная связь"]) {
      sent = [];
      const id = await dmN(NINA, cmd);
      expect(deleted(), cmd).toEqual([id]);
      const order = sent.map((m: any) => m.method);
      expect(order.indexOf("sendMessage"), cmd).toBeGreaterThanOrEqual(0);
      expect(order.lastIndexOf("deleteMessage"), cmd).toBeGreaterThan(order.indexOf("sendMessage"));
    }
    // Экранная команда удаляется один раз
    sent = [];
    const id = await dmN(NINA, "📋 Дела на сегодня");
    expect(deleted().filter((d) => d === id)).toHaveLength(1);
  });

  it("незнакомая команда: в ответе видно, что набрано", async () => {
    sent = [];
    const id = await dmN(NINA, "/todya");
    expect(last("sendMessage").text).toContain("Не знаю команды /todya");
    expect(deleted()).toEqual([id]);
  });

  it("/keys присылает кнопки короткой строкой, прежнюю строку убирает", async () => {
    sent = [];
    const a = await dmN(NINA, "/keys");
    const m = last("sendMessage");
    expect(m.text).toBe("⌨️ Кнопки на месте. Не удаляйте это сообщение, иначе они пропадут.");
    expect(m.disable_notification).toBe(true);
    expect(m.reply_markup.keyboard.flat().map((b: any) => b.text)).toEqual(["📋 Дела на сегодня", "🗂 Бэклог", "🛒 Покупки", "💬 Обратная связь"]);
    expect(deleted()).toEqual([a]);
    const line = msgSeq;
    sent = [];
    const b = await dmN(NINA, "/keys");
    expect(deleted()).toEqual([line, b]);
  });
});

describe("«🛒 Покупки»", () => {
  const ZOYA = 62;
  const D = "2027-06-14";
  const names = () => (shown().reply_markup?.inline_keyboard ?? []).flat().map((b: any) => b.text as string);
  const btn = (t: string) => shown().reply_markup.inline_keyboard.flat().find((b: any) => b.text.includes(t)).callback_data as string;
  const tap = async (t: string) => press(ZOYA, btn(t), (await screenOf(ZOYA))!);
  const reminders = async () => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM reminders WHERE user_id = ?1`).bind(ZOYA).first<any>()).n;

  it("на вкладке текст сразу становится покупками, экран меняется на месте", async () => {
    now = msk("10:00", D);
    vi.setSystemTime(now);
    await dm(ZOYA, "/start");
    await press(ZOYA, "tz:Europe/Moscow");
    await dmN(ZOYA, "🛒 Покупки");
    expect(shown().text).toContain("пока пусто");
    const screen = await screenOf(ZOYA);
    const before = await reminders();
    sent = [];
    const id = await dmN(ZOYA, "молоко 3,2%, яйца\n- хлеб\n1.5 л воды");
    expect(of("deleteMessage").map((d) => d.params.message_id)).toEqual([id]);
    expect(of("sendMessage")).toHaveLength(0);
    expect(await screenOf(ZOYA)).toBe(screen);
    expect(names()).toEqual(["⬜ Молоко 3,2%", "⬜ Яйца", "⬜ Хлеб", "⬜ 1.5 л воды"]);
    expect(shown().text).toContain("осталось 4 из 4");
    expect(await reminders()).toBe(before);
  });

  it("отметка ставится и снимается на месте, купленное убирается", async () => {
    await dmN(ZOYA, "🛒 Покупки");
    await tap("Яйца");
    expect(names()).toEqual(["⬜ Молоко 3,2%", "✅ Яйца", "⬜ Хлеб", "⬜ 1.5 л воды", "🧹 Убрать купленное"]);
    expect(shown().text).toContain("осталось 3 из 4");
    await tap("Яйца");
    expect(names()).toHaveLength(4);
    await tap("Яйца");
    await tap("Хлеб");
    // Купленное снова понадобилось, а то, что уже в списке, не дублируется
    await dmN(ZOYA, "хлеб, молоко 3,2%");
    expect(names()).toEqual(["⬜ Молоко 3,2%", "✅ Яйца", "⬜ Хлеб", "⬜ 1.5 л воды", "🧹 Убрать купленное"]);
    await tap("Убрать купленное");
    expect(names()).toEqual(["⬜ Молоко 3,2%", "⬜ Хлеб", "⬜ 1.5 л воды"]);
  });

  it("чужую покупку отметить нельзя; название в базе зашифровано", async () => {
    const row = await env.DB.prepare(`SELECT id, title FROM shopping WHERE user_id = ?1 LIMIT 1`).bind(ZOYA).first<any>();
    expect(row.title).not.toContain("Молоко");
    await press(61, `H:${row.id}`, 1);
    expect((await env.DB.prepare(`SELECT bought_at FROM shopping WHERE id = ?1`).bind(row.id).first<any>()).bought_at).toBeNull();
  });

  const shopAt = async () => (await env.DB.prepare(`SELECT shop_at FROM users WHERE id = ?1`).bind(ZOYA).first<any>()).shop_at;
  const count = async () => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM shopping WHERE user_id = ?1`).bind(ZOYA).first<any>()).n;

  it("режим кончается на другой вкладке, после команды и через час", async () => {
    expect(await shopAt()).toBeTruthy();
    await dmN(ZOYA, "📋 Дела на сегодня");
    expect(await shopAt()).toBeNull();
    await dmN(ZOYA, "🛒 Покупки");
    await dmN(ZOYA, "/app");
    expect(await shopAt()).toBeNull();
    await dmN(ZOYA, "🛒 Покупки");
    now += 61 * 60_000;
    vi.setSystemTime(now);
    const n = await count();
    await dmN(ZOYA, "позвонить маме");
    expect(await count()).toBe(n);
  });

  it("«В покупки: …» работает с любого экрана", async () => {
    await dmN(ZOYA, "📋 Дела на сегодня");
    const n = await count();
    await dmN(ZOYA, "Добавь в покупки: сыр, масло");
    expect(await count()).toBe(n + 2);
    expect(shown().text).toContain("🛒 Покупки");
    expect(names()).toContain("⬜ Сыр");
  });

  it("убранных команд больше нет", async () => {
    for (const c of ["today", "backlog", "feedback"]) {
      await dmN(ZOYA, `/${c}`);
      expect(last("sendMessage").text).toContain(`Не знаю команды /${c}`);
    }
  });
});

describe("оценка времени", () => {
  const IGOR = 63;
  const D = "2027-06-21";
  const head = () => (shown().text as string).split("\n")[0];
  const ids: Record<string, number> = {};
  const cardOf = async (title: string) => {
    await dm(IGOR, "📋 Дела на сегодня");
    const list = { msg: (await screenOf(IGOR))!, day: Math.floor(Date.parse(D) / 86_400_000) };
    await press(IGOR, `O:${list.day}:${ids[title]}`, list.msg);
    return { card: shown(), msg: msgSeq, list: list.msg };
  };
  const estimate = async (title: string, label: string) => {
    const { card, msg } = await cardOf(title);
    const b = card.reply_markup.inline_keyboard[1].find((x: any) => x.text.replace("✓ ", "") === label);
    await press(IGOR, b.callback_data, msg);
    return of("editMessageText").filter((m) => m.params.message_id === msg).at(-1)!.params.reply_markup.inline_keyboard[1].map((x: any) => x.text);
  };

  it("ставится одним нажатием, видна в списке и складывается в заголовке", async () => {
    now = msk("10:00", D);
    vi.setSystemTime(now);
    await dm(IGOR, "/start");
    await press(IGOR, "tz:Europe/Moscow");
    const add = async (title: string, rule: object) => (ids[title] = (await call(IGOR, "POST", "/reminders", { title, rule })).json.id);
    await add("Статья", { type: "once", date: D, allDay: true });
    await add("Документы", { type: "once", date: D, times: ["15:00"] });
    await add("Уборка", { type: "once", date: D, week: true });
    await add("Починить велосипед", { type: "once", backlog: true });

    await dm(IGOR, "📋 Дела на сегодня");
    expect(head()).not.toContain("⏱");
    expect(await estimate("Статья", "1ч")).toEqual(["15м", "30м", "✓ 1ч", "2ч", "4ч", "0"]);
    // Список над карточкой обновился сразу
    expect(of("editMessageText").some((m) => m.params.text.includes("⏱ 1 ч + ?"))).toBe(true);
    await estimate("Документы", "30м");
    // Дело на неделю показывает оценку, но в сумму дня не входит
    await estimate("Уборка", "4ч");
    await dm(IGOR, "📋 Дела на сегодня");
    expect(head()).toContain("· ⏱ 1 ч 30 м");
    expect(head()).not.toContain("?");
    expect(shown().text).toMatch(/Статья · 1ч\n[\s\S]*Документы · 30м\n[\s\S]*Уборка · 4ч/);
  });

  it("отмеченное дело уходит из суммы, повторное нажатие убирает оценку, перенос её сохраняет", async () => {
    const { card, msg } = await cardOf("Статья");
    await press(IGOR, card.reply_markup.inline_keyboard.flat().find((b: any) => b.text === "✅ Сделано").callback_data, msg);
    await dm(IGOR, "📋 Дела на сегодня");
    expect(head()).toContain("· ⏱ 30 м");
    const doc = await cardOf("Документы");
    await press(IGOR, doc.card.reply_markup.inline_keyboard.flat().find((b: any) => b.text === "🗂 В бэклог").callback_data, doc.msg);
    await dm(IGOR, "🗂 Бэклог");
    expect(shown().text).toContain("Документы · 30м");
    expect(await estimate("Уборка", "4ч")).toEqual(["15м", "30м", "1ч", "2ч", "4ч", "0"]);
    expect((await env.DB.prepare(`SELECT estimate FROM reminders WHERE id = ?1`).bind(ids["Уборка"]).first<any>()).estimate).toBeNull();
  });

  it("«0» — дело на контроле: ни времени, ни «+ ?» в сумме", async () => {
    const add = async (title: string) => (ids[title] = (await call(IGOR, "POST", "/reminders", { title, rule: { type: "once", date: D, allDay: true } })).json.id);
    await add("Письмо");
    await add("Дождаться ответа");
    await estimate("Письмо", "15м");
    await dm(IGOR, "📋 Дела на сегодня");
    expect(head()).toContain("· ⏱ 15 м + ?");
    expect(await estimate("Дождаться ответа", "0")).toEqual(["15м", "30м", "1ч", "2ч", "4ч", "✓ 0"]);
    await dm(IGOR, "📋 Дела на сегодня");
    expect(head().endsWith("· ⏱ 15 м</b>") || head().endsWith("· ⏱ 15 м")).toBe(true);
    expect(shown().text).toMatch(/Дождаться ответа\n/);
  });
});

describe("выключатель ИИ", () => {
  const NORA = 9101;
  const D = "2026-12-21";
  const draft = () => of("sendMessage").concat(of("editMessageText")).length && shown().text;
  let before = 0;

  it("выключили — фразы разбирает сам бот, к Claude ни одного запроса", async () => {
    now = msk("10:00", D);
    vi.setSystemTime(now);
    await dm(NORA, "/start");
    await press(NORA, "tz:Europe/Moscow");
    await dm(NORA, "/settings");
    expect(shown().text).toContain("ИИ: <b>включён");
    await press(NORA, "S:ai:off", await screenOf(NORA));
    expect(shown().text).toContain("ИИ: <b>выключен");
    expect((await call(NORA, "GET", "/me")).json.ai).toBe(false);
    before = claudeCalls;

    await dm(NORA, "завтра в 10 позвонить маме");
    expect(draft()).toContain("Позвонить маме");
    expect(draft()).toContain("10:00");
    await press(NORA, shown().reply_markup.inline_keyboard[0][0].callback_data, (await dialogOf(NORA))!);
    const r = (await call(NORA, "GET", "/reminders")).json.reminders.find((x: any) => x.title === "Позвонить маме");
    expect(r.rule).toMatchObject({ type: "once", date: "2026-12-22", times: ["10:00"] });
  });

  it("вопрос «Когда сделать?» и ответ на него, несколько строк, приказы и вопрос о дне", async () => {
    await dm(NORA, "полить цветы");
    expect(draft()).toContain("Когда сделать?");
    await dm(NORA, "послезавтра в 9");
    expect(draft()).toContain("Полить цветы");
    expect(draft()).toContain("09:00");
    await dm(NORA, "завтра купить хлеб\nкаждый понедельник в 9 вынести мусор");
    expect(draft()).toMatch(/Купить хлеб[\s\S]*Вынести мусор/);
    await dm(NORA, "перенеси цветы на 10");
    expect(draft()).toContain("Без ИИ изменить дело словами не получится");
    await dm(NORA, "что у меня завтра?");
    expect(draft()).toContain("Позвонить маме");
  });

  it("бэклог с категориями и похвала тоже без Claude", async () => {
    await call(NORA, "POST", "/categories", { name: "Дом", color: "#0090ff" });
    await dm(NORA, "в бэклог: помыть окна, разобрать шкаф");
    expect(draft()).toContain("в бэклог");
    await call(NORA, "PUT", "/me/praise", { mode: "always", tone: "calm" });
    const id = (await call(NORA, "POST", "/reminders", { title: "Секретное дело", rule: { type: "once", date: D, times: ["11:00"] } })).json.id;
    await run(msk("11:00", D));
    const occ = (await env.DB.prepare(`SELECT id FROM occurrences WHERE reminder_id = ?1`).bind(id).first<{ id: number }>())!.id;
    await press(NORA, `d:${occ}`, msgSeq);
    expect((await env.DB.prepare(`SELECT state FROM occurrences WHERE id = ?1`).bind(occ).first<any>()).state).toBe("done");
    expect(claudeCalls).toBe(before);
  });

  it("включили обратно — снова Claude", async () => {
    expect((await call(NORA, "PUT", "/me/ai", { on: "да" })).status).toBe(400);
    expect((await call(NORA, "PUT", "/me/ai", { on: true })).json.ai).toBe(true);
    await dm(NORA, "завтра в 10 зарядка");
    expect(claudeCalls).toBeGreaterThan(before);
  });
});

describe("/stats", () => {
  it("отвечает только разработчику и только числами", async () => {
    env.WEB = { counts: async () => ({ day: 1, prevDay: 2, week: 3, prevWeek: 4, month: 5, prevMonth: 6 }) };
    await dm(9101, "/stats");
    expect(lastShownTo(9101).text).toContain("Не знаю команды");
    await dm(999, "/stats");
    const t = lastShownTo(999).text;
    expect(t).toContain("Этот месяц: <b>5</b> · прошлый 6");
    expect(t).not.toMatch(/U\d{3}|Позвонить|Секретное/);
    const people = Number(/Сегодня: <b>(\d+)/.exec(t)![1]);
    expect(people).toBeGreaterThan(0);
    env.WEB = { counts: async () => { throw new Error("нет связи"); } };
    await dm(999, "/stats");
    expect(lastShownTo(999).text).toContain("Сейчас не получилось узнать");
  });
});
