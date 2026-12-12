import { dec, decRow, decRows, enc, type Owner } from "./crypto";
import { Hono, type Context } from "hono";
import { fmtDay, localDay, localMinutes } from "../../shared/schedule";
import type { Ctx } from "./api";
import { UserError } from "./db";
import { esc, sendMessage } from "./telegram";
import { LIMITS, type Env, type UserRow } from "./types";

/** Что команды видят о выполненном деле */
/** Только поддерживающие реакции, без «дизлайков» */
export const REACTIONS = ["👏", "❤️", "💪", "🔥"] as const;
export const REACT_NOTIFY = ["now", "daily", "off"] as const;
/** Вечерняя сводка реакций — в 20:00 по местному времени */
const DIGEST_MIN = 20 * 60;

export interface TeamRow {
  id: number;
  name: string;
  owner_id: number;
  invite: string;
  created_at: number;
  deleted_at: number | null;
}

const ALPHABET = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export function newInvite(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  return Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join("");
}

export const inviteLink = (env: Env, code: string) => `https://t.me/${env.BOT_USERNAME}?start=team_${code}`;

/** Название команды шифруется ключом самой команды */
const teamOwner = (id: number): Owner => `team:${id}`;
const decTeams = <R extends { id: number; name: string }>(env: Env, rows: R[]) => decRows(env, rows, ["name"], (t) => teamOwner(t.id));

export const teamByInvite = async (env: Env, code: string) => {
  const t = await env.DB.prepare(`SELECT * FROM teams WHERE invite = ?1 AND deleted_at IS NULL`).bind(code).first<TeamRow>();
  if (t) await decTeams(env, [t]);
  return t;
};

export const memberCount = async (db: D1Database, teamId: number) =>
  (await db.prepare(`SELECT COUNT(*) AS n FROM team_members WHERE team_id = ?1`).bind(teamId).first<{ n: number }>())?.n ?? 0;

function validateName(raw: unknown): string {
  const name = String(raw ?? "").trim();
  if (!name) throw new UserError("Напишите название команды");
  if (name.length > LIMITS.teamName) throw new UserError(`Название — не длиннее ${LIMITS.teamName} символов`);
  return name;
}

async function checkTeamsLimit(db: D1Database, userId: number) {
  const n = (await db.prepare(`SELECT COUNT(*) AS n FROM team_members m JOIN teams t ON t.id = m.team_id WHERE m.user_id = ?1 AND t.deleted_at IS NULL`).bind(userId).first<{ n: number }>())?.n ?? 0;
  if (n >= LIMITS.teamsPerUser) throw new UserError(`Можно состоять не больше чем в ${LIMITS.teamsPerUser} командах`);
}

export async function createTeam(env: Env, user: UserRow, rawName: unknown, now = Date.now()): Promise<number> {
  const name = validateName(rawName);
  await checkTeamsLimit(env.DB, user.id);
  const row = await env.DB.prepare(`INSERT INTO teams (name, owner_id, invite, created_at) VALUES (?1, ?2, ?3, ?4) RETURNING id`)
    .bind("", user.id, newInvite(), now)
    .first<{ id: number }>();
  await env.DB.prepare(`UPDATE teams SET name = ?1 WHERE id = ?2`).bind(await enc(env, teamOwner(row!.id), name), row!.id).run();
  await env.DB.prepare(`INSERT INTO team_members (team_id, user_id, joined_at) VALUES (?1, ?2, ?3)`).bind(row!.id, user.id, now).run();
  return row!.id;
}

/** Вступить по приглашению. «already» — человек уже в команде. */
export async function joinTeam(env: Env, user: UserRow, team: TeamRow, now = Date.now()): Promise<"joined" | "already"> {
  const member = await env.DB.prepare(`SELECT 1 AS x FROM team_members WHERE team_id = ?1 AND user_id = ?2`).bind(team.id, user.id).first();
  if (member) return "already";
  if ((await memberCount(env.DB, team.id)) >= LIMITS.teamMembers) throw new UserError(`В команде уже ${LIMITS.teamMembers} человек — это максимум`);
  await checkTeamsLimit(env.DB, user.id);
  await env.DB.prepare(`INSERT OR IGNORE INTO team_members (team_id, user_id, joined_at) VALUES (?1, ?2, ?3)`).bind(team.id, user.id, now).run();
  return "joined";
}

