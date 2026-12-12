/**
 * Шифрование личных текстов в базе: названия дел, категорий, книг, замеров, черновики, отзывы.
 *
 * Общий ключ ENCRYPTION_KEY (32 байта в base64) лежит в секретах Cloudflare, отдельно от базы.
 * Из него для каждого владельца выводится свой ключ (HKDF): для пользователя — по его id,
 * для команды — по id команды. Шифр — AES-GCM со случайным вектором на каждую запись.
 *
 * Формат в базе: «enc2:<отпечаток ключа>:<base64(вектор + шифротекст)>». Отпечаток — первые
 * 8 символов SHA-256 от ключа: по нему видно, каким ключом зашифрована запись.
 * «enc1:<base64>» — ранний формат без отпечатка (его ключ подбирается перебором).
 *
 * Смена ключа: новый кладётся в ENCRYPTION_KEY, прежний — в ENCRYPTION_KEY_V1. Бот читает записи
 * обоими, а крон перешифровывает всё на новый ключ; потом ENCRYPTION_KEY_V1 удаляют.
 * Значения без префикса — открытые записи: читаются как есть и тоже шифруются кроном.
 * Без ENCRYPTION_KEY (локальная разработка) всё хранится открыто.
 */
import type { Env } from "./types";

export const ENC_PREFIX = "enc2:";
const LEGACY_PREFIX = "enc1:";

/** Владелец ключа: пользователь (по Telegram id) или команда */
export type Owner = number | `team:${number}`;

interface Master {
  kid: string;
  key: CryptoKey;
}

const masters = new Map<string, Promise<Master>>();
const ownerKeys = new Map<string, Promise<CryptoKey>>();

const b64 = (bytes: Uint8Array) => {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
};
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export const hasKey = (env: Env) => !!env.ENCRYPTION_KEY;

function loadMaster(secret: string): Promise<Master> {
  let m = masters.get(secret);
  if (!m) {
    m = (async () => {
      const raw = unb64(secret.trim());
      if (raw.length < 32) throw new Error("Ключ шифрования должен быть не короче 32 байт");
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", raw));
      const kid = [...hash.slice(0, 4)].map((b) => b.toString(16).padStart(2, "0")).join("");
      return { kid, key: await crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveKey"]) };
    })();
    masters.set(secret, m);
  }
  return m;
}

/** Текущий ключ (им шифруется всё новое) */
export function currentMaster(env: Env): Promise<Master> {
  if (!env.ENCRYPTION_KEY) throw new Error("ENCRYPTION_KEY не задан");
  return loadMaster(env.ENCRYPTION_KEY);
}

/** Все доступные ключи: текущий первым, затем прежние */
async function allMasters(env: Env): Promise<Master[]> {
  const secrets = [env.ENCRYPTION_KEY, env.ENCRYPTION_KEY_V1].filter((x): x is string => !!x);
  return Promise.all(secrets.map(loadMaster));
}

function ownerKey(m: Master, owner: Owner): Promise<CryptoKey> {
  const id = `${m.kid}/${owner}`;
  let k = ownerKeys.get(id);
  if (!k) {
    k = crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt: new TextEncoder().encode("reminder-bot/v1"), info: new TextEncoder().encode(`owner:${owner}`) },
      m.key,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
    ownerKeys.set(id, k);
  }
  return k;
}

export const isEncrypted = (v: unknown): v is string => typeof v === "string" && (v.startsWith(ENC_PREFIX) || v.startsWith(LEGACY_PREFIX));

/** Зашифровать текст владельца текущим ключом. Пустая строка и null остаются как есть — в них нечего прятать. */
export async function enc<T extends string | null | undefined>(env: Env, owner: Owner, value: T): Promise<T> {
  if (!value || !hasKey(env) || isEncrypted(value)) return value;
  const m = await currentMaster(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await ownerKey(m, owner), new TextEncoder().encode(value)));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return `${ENC_PREFIX}${m.kid}:${b64(out)}` as T;
}

async function open(m: Master, owner: Owner, raw: Uint8Array): Promise<string> {
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.slice(0, 12) }, await ownerKey(m, owner), raw.slice(12));
  return new TextDecoder().decode(pt);
}

/** Расшифровать любым доступным ключом; открытые (старые) значения возвращаются как есть. */
export async function dec<T extends string | null | undefined>(env: Env, owner: Owner, value: T): Promise<T> {
  if (!isEncrypted(value)) return value;
  const keys = await allMasters(env);
  if (value.startsWith(ENC_PREFIX)) {
    const rest = value.slice(ENC_PREFIX.length);
    const sep = rest.indexOf(":");
    const kid = rest.slice(0, sep);
    const m = keys.find((k) => k.kid === kid);
    if (!m) throw new Error(`Нет ключа шифрования ${kid}`);
    return (await open(m, owner, unb64(rest.slice(sep + 1)))) as T;
  }
  // Ранний формат без отпечатка: пробуем ключи по очереди
  const raw = unb64(value.slice(LEGACY_PREFIX.length));
  for (const m of keys) {
    try {
      return (await open(m, owner, raw)) as T;
    } catch {
      // не этот ключ
    }
  }
  throw new Error("Ни один ключ не подошёл");
}

