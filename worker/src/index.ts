import { Hono } from "hono";
import { api, deferOf } from "./api";
import { handleUpdate, syncCommands, type Update } from "./bot";
import { encryptBacklog } from "./crypto";
import { rolloutKeyboard, syncMenuButton } from "./feedback";
import { tick } from "./notify";
import { acceptRing, ringTranscript } from "./ring";
import { sendDigests } from "./teams";
import { servePage } from "./site";
import type { Env } from "./types";

const app = new Hono<{ Bindings: Env }>();

app.route("/api", api);

app.post("/bot/webhook", async (c) => {
  if (!c.env.WEBHOOK_SECRET || c.req.header("X-Telegram-Bot-Api-Secret-Token") !== c.env.WEBHOOK_SECRET) {
    return c.text("forbidden", 403);
  }
  try {
    await handleUpdate(c.env, (await c.req.json()) as Update, Date.now(), deferOf(c));
  } catch (e) {
    // Отвечаем 200 в любом случае, иначе Telegram будет повторять тот же апдейт.
    console.error("update failed", e);
  }
  return c.json({ ok: true });
});

// Кольцо Pebble Index 01: личная ссылка из /ring
app.post("/bot/ring/:key", async (c) => {
  try {
    const test = c.req.header("X-Index-Test") === "true" || c.req.header("X-Index-Trigger") === "test-event";
    const res = await acceptRing(c.env, c.req.param("key"), c.req.header("X-Index-Delivery") ?? null, await ringTranscript(c.req.raw), Date.now(), test);
    return c.json(res.body, res.status as 200);
  } catch (e) {
    console.error("ring failed", e);
    return c.json({ error: "failed" }, 500);
  }
});

// Сайт и приложение (файлы сборки); какие адреса идут сюда — run_worker_first в wrangler.toml
app.get("*", (c) => servePage(c.env, c.req.raw));

export { app };

export default {
  fetch: app.fetch,
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(tick(env).catch((e) => console.error("tick failed", e)));
    ctx.waitUntil(sendDigests(env).catch((e) => console.error("digests failed", e)));
    ctx.waitUntil(syncCommands(env).catch((e) => console.error("commands sync failed", e)));
    ctx.waitUntil(syncMenuButton(env).catch((e) => console.error("menu button sync failed", e)));
    ctx.waitUntil(rolloutKeyboard(env).catch((e) => console.error("keyboard rollout failed", e)));
    ctx.waitUntil(encryptBacklog(env).catch((e) => console.error("encryption backlog failed", e)));
  },
};