/** Выйти или быть удалённым из команды — тихо, без уведомлений. Владелец уходит — команда переходит к самому давнему участнику. */
export async function leaveTeam(env: Env, team: TeamRow, userId: number, now = Date.now()) {
  await env.DB.prepare(`DELETE FROM team_members WHERE team_id = ?1 AND user_id = ?2`).bind(team.id, userId).run();
  if (team.owner_id !== userId) return;
  const heir = await env.DB.prepare(`SELECT user_id FROM team_members WHERE team_id = ?1 ORDER BY joined_at, user_id LIMIT 1`).bind(team.id).first<{ user_id: number }>();
  if (heir) await env.DB.prepare(`UPDATE teams SET owner_id = ?1 WHERE id = ?2`).bind(heir.user_id, team.id).run();
  else await env.DB.prepare(`UPDATE teams SET deleted_at = ?1 WHERE id = ?2`).bind(now, team.id).run();
}

/** Текст приглашения в боте: что за команда и что она будет видеть */
export function inviteText(team: TeamRow, members: number, ownerName: string): string {
  return `👥 Приглашение в команду <b>${esc(team.name)}</b>
Создатель: ${esc(ownerName)} · участников: ${members}

В команде видно выполненные дела друг друга, и можно поддержать реакцией 👏 ❤️ 💪 🔥. Пропуски не видны никому, рейтингов нет.

Новые дела команда не видит, пока вы сами не откроете их кнопкой «👥 Команде» в карточке дела: только «дело сделано», с категорией или с названием. Выйти можно в любой момент, тихо.`;
}

// ---------- Лента ----------

interface FeedRow {
  id: number;
  user_id: number;
  at: number;
  first_name: string;
  title: string;
  cat_name: string | null;
  cat_color: string | null;
  share_cat: number | null;
  share_title: number | null;
  share_hide: number | null;
}

export { shareOf } from "./share";
import { shareOf } from "./share";

/** Условие «дело видно команде» — то же, что shareOf, но в SQL */
const VISIBLE = `e.type = 'done' AND r.kind = 'task' AND r.share_hide = 0`;

