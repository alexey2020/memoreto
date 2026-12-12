/**
 * Адреса страниц. На memoreto.me: «/» — сайт, «/planning/», «/changelog/» и «/privacy/» — его разделы, «/app/» — приложение.
 * Старый адрес (*.workers.dev) остаётся рабочим: на нём вебхук Telegram, вебхуки колец и кнопки
 * приложения в старых сообщениях («/»). Страницы сайта с него переводят на новый адрес.
 * Сами файлы лежат в web/public/about/ (сайт) и в корне сборки (приложение).
 */
import type { Env } from "./types";

export const SITE = "https://memoreto.me";
const MAIN_HOST = new URL(SITE).hostname;

/** Адрес страницы → файл в сборке */
const PAGES: Record<string, string> = { "/": "/about/", "/planning/": "/about/planning/", "/privacy/": "/about/privacy/", "/changelog/": "/about/changelog/", "/app/": "/" };

/** Куда перевести запрос; null — отвечать на месте */
export function redirectFor(url: URL): string | null {
  const old = url.hostname.endsWith(".workers.dev");
  let path = url.pathname;
  // Прежние адреса сайта: /about/… → /…
  if (path === "/about" || path.startsWith("/about/")) path = `/${path.slice("/about".length).replace(/^\/+/, "")}`;
  else if (old) return null;
  if (!path.endsWith("/") && PAGES[`${path}/`]) path += "/";
  if (old) return `${SITE}${path}${url.search}`;
  const known = url.hostname === MAIN_HOST || url.hostname === `www.${MAIN_HOST}`;
  if (known && (url.hostname !== MAIN_HOST || url.protocol === "http:")) return `${SITE}${path}${url.search}`;
  return path === url.pathname ? null : `${path}${url.search}`;
}

export async function servePage(env: Env, req: Request): Promise<Response> {
  const url = new URL(req.url);
  const to = redirectFor(url);
  if (to) return new Response(null, { status: 301, headers: { Location: to } });
  const file = url.hostname.endsWith(".workers.dev") ? undefined : PAGES[url.pathname];
  return env.ASSETS.fetch(file ? new Request(new URL(file, url), req) : req);
}
