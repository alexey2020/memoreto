import { useMemo, useState } from "react";
import { dayNum, dayParts, fmtDateRu, fmtDay, fmtMinutes, localDay, localMinutes } from "../../shared/schedule";
import { api, type CalItem, type CalState, type Me } from "./api";
import { Dot, Empty, Loading, go, useLoad } from "./ui";

const MONTHS = ["Январь", "Февраль", "Март", "Апрель", "Май", "Июнь", "Июль", "Август", "Сентябрь", "Октябрь", "Ноябрь", "Декабрь"];
const WD = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];
const WD_LONG = ["понедельник", "вторник", "среда", "четверг", "пятница", "суббота", "воскресенье"];

export const STATE_ICON: Record<CalState, string> = { planned: "", pending: "🔔", active: "🔔", snoozed: "⏰", done: "✅", missed: "⏭" };
export const STATE_TEXT: Record<CalState, string> = {
  planned: "запланировано",
  pending: "отправляется",
  active: "ждёт отметки",
  snoozed: "отложено",
  done: "сделано",
  missed: "пропущено",
};

/** Выбранный месяц и день запоминаем, чтобы после редактирования вернуться туда же */
const saved: { month: { y: number; m: number } | null; day: number | null } = { month: null, day: null };

export function Calendar(props: { me: Me }) {
  const { tz, categories } = props.me;
  const today = localDay(Date.now(), tz);
  const t = dayParts(today);
  const [month, setMonth] = useState(saved.month ?? { y: t.y, m: t.m });
  const [selected, setSelected] = useState(saved.day ?? today);
  saved.month = month;
  saved.day = selected;

  // Сетка: 6 недель с понедельника, в который попадает 1-е число
  const first = dayNum(month.y, month.m, 1);
  const gridStart = first - (dayParts(first).wd - 1);
  const days = Array.from({ length: 42 }, (_, i) => gridStart + i);

  const { data, error } = useLoad(() => api.calendar(fmtDay(gridStart), fmtDay(gridStart + 42)), [gridStart]);

  const byDay = useMemo(() => {
    const map = new Map<number, CalItem[]>();
    for (const item of data?.items ?? []) {
      const d = localDay(item.at, tz);
      if (!map.has(d)) map.set(d, []);
      map.get(d)!.push(item);
    }
    return map;
  }, [data, tz]);

  const color = (id: number | null) => categories.find((c) => c.id === id)?.color ?? null;

  const shift = (delta: number) => {
    const m0 = month.m - 1 + delta;
    setMonth({ y: month.y + Math.floor(m0 / 12), m: ((m0 % 12) + 12) % 12 + 1 });
  };
  const goToday = () => {
    setMonth({ y: t.y, m: t.m });
    setSelected(today);
  };

  // Дела без времени — вверху дня
  const dayItems = [...(byDay.get(selected) ?? [])].sort((a, b) => Number(!!b.allDay) - Number(!!a.allDay));
  const sp = dayParts(selected);

  return (
    <>
      <div className="cal-head">
        <button type="button" className="icon-btn" onClick={() => shift(-1)} aria-label="Предыдущий месяц">
          ‹
        </button>
        <h1>
          {MONTHS[month.m - 1]} {month.y !== t.y ? month.y : ""}
        </h1>
        <button type="button" className="icon-btn" onClick={() => shift(1)} aria-label="Следующий месяц">
          ›
        </button>
        {(month.y !== t.y || month.m !== t.m || selected !== today) && (
          <button type="button" className="link-btn" onClick={goToday}>
            Сегодня
          </button>
        )}
      </div>

      <div className="cal-grid" role="grid">
        {WD.map((w) => (
          <div key={w} className="cal-wd" role="columnheader">
            {w}
          </div>
        ))}
        {days.map((d) => {
          const p = dayParts(d);
          const items = byDay.get(d) ?? [];
          const colors = [...new Set(items.map((i) => color(i.categoryId) ?? "var(--hint)"))].slice(0, 4);
          const cls = ["cal-day", p.m !== month.m && "other", d === today && "today", d === selected && "sel", d < today && "past"].filter(Boolean).join(" ");
          return (
            <button key={d} type="button" role="gridcell" aria-selected={d === selected} aria-label={`${fmtDateRu(d)}, напоминаний: ${items.length}`} className={cls} onClick={() => setSelected(d)}>
              <span className="cal-num">{p.d}</span>
              <span className="cal-dots">
                {colors.map((c) => (
                  <Dot key={c} color={c} size={6} />
                ))}
              </span>
            </button>
          );
        })}
      </div>

      <h2 className="day-title">
        {selected === today ? "Сегодня" : selected === today + 1 ? "Завтра" : fmtDateRu(selected, sp.y !== t.y)}
        <span className="hint">, {WD_LONG[sp.wd - 1]}</span>
      </h2>
      {error && <p className="error">{error}</p>}
      {!data && !error && <Loading />}
      {data && dayItems.length === 0 && <Empty title="Ничего не запланировано" />}
      <ul className="list">
        {dayItems.map((i, n) => (
          <li key={`${i.reminderId}:${i.at}:${n}`}>
            <button type="button" className={`item state-${i.state}`} onClick={() => go(`/r/${i.reminderId}`)}>
              <span className="item-time">{i.allDay ? "весь день" : fmtMinutes(localMinutes(i.at, tz))}</span>
              <Dot color={color(i.categoryId)} />
              <span className="item-title">{i.title}</span>
              {i.state !== "planned" && (
                <span className="item-state" title={STATE_TEXT[i.state]} aria-label={STATE_TEXT[i.state]}>
                  {STATE_ICON[i.state]}
                </span>
              )}
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}