export async function feed(env: Env, teamId: number, viewerId: number, opts: { before?: number | null; author?: number | null }) {
  const { results } = await env.DB
    .prepare(
      `SELECT e.id, e.user_id, e.at, u.first_name, r.title, c.name AS cat_name, c.color AS cat_color, r.share_cat, r.share_title, r.share_hide
       FROM events e
       JOIN team_members m ON m.team_id = ?1 AND m.user_id = e.user_id AND e.at >= m.joined_at
       JOIN users u ON u.id = e.user_id
       JOIN reminders r ON r.id = e.reminder_id
       LEFT JOIN categories c ON c.id = r.category_id
       WHERE ${VISIBLE} AND (?2 IS NULL OR e.id < ?2) AND (?3 IS NULL OR e.user_id = ?3)
       ORDER BY e.id DESC LIMIT ?4`,
    )
    .bind(teamId, opts.before ?? null, opts.author ?? null, LIMITS.feedPage + 1)
    .all<FeedRow>();
  const rows = results.slice(0, LIMITS.feedPage);
  // Расшифровываем только то, что зритель имеет право увидеть
  await Promise.all(
    rows.map(async (r) => {
      const v = shareOf(r.share_cat, r.share_title, r.share_hide);
      try {
        r.title = v.title ? await dec(env, r.user_id, r.title) : "";
        r.cat_name = v.cat && r.cat_name ? await dec(env, r.user_id, r.cat_name) : null;
      } catch {
        // Не прочиталось — показываем запись как скрытую, а не ломаем ленту всей команде
        console.error(`decrypt: пропускаю events#${r.id}`);
        r.title = "";
        r.cat_name = null;
      }
    }),
  );

  const reactions = new Map<number, { emoji: string; count: number; mine: boolean }[]>();
  if (rows.length) {
    const ids = rows.map((r) => r.id);
    const { results: rx } = await env.DB
      .prepare(
        `SELECT event_id, emoji, COUNT(*) AS n, MAX(user_id = ?1) AS mine FROM reactions
         WHERE event_id IN (${ids.map((_, i) => `?${i + 2}`).join(",")}) GROUP BY event_id, emoji`,
      )
      .bind(viewerId, ...ids)
      .all<{ event_id: number; emoji: string; n: number; mine: number }>();
    for (const r of rx) {
      const list = reactions.get(r.event_id) ?? [];
      list.push({ emoji: r.emoji, count: r.n, mine: !!r.mine });
      reactions.set(r.event_id, list);
    }
  }
  const order = (e: string) => (REACTIONS as readonly string[]).indexOf(e);

  return {
    items: rows.map((r) => {
      const v = shareOf(r.share_cat, r.share_title, r.share_hide);
      return {
        id: r.id,
        author: { id: r.user_id, name: r.first_name },
        at: r.at,
        own: r.user_id === viewerId,
        title: v.title ? r.title : null,
        category: v.cat && r.cat_name ? { name: r.cat_name, color: r.cat_color } : null,
        reactions: (reactions.get(r.id) ?? []).sort((a, b) => order(a.emoji) - order(b.emoji)),
      };
    }),
    more: results.length > LIMITS.feedPage,
  };
}

/** Выполненное дело, если зритель может его видеть хотя бы в одной общей команде */
async function visibleEvent(env: Env, eventId: number, viewerId: number) {
  return env.DB
    .prepare(
      `SELECT e.id, e.user_id, r.title FROM events e
       JOIN reminders r ON r.id = e.reminder_id JOIN users u ON u.id = e.user_id LEFT JOIN categories c ON c.id = r.category_id
       WHERE e.id = ?1 AND ${VISIBLE} AND EXISTS (
         SELECT 1 FROM team_members a JOIN team_members b ON b.team_id = a.team_id JOIN teams t ON t.id = a.team_id AND t.deleted_at IS NULL
         WHERE a.user_id = e.user_id AND e.at >= a.joined_at AND b.user_id = ?2)`,
    )
    .bind(eventId, viewerId)
    .first<{ id: number; user_id: number; title: string }>()
    .then((ev) => decRow(env, ev, ["title"], (e) => e.user_id));
}

/** Поставить или снять реакцию. Возвращает, стоит ли она теперь. */
export async function toggleReaction(env: Env, viewer: UserRow, eventId: number, emoji: string, now = Date.now()): Promise<boolean> {
  if (!(REACTIONS as readonly string[]).includes(emoji)) throw new UserError("Такой реакции нет");
  const ev = await visibleEvent(env, eventId, viewer.id);
  if (!ev) throw new UserError("Запись не найдена");
  if (ev.user_id === viewer.id) throw new UserError("Свои дела отмечать не нужно — они и так засчитаны");

  const removed = await env.DB.prepare(`DELETE FROM reactions WHERE event_id = ?1 AND user_id = ?2 AND emoji = ?3`).bind(eventId, viewer.id, emoji).run();
  if (removed.meta.changes) return false;

  const author = await env.DB.prepare(`SELECT id, react_notify, blocked FROM users WHERE id = ?1`).bind(ev.user_id).first<{ id: number; react_notify: string; blocked: number }>();
  const instant = author?.react_notify === "now" && !author.blocked;
  await env.DB.prepare(`INSERT INTO reactions (event_id, user_id, emoji, created_at, notified) VALUES (?1, ?2, ?3, ?4, ?5)`)
    .bind(eventId, viewer.id, emoji, now, author?.react_notify === "daily" ? 0 : 1)
    .run();
  if (instant) {
    await sendMessage(env, ev.user_id, `${emoji} ${esc(viewer.first_name)} — за «${esc(ev.title)}»`);
  }
  return true;
}

