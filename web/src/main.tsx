import { useEffect } from "react";
import { createRoot } from "react-dom/client";
import { api, hasAuth, tgApp, type Me } from "./api";
import { Calendar } from "./Calendar";
import { List } from "./List";
import { MeasureForm, MetricForm } from "./MetricForms";
import { Metrics } from "./Metrics";
import { BookForm, Reading } from "./Reading";
import { ReminderForm } from "./ReminderForm";
import { Settings } from "./Settings";
import { Snooze } from "./Snooze";
import { Privacy, TeamAbout, TeamFeed, Teams } from "./Teams";
import { Empty, Toast, go, useHash, useLoad } from "./ui";
import "./styles.css";

// Кнопки бота открывают нужный экран через ?go=/snooze/5: hash для этого не годится, его занимает Telegram.
{
  const params = new URLSearchParams(location.search);
  const target = params.get("go");
  params.delete("go");
  const search = params.size ? `?${params}` : "";
  if (target?.startsWith("/")) history.replaceState(null, "", `${location.pathname}${search}#${target}`);
  else if (!location.hash.startsWith("#/")) history.replaceState(null, "", `${location.pathname}${search}#/`);
}

const TABS = [
  { path: "/", label: "Календарь", icon: "📅" },
  { path: "/list", label: "Список", icon: "📋" },
  // «Прогресс»: чтение и замеры; вкладка ведёт туда, где были в прошлый раз
  { path: "/reading", label: "Прогресс", icon: "📈", also: ["/metrics"] },
  { path: "/teams", label: "Команды", icon: "👥" },
  { path: "/settings", label: "Настройки", icon: "⚙️" },
] as const;

let tzAutoTried = false;

function App() {
  const hash = useHash();
  const { data: me, error, reload } = useLoad<Me | null>(() => (hasAuth ? api.me() : Promise.resolve(null)), []);
  const [path, query] = hash.split("?");
  const params = new URLSearchParams(query ?? "");
  const tabOf = (t: (typeof TABS)[number]) => t.path === path || ("also" in t && (t.also as readonly string[]).includes(path));
  const isTab = TABS.some(tabOf);
  if (path === "/reading" || path === "/metrics") localStorage.setItem("progress", path);
  const progressPath = localStorage.getItem("progress") ?? "/reading";

  useEffect(() => {
    tgApp?.ready?.();
    tgApp?.expand?.();
  }, []);

  // Пояс ещё не выбран — берём его с телефона. Выбранный вручную сервер не перезапишет.
  useEffect(() => {
    if (!me || me.tzSet || tzAutoTried) return;
    tzAutoTried = true;
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz) api.setTz(tz, true).then(reload, () => {});
  }, [me, reload]);

  useEffect(() => {
    const back = tgApp?.BackButton;
    if (!back) return;
    const onBack = () => (history.length > 1 ? history.back() : go("/"));
    if (isTab) back.hide();
    else back.show();
    back.onClick(onBack);
    return () => back.offClick(onBack);
  }, [isTab]);

  if (!hasAuth) {
    // Открыли адрес в обычном браузере, а не из Telegram — показываем описание бота
    location.replace("/about/");
    return (
      <main>
        <Empty title="Откройте приложение из Telegram">Это приложение работает внутри Telegram-бота: откройте его кнопкой в чате с ботом.</Empty>
      </main>
    );
  }
  if (error) return <Empty title="Не получилось войти">{error}</Empty>;
  if (!me) return null;

  const edit = /^\/r\/(\d+)$/.exec(path);
  const snoozeMatch = /^\/snooze\/(\d+)$/.exec(path);
  const metricMatch = /^\/metric\/(\d+)$/.exec(path);
  const bookMatch = /^\/book\/(\d+)$/.exec(path);
  const teamMatch = /^\/team\/(\d+)(\/about)?$/.exec(path);
  const draftId = Number(params.get("draft")) || undefined;

  let page;
  if (edit) page = <ReminderForm key={`r${edit[1]}`} me={me} id={Number(edit[1])} onCategoriesChanged={reload} />;
  else if (path === "/new") page = <ReminderForm key={`new${draftId ?? ""}`} me={me} draftId={draftId} onCategoriesChanged={reload} />;
  else if (snoozeMatch) page = <Snooze me={me} id={Number(snoozeMatch[1])} />;
  else if (path === "/list") page = <List me={me} />;
  else if (path === "/metrics") page = <Metrics />;
  else if (path === "/reading") page = <Reading occ={Number(params.get("occ")) || undefined} />;
  else if (path === "/book/new") page = <BookForm key="new" />;
  else if (bookMatch) page = <BookForm key={`b${bookMatch[1]}`} id={Number(bookMatch[1])} />;
  else if (path === "/measure") page = <MeasureForm occ={Number(params.get("occ")) || undefined} />;
  else if (path === "/metric/new") page = <MetricForm key="new" />;
  else if (metricMatch) page = <MetricForm key={`m${metricMatch[1]}`} id={Number(metricMatch[1])} />;
  else if (path === "/teams") page = <Teams />;
  else if (path === "/teams/privacy") page = <Privacy me={me} reload={reload} />;
  else if (teamMatch && teamMatch[2]) page = <TeamAbout key={`ta${teamMatch[1]}`} id={Number(teamMatch[1])} />;
  else if (teamMatch) page = <TeamFeed key={`tf${teamMatch[1]}`} me={me} id={Number(teamMatch[1])} />;
  else if (path === "/settings") page = <Settings me={me} reload={reload} />;
  else page = <Calendar me={me} />;

  return (
    <>
      <main className={isTab ? "with-tabs" : ""}>
        {!isTab && !tgApp?.initData && (
          <button type="button" className="back" onClick={() => (history.length > 1 ? history.back() : go("/"))}>
            ← Назад
          </button>
        )}
        {page}
      </main>
      <Toast />
      {isTab && (
        <>
          {(path === "/" || path === "/list") && (
            <a className="fab" href="#/new" aria-label="Новое напоминание">
              +
            </a>
          )}
          <nav className="tabs">
            {TABS.map((t) => (
              <a key={t.path} href={`#${"also" in t ? progressPath : t.path}`} className={tabOf(t) ? "on" : ""}>
                <span aria-hidden>{t.icon}</span>
                {t.label}
              </a>
            ))}
          </nav>
        </>
      )}
    </>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
