import { useState } from "react";
import { fmtDay, fmtMinutes, fmtWhen, localDay, localMinutes, localToUtc, parseDate, parseTime } from "../../shared/schedule";
import { api, haptic, tgApp, type Me } from "./api";
import { Empty, Loading, flash, useLoad } from "./ui";

/** «Отложить на своё время» — открывается кнопкой под пришедшим напоминанием */
export function Snooze(props: { me: Me; id: number }) {
  const { tz } = props.me;
  const { data, error } = useLoad(() => api.occurrence(props.id), [props.id]);
  const now = Date.now();
  const today = localDay(now, tz);
  const [date, setDate] = useState(fmtDay(today));
  const [time, setTime] = useState(fmtMinutes(Math.min(23 * 60 + 59, Math.ceil((localMinutes(now, tz) + 60) / 15) * 15)));
  const [busy, setBusy] = useState(false);

  if (error) return <p className="error">{error}</p>;
  if (!data) return <Loading />;
  if (data.state === "done" || data.state === "missed") {
    return <Empty title={data.state === "done" ? "Уже сделано ✅" : "Это напоминание уже закрыто"}>{data.title}</Empty>;
  }

  const at = (day: number, minutes: number) => localToUtc(day, minutes, tz);
  const minutesNow = localMinutes(now, tz);
  const quick = [
    { label: "Через 15 минут", until: now + 15 * 60_000 },
    { label: "Через 2 часа", until: now + 120 * 60_000 },
    minutesNow < 19 * 60 ? { label: "Сегодня вечером, 19:00", until: at(today, 19 * 60) } : null,
    { label: "Завтра утром, 09:00", until: at(today + 1, 9 * 60) },
    { label: "Завтра в это же время", until: now + 86_400_000 },
  ].filter(Boolean) as { label: string; until: number }[];

  const submit = async (until: number) => {
    setBusy(true);
    try {
      await api.snooze(props.id, until);
      haptic();
      flash(`Отложено до ${fmtWhen(until, tz)}`);
      // Вернуться в чат — там уже видно, до какого времени отложено
      setTimeout(() => tgApp?.close?.(), 700);
    } catch (e) {
      haptic("error");
      flash((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const custom = () => {
    const d = parseDate(date);
    const t = parseTime(time);
    if (d === null || t === null) return flash("Выберите дату и время");
    submit(at(d, t));
  };

  return (
    <>
      <h1>Отложить</h1>
      <p>
        <b>{data.title}</b>
      </p>
      {data.state === "snoozed" && data.fireAt && <p className="hint">Сейчас отложено до {fmtWhen(data.fireAt, tz)}</p>}
      <ul className="list">
        {quick.map((q) => (
          <li key={q.label}>
            <button type="button" className="item" disabled={busy} onClick={() => submit(q.until)}>
              <span className="item-title">{q.label}</span>
            </button>
          </li>
        ))}
      </ul>
      <h2>Своё время</h2>
      <div className="row-inline">
        <input type="date" value={date} min={fmtDay(today)} onChange={(e) => setDate(e.target.value)} />
        <input type="time" value={time} onChange={(e) => setTime(e.target.value)} />
        <button type="button" className="btn primary" disabled={busy} onClick={custom}>
          Отложить
        </button>
      </div>
      <hr />
      <button
        type="button"
        className="btn wide"
        disabled={busy}
        onClick={async () => {
          await api.done(props.id);
          haptic();
          flash("Отмечено ✅");
          setTimeout(() => tgApp?.close?.(), 700);
        }}
      >
        ✅ Уже сделано
      </button>
    </>
  );
}