// ---------- Вечерняя сводка реакций (крон) ----------

const names = (list: string[]) => {
  const uniq = [...new Set(list)];
  return uniq.length <= 3 ? uniq.join(", ") : `${uniq.slice(0, 3).join(", ")} и ещё ${uniq.length - 3}`;
};

export function digestText(reacts: { emoji: string; from: string }[]): string {
  const counts = REACTIONS.map((e) => [e, reacts.filter((r) => r.emoji === e).length] as const).filter(([, n]) => n > 0);
  return `За день вас поддержали в командах: ${counts.map(([e, n]) => `${e} ${n}`).join(" · ")}\nОт: ${esc(names(reacts.map((r) => r.from)))}`;
}

export async function sendDigests(env: Env, now = Date.now()) {
  const { results } = await env.DB.prepare(
    `SELECT e.user_id AS author, x.emoji, f.first_name AS from_name, a.tz, a.react_notify, a.react_digest_day, a.blocked
     FROM reactions x JOIN events e ON e.id = x.event_id JOIN users a ON a.id = e.user_id JOIN users f ON f.id = x.user_id
     WHERE x.notified = 0 ORDER BY x.created_at LIMIT 5000`,
  ).all<{ author: number; emoji: string; from_name: string; tz: string; react_notify: string; react_digest_day: string | null; blocked: number }>();

  const byAuthor = new Map<number, typeof results>();
  for (const r of results) byAuthor.set(r.author, [...(byAuthor.get(r.author) ?? []), r]);

  for (const [author, list] of byAuthor) {
    const u = list[0];
    const markDone = () =>
      env.DB.prepare(`UPDATE reactions SET notified = 1 WHERE notified = 0 AND event_id IN (SELECT id FROM events WHERE user_id = ?1)`).bind(author).run();
    // Переключили уведомления на «сразу» или «не присылать» — копить больше нечего
    if (u.react_notify !== "daily" || u.blocked) {
      await markDone();
      continue;
    }
    const today = fmtDay(localDay(now, u.tz));
    if (localMinutes(now, u.tz) < DIGEST_MIN || u.react_digest_day === today) continue;
    // Сначала отмечаем день: параллельный запуск крона не пришлёт сводку второй раз
    const claim = await env.DB.prepare(`UPDATE users SET react_digest_day = ?1 WHERE id = ?2 AND react_digest_day IS ?3`).bind(today, author, u.react_digest_day).run();
    if (!claim.meta.changes) continue;
    await markDone();
    await sendMessage(env, author, digestText(list.map((r) => ({ emoji: r.emoji, from: r.from_name }))));
  }
}

// ---------- API ----------

export const teamsApi = new Hono<Ctx>();

const num = (v: string | undefined) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

/** Команда, в которой состоит текущий пользователь */
async function myTeam(c: Context<Ctx>): Promise<TeamRow> {
  const id = num(c.req.param("id"));
  const team = id
    ? await c.env.DB.prepare(
        `SELECT t.* FROM teams t JOIN team_members m ON m.team_id = t.id AND m.user_id = ?2 WHERE t.id = ?1 AND t.deleted_at IS NULL`,
      )
        .bind(id, c.get("user").id)
        .first<TeamRow>()
    : null;
  if (!team) throw new UserError("Команда не найдена");
  await decTeams(c.env, [team]);
  return team;
}

function ownerOnly(c: Context<Ctx>, team: TeamRow) {
  if (team.owner_id !== c.get("user").id) throw new UserError("Это может сделать только создатель команды");
}

