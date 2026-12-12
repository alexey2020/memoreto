import type { Money } from "./money";
import type { Rule } from "../../shared/schedule";

/** Отложить работу до после ответа (ctx.waitUntil); без него работа выполняется сразу */
export type Defer = (p: Promise<unknown>) => void;

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  BOT_TOKEN: string;
  WEBHOOK_SECRET: string;
  BOT_USERNAME: string;
  APP_URL: string;
  /** Ключ Claude API для разбора фраз. Без него бот просит добавлять напоминания в приложении. */
  ANTHROPIC_API_KEY?: string;
  /** Ключ шифрования личных текстов (base64, 32 байта); без него всё хранится открыто */
  ENCRYPTION_KEY?: string;
  /** Прежний ключ на время смены: им только читаем, крон перешифровывает всё на ENCRYPTION_KEY */
  ENCRYPTION_KEY_V1?: string;
  /** Telegram id разработчика: ему приходит обратная связь */
  ADMIN_ID?: string;
  /** Веб-версия (memoreto-web): суммы посещений для /stats */
  WEB?: { counts(): Promise<{ day: number; prevDay: number; week: number; prevWeek: number; month: number; prevMonth: number }> };
  /** "1" только при локальной разработке: вход по заголовку X-Dev-User */
  DEV_AUTH?: string;
}

export interface TgUser {
  id: number;
  first_name: string;
  last_name?: string;
  username?: string;
  language_code?: string;
  allows_write_to_pm?: boolean;
}

export interface UserRow {
  id: number;
  first_name: string;
  username: string | null;
  tz: string;
  tz_set: number;
  blocked: number;
  parse_day: string | null;
  parse_count: number;
  /** 1 — можно пользоваться Claude; 0 — человек выключил ИИ */
  ai: number;
  praise_mode: string;
  praise_tone: string;
  measure_queue: string | null;
  parse_pending: string | null;
  reading_goal: number;
  read_pending: string | null;
  /** Ждём сумму сообщением: JSON {occ, at} */
  money_pending: string | null;
  share_default: string;
  react_notify: string;
  react_digest_day: string | null;
  kb_version: number;
  /** Последнее сообщение «Кнопки на месте» от /keys */
  keys_msg: number | null;
  /** Открыта вкладка «Покупки»: когда её трогали последний раз */
  shop_at: number | null;
  feedback: string | null;
}

export interface ReminderRow {
  id: number;
  user_id: number;
  category_id: number | null;
  title: string;
  note: string;
  rule: string;
  nag_every: number | null;
  nag_max: number | null;
  enabled: number;
  next_at: number | null;
  created_at: number;
  kind?: string;
  share_cat: number | null;
  share_title: number | null;
  /** Своя настройка «не показывать в ленте»: NULL — как у категории */
  share_hide: number | null;
  /** Деньги в деле: зашифрованный JSON Money */
  money: string | null;
  /** Оценка времени, минуты; 0 — времени не займёт, NULL — ещё не оценили */
  estimate: number | null;
}

export type OccState = "pending" | "active" | "snoozed" | "done" | "missed";

export interface OccurrenceRow {
  id: number;
  reminder_id: number;
  user_id: number;
  due_at: number;
  state: OccState;
  fire_at: number | null;
  sends: number;
  nags: number;
  message_id: number | null;
  done_at: number | null;
}

/** Данные напоминания из формы, API или разобранной фразы */
export interface ReminderInput {
  title: string;
  note: string;
  categoryId: number | null;
  rule: Rule;
  nagEvery: number | null;
  nagMax: number | null;
  enabled: boolean;
  /** Деньги в деле. undefined — не менять (например, форма приложения их пока не знает) */
  money?: Money | null;
}

export const LIMITS = {
  title: 200,
  note: 1000,
  reminders: 1000,
  categories: 30,
  categoryName: 40,
  parsesPerDay: 50,
  /** Похвал через Claude в день на человека; дальше — готовые фразы */
  praisesPerDay: 50,
  metrics: 50,
  metricName: 60,
  metricUnit: 30,
  metricHowto: 300,
  books: 300,
  bookTitle: 200,
  bookAuthor: 120,
  bookPages: 100_000,
  teamName: 40,
  /** В скольких командах можно состоять одновременно */
  teamsPerUser: 20,
  teamMembers: 100,
  feedPage: 30,
  nagEveryMin: 1,
  nagEveryMax: 120,
  nagMaxMax: 30,
};

/** Настойчивый режим по умолчанию, когда его включают без настроек */
export const NAG_DEFAULT = { every: 5, max: 6 };