/** Расшифровать поля в строках выборки. owner — чей ключ (обычно r.user_id). Меняет строки на месте и возвращает их. */
export async function decRows<R extends Record<string, any>>(env: Env, rows: R[], fields: (keyof R)[], owner: (r: R) => Owner): Promise<R[]> {
  await Promise.all(
    rows.map(async (r) => {
      for (const f of fields) if (isEncrypted(r[f])) (r as any)[f] = await dec(env, owner(r), r[f]);
    }),
  );
  return rows;
}

/**
 * То же, но для общих выборок (крон, лента команды): строку, которую не удалось расшифровать,
 * пропускаем, а не роняем всю выборку — иначе одна битая запись остановит рассылку всем.
 * В лог пишется только «метка#id», без содержимого. Возвращает строки, которые прочитались.
 */
export async function decRowsSafe<R extends Record<string, any> & { id: number }>(
  env: Env,
  rows: R[],
  fields: (keyof R)[],
  owner: (r: R) => Owner,
  label: string,
): Promise<R[]> {
  const ok = await Promise.all(
    rows.map(async (r) => {
      try {
        await decRows(env, [r], fields, owner);
        return true;
      } catch {
        console.error(`decrypt: пропускаю ${label}#${r.id}`);
        return false;
      }
    }),
  );
  return rows.filter((_, i) => ok[i]);
}

export async function decRow<R extends Record<string, any>>(env: Env, row: R | null, fields: (keyof R)[], owner: (r: R) => Owner): Promise<R | null> {
  if (!row) return row;
  await decRows(env, [row], fields, owner);
  return row;
}

/** Зашифровать JSON-значение целиком (черновики, «бот переспросил») */
export const encJson = (env: Env, owner: Owner, value: unknown) => enc(env, owner, JSON.stringify(value));
export async function decJson<T>(env: Env, owner: Owner, value: string | null): Promise<T | null> {
  if (!value) return null;
  return JSON.parse(await dec(env, owner, value)) as T;
}

/** Сравнение без учёта регистра для сортировки расшифрованных названий */
export const byText = (a: string, b: string) => a.localeCompare(b, "ru", { sensitivity: "base" });

// ---------- Шифрование старых записей ----------

/** Что шифруется: таблица, поля и чей ключ */
export const ENCRYPTED: { table: string; fields: string[]; owner: string; team?: boolean }[] = [
  { table: "reminders", fields: ["title", "note", "money"], owner: "user_id" },
  { table: "occurrences", fields: ["money"], owner: "user_id" },
  { table: "categories", fields: ["name"], owner: "user_id" },
  { table: "books", fields: ["title", "author"], owner: "user_id" },
  { table: "metrics", fields: ["name", "unit", "howto"], owner: "user_id" },
  { table: "drafts", fields: ["text", "data"], owner: "user_id" },
  { table: "shopping", fields: ["title"], owner: "user_id" },
  { table: "feedback", fields: ["text"], owner: "user_id" },
  { table: "users", fields: ["parse_pending"], owner: "id" },
  { table: "teams", fields: ["name"], owner: "id", team: true },
];

/** Поле требует работы: открытое, в раннем формате или зашифровано прежним ключом */
const staleWhere = (f: string, kid: string) => `(${f} IS NOT NULL AND ${f} <> '' AND ${f} NOT LIKE '${ENC_PREFIX}${kid}:%')`;

/**
 * Раз в минуту шифрует порцию записей текущим ключом: открытые, в раннем формате
 * и зашифрованные прежним ключом. Возвращает, сколько строк обработано за этот запуск.
 */
export async function encryptBacklog(env: Env, batch = 100): Promise<number> {
  if (!hasKey(env)) return 0;
  const { kid } = await currentMaster(env);
  let done = 0;
  for (const t of ENCRYPTED) {
    const { results } = await env.DB.prepare(
      `SELECT id, ${t.owner} AS owner, ${t.fields.join(", ")} FROM ${t.table} WHERE ${t.fields.map((f) => staleWhere(f, kid)).join(" OR ")} LIMIT ${batch}`,
    ).all<Record<string, any>>();
    if (!results.length) continue;
    const stmts: D1PreparedStatement[] = [];
    for (const r of results) {
      const owner: Owner = t.team ? `team:${r.owner}` : Number(r.owner);
      const values = [];
      try {
        // Расшифровываем чем получится и шифруем заново текущим ключом
        for (const f of t.fields) values.push(await enc(env, owner, await dec(env, owner, r[f])));
      } catch {
        // Нет подходящего ключа — пропускаем строку, содержимое в лог не пишем
        console.error(`encryption backlog: не удалось расшифровать ${t.table}#${r.id}`);
        continue;
      }
      stmts.push(env.DB.prepare(`UPDATE ${t.table} SET ${t.fields.map((f, i) => `${f} = ?${i + 1}`).join(", ")} WHERE id = ?${t.fields.length + 1}`).bind(...values, r.id));
    }
    if (stmts.length) await env.DB.batch(stmts);
    done += stmts.length;
  }
  return done;
}

/** Сколько записей ещё не зашифровано текущим ключом — для проверки после переноса и смены ключа */
export async function plainLeft(env: Env): Promise<Record<string, number>> {
  const { kid } = await currentMaster(env);
  const out: Record<string, number> = {};
  for (const t of ENCRYPTED) {
    const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${t.table} WHERE ${t.fields.map((f) => staleWhere(f, kid)).join(" OR ")}`).first<{ n: number }>();
    out[t.table] = row?.n ?? 0;
  }
  return out;
}