teamsApi.get("/teams", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT t.id, t.name, t.owner_id, (SELECT COUNT(*) FROM team_members x WHERE x.team_id = t.id) AS members
     FROM teams t JOIN team_members m ON m.team_id = t.id AND m.user_id = ?1 WHERE t.deleted_at IS NULL ORDER BY m.joined_at`,
  )
    .bind(c.get("user").id)
    .all<{ id: number; name: string; owner_id: number; members: number }>();
  await decTeams(c.env, results);
  return c.json({ teams: results.map((t) => ({ id: t.id, name: t.name, isOwner: t.owner_id === c.get("user").id, members: t.members })) });
});

teamsApi.post("/teams", async (c) => {
  const body = await c.req.json<{ name?: string }>();
  return c.json({ id: await createTeam(c.env, c.get("user"), body.name) });
});

teamsApi.get("/teams/:id", async (c) => {
  const team = await myTeam(c);
  const me = c.get("user").id;
  const { results } = await c.env.DB.prepare(
    `SELECT u.id, u.first_name FROM team_members m JOIN users u ON u.id = m.user_id WHERE m.team_id = ?1 ORDER BY m.joined_at, u.id`,
  )
    .bind(team.id)
    .all<{ id: number; first_name: string }>();
  return c.json({
    id: team.id,
    name: team.name,
    isOwner: team.owner_id === me,
    link: inviteLink(c.env, team.invite),
    maxMembers: LIMITS.teamMembers,
    members: results.map((u) => ({ id: u.id, name: u.first_name, isOwner: u.id === team.owner_id, isMe: u.id === me })),
  });
});

teamsApi.put("/teams/:id", async (c) => {
  const team = await myTeam(c);
  ownerOnly(c, team);
  const name = validateName((await c.req.json<{ name?: string }>()).name);
  await c.env.DB.prepare(`UPDATE teams SET name = ?1 WHERE id = ?2`).bind(await enc(c.env, teamOwner(team.id), name), team.id).run();
  return c.json({ ok: true });
});

/** Новая ссылка-приглашение: старая перестаёт работать */
teamsApi.post("/teams/:id/invite", async (c) => {
  const team = await myTeam(c);
  ownerOnly(c, team);
  const code = newInvite();
  await c.env.DB.prepare(`UPDATE teams SET invite = ?1 WHERE id = ?2`).bind(code, team.id).run();
  return c.json({ link: inviteLink(c.env, code) });
});

/** Выйти самому или (создатель) убрать участника */
teamsApi.delete("/teams/:id/members/:uid", async (c) => {
  const team = await myTeam(c);
  const uid = num(c.req.param("uid"));
  if (!uid) throw new UserError("Неверный адрес");
  if (uid !== c.get("user").id) ownerOnly(c, team);
  await leaveTeam(c.env, team, uid);
  return c.json({ ok: true });
});

teamsApi.delete("/teams/:id", async (c) => {
  const team = await myTeam(c);
  ownerOnly(c, team);
  await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE teams SET deleted_at = ?1 WHERE id = ?2`).bind(Date.now(), team.id),
    c.env.DB.prepare(`DELETE FROM team_members WHERE team_id = ?1`).bind(team.id),
  ]);
  return c.json({ ok: true });
});

teamsApi.get("/teams/:id/feed", async (c) => {
  const team = await myTeam(c);
  return c.json(await feed(c.env, team.id, c.get("user").id, { before: num(c.req.query("before")), author: num(c.req.query("author")) }));
});

teamsApi.post("/feed/:eventId/react", async (c) => {
  const id = num(c.req.param("eventId"));
  if (!id) throw new UserError("Неверный адрес");
  const { emoji } = await c.req.json<{ emoji?: string }>();
  return c.json({ on: await toggleReaction(c.env, c.get("user"), id, String(emoji ?? "")) });
});

teamsApi.put("/me/react-notify", async (c) => {
  const { mode } = await c.req.json<{ mode?: string }>();
  if (!(REACT_NOTIFY as readonly string[]).includes(String(mode))) throw new UserError("Неизвестный режим уведомлений");
  await c.env.DB.prepare(`UPDATE users SET react_notify = ?1 WHERE id = ?2`).bind(String(mode), c.get("user").id).run();
  return c.json({ mode });
});
