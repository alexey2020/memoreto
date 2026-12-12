import type { Rule } from "../../shared/schedule";

declare global {
  interface Window {
    Telegram?: { WebApp?: any };
  }
}

export const tgApp = window.Telegram?.WebApp;
const initData: string = tgApp?.initData || "";
// Только для локальной разработки: http://localhost:8789/?user=1
const devUser = new URLSearchParams(location.search).get("user");

export const hasAuth = !!initData || !!devUser;

function authHeaders(): Record<string, string> {
  if (initData) return { Authorization: `tma ${initData}` };
  if (devUser) return { "X-Dev-User": devUser };
  return {};
}

const GENERIC = "Не получилось связаться с сервером. Попробуйте ещё раз.";

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const send = () =>
    fetch(`/api${path}`, {
      method,
      headers: { ...authHeaders(), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  let res = await send().catch(() => null);
  // Чтение безопасно повторить: разовый сбой сети пользователь не заметит.
  if (method === "GET" && (!res || res.status >= 500)) {
    await new Promise((r) => setTimeout(r, 500));
    res = await send().catch(() => null);
  }
  if (!res) throw new Error(GENERIC);
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((json as any).error ?? GENERIC);
  return json as T;
}

export interface Category {
  id: number;
  name: string;
  color: string;
  /** Сколько напоминаний в категории */
  count?: number;
}
export type ReactNotify = "now" | "daily" | "off";
export type PraiseMode = "off" | "sometimes" | "always";
export type PraiseTone = "warm" | "calm" | "business";
export interface Me {
  user: { id: number; name: string };
  tz: string;
  tzSet: boolean;
  categories: Category[];
  nagDefault: { every: number; max: number };
  ai: boolean;
  praise: { mode: PraiseMode; tone: PraiseTone };
  reactNotify: ReactNotify;
  limits: { title: number; note: number };
}
export interface Reminder {
  id: number;
  title: string;
  note: string;
  categoryId: number | null;
  rule: Rule;
  ruleText: string;
  nagEvery: number | null;
  nagMax: number | null;
  enabled: boolean;
  nextAt: number | null;
}
export type ReminderInput = Omit<Reminder, "id" | "ruleText" | "nextAt"> & { draftId?: number };
export type CalState = "planned" | "pending" | "active" | "snoozed" | "done" | "missed";
export interface CalItem {
  reminderId: number;
  title: string;
  categoryId: number | null;
  at: number;
  state: CalState;
  /** Дело «в течение дня», без времени */
  allDay?: boolean;
}
export interface Occurrence {
  id: number;
  title: string;
  dueAt: number;
  state: CalState;
  fireAt: number | null;
}

export interface Metric {
  id: number;
  name: string;
  unit: string;
  howto: string;
  color: string;
  goal: number | null;
  better: "less" | "more";
  /** Считается сам (чтение) — его не вносят и не настраивают */
  auto?: boolean;
}
export type MetricInput = Omit<Metric, "id" | "auto">;

export type BookStatus = "reading" | "queue" | "done";
export interface Book {
  id: number;
  title: string;
  author: string;
  firstPage: number;
  lastPage: number;
  /** Страница, на которой остановились; firstPage − 1 — не начата */
  pos: number;
  status: BookStatus;
  startedDay: string | null;
  finishedDay: string | null;
}
export interface BookInput {
  title: string;
  author: string;
  firstPage: number;
  lastPage: number;
  pos: number | null;
  status: BookStatus;
}
export interface ReadingData {
  books: Book[];
  log: { bookId: number; day: string; pages: number }[];
  goal: number;
  today: string;
}
export interface MetricPoint {
  id: number;
  metricId: number;
  day: string;
  value: number;
}

export interface TeamSummary {
  id: number;
  name: string;
  isOwner: boolean;
  members: number;
}
export interface Team {
  id: number;
  name: string;
  isOwner: boolean;
  link: string;
  maxMembers: number;
  members: { id: number; name: string; isOwner: boolean; isMe: boolean }[];
}
export interface FeedItem {
  id: number;
  author: { id: number; name: string };
  at: number;
  own: boolean;
  title: string | null;
  category: { name: string; color: string | null } | null;
  reactions: { emoji: string; count: number; mine: boolean }[];
}

export const api = {
  me: () => request<Me>("GET", "/me"),
  setTz: (tz: string, auto = false) => request<{ tz: string }>("PUT", "/me/tz", { tz, auto }),
  setAi: (on: boolean) => request<{ ai: boolean }>("PUT", "/me/ai", { on }),
  setPraise: (mode: PraiseMode, tone: PraiseTone) => request<{ mode: PraiseMode; tone: PraiseTone }>("PUT", "/me/praise", { mode, tone }),
  reminders: () => request<{ reminders: Reminder[] }>("GET", "/reminders"),
  reminder: (id: number) => request<Reminder>("GET", `/reminders/${id}`),
  create: (input: ReminderInput) => request<{ id: number }>("POST", "/reminders", input),
  update: (id: number, input: ReminderInput) => request<{ id: number }>("PUT", `/reminders/${id}`, input),
  setEnabled: (id: number, enabled: boolean) => request<{ ok: true }>("PATCH", `/reminders/${id}`, { enabled }),
  remove: (id: number) => request<{ ok: true }>("DELETE", `/reminders/${id}`),
  calendar: (from: string, to: string) => request<{ items: CalItem[] }>("GET", `/calendar?from=${from}&to=${to}`),
  createCategory: (name: string, color: string) => request<{ id: number }>("POST", "/categories", { name, color }),
  updateCategory: (id: number, name: string, color: string) => request<{ ok: true }>("PUT", `/categories/${id}`, { name, color }),
  deleteCategory: (id: number) => request<{ ok: true }>("DELETE", `/categories/${id}`),
  occurrence: (id: number) => request<Occurrence>("GET", `/occurrences/${id}`),
  snooze: (id: number, until: number) => request<{ ok: true }>("POST", `/occurrences/${id}/snooze`, { until }),
  done: (id: number) => request<{ ok: true }>("POST", `/occurrences/${id}/done`),
  metrics: () => request<{ metrics: Metric[]; points: MetricPoint[]; today: string }>("GET", "/metrics"),
  createMetric: (m: MetricInput) => request<{ id: number }>("POST", "/metrics", m),
  updateMetric: (id: number, m: MetricInput) => request<{ ok: true }>("PUT", `/metrics/${id}`, m),
  deleteMetric: (id: number) => request<{ ok: true }>("DELETE", `/metrics/${id}`),
  measure: (day: string, values: Record<number, number>, occ?: number) => request<{ saved: number }>("POST", "/measurements", { day, values, occ }),
  deleteMeasurement: (id: number) => request<{ ok: true }>("DELETE", `/measurements/${id}`),
  teams: () => request<{ teams: TeamSummary[] }>("GET", "/teams"),
  createTeam: (name: string) => request<{ id: number }>("POST", "/teams", { name }),
  team: (id: number) => request<Team>("GET", `/teams/${id}`),
  renameTeam: (id: number, name: string) => request<{ ok: true }>("PUT", `/teams/${id}`, { name }),
  newInvite: (id: number) => request<{ link: string }>("POST", `/teams/${id}/invite`),
  removeMember: (id: number, userId: number) => request<{ ok: true }>("DELETE", `/teams/${id}/members/${userId}`),
  deleteTeam: (id: number) => request<{ ok: true }>("DELETE", `/teams/${id}`),
  feed: (id: number, before?: number, author?: number) =>
    request<{ items: FeedItem[]; more: boolean }>("GET", `/teams/${id}/feed?${new URLSearchParams({ ...(before ? { before: String(before) } : {}), ...(author ? { author: String(author) } : {}) })}`),
  react: (eventId: number, emoji: string) => request<{ on: boolean }>("POST", `/feed/${eventId}/react`, { emoji }),
  setReactNotify: (mode: ReactNotify) => request<{ mode: ReactNotify }>("PUT", "/me/react-notify", { mode }),
  reading: () => request<ReadingData>("GET", "/reading"),
  setReadingGoal: (goal: number) => request<{ goal: number }>("PUT", "/reading/goal", { goal }),
  createBook: (b: BookInput) => request<{ id: number }>("POST", "/books", b),
  updateBook: (id: number, b: BookInput) => request<{ ok: true }>("PUT", `/books/${id}`, b),
  deleteBook: (id: number) => request<{ ok: true }>("DELETE", `/books/${id}`),
  setPage: (id: number, page: number, occ?: number) => request<{ delta: number; finished: boolean; book: Book }>("POST", `/books/${id}/position`, { page, occ }),
  draft: (id: number) => request<{ title: string; rule: Rule; persistent: boolean }>("GET", `/drafts/${id}`),
};

export function confirmDialog(text: string): Promise<boolean> {
  if (tgApp?.showConfirm && tgApp.isVersionAtLeast?.("6.2")) {
    return new Promise((resolve) => tgApp.showConfirm(text, resolve));
  }
  return Promise.resolve(window.confirm(text));
}

/** Лёгкая вибрация на телефоне — подтверждение действия */
export const haptic = (type: "success" | "warning" | "error" = "success") => tgApp?.HapticFeedback?.notificationOccurred?.(type);
