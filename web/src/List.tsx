import { useState } from "react";
import { fmtNext } from "../../shared/schedule";
import { api, haptic, type Me, type Reminder } from "./api";
import { Dot, Empty, Loading, Switch, flash, go, useLoad } from "./ui";

export function List(props: { me: Me }) {
  const { tz, categories } = props.me;
  const { data, error, reload } = useLoad(() => api.reminders(), []);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState<number | null>(null);

  if (error) return <p className="error">{error}</p>;
  if (!data) return <Loading />;

  const q = query.trim().toLowerCase();
  const shown = data.reminders.filter((r) => !q || r.title.toLowerCase().includes(q) || r.note.toLowerCase().includes(q));

  // Группы в порядке категорий, «Без категории» — в конце
  const groups = [...categories.map((c) => ({ id: c.id as number | null, name: c.name, color: c.color as string | null })), { id: null, name: "Без категории", color: null }]
    .map((g) => ({ ...g, items: shown.filter((r) => r.categoryId === g.id) }))
    .filter((g) => g.items.length > 0);

  const toggle = async (r: Reminder, enabled: boolean) => {
    setBusy(r.id);
    try {
      await api.setEnabled(r.id, enabled);
      haptic();
      flash(enabled ? "Включено" : "Выключено — напоминать не буду");
      reload();
    } catch (e) {
      flash((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <h1>Напоминания</h1>
      {data.reminders.length > 5 && <input className="search" type="search" placeholder="Поиск" value={query} onChange={(e) => setQuery(e.target.value)} />}
      {data.reminders.length === 0 && (
        <Empty title="Пока пусто">
          Нажмите «+», чтобы добавить напоминание, или просто напишите боту, например: «таблетки каждый день в 9 и 21».
        </Empty>
      )}
      {data.reminders.length > 0 && shown.length === 0 && <Empty title="Ничего не найдено" />}
      {groups.map((g) => (
        <section key={g.id ?? "none"}>
          {(categories.length > 0 || g.id !== null) && (
            <h2 className="group-title">
              <Dot color={g.color} /> {g.name}
            </h2>
          )}
          <ul className="list">
            {g.items.map((r) => (
              <li key={r.id}>
                <div className={r.enabled ? "item" : "item off"} role="button" tabIndex={0} onClick={() => go(`/r/${r.id}`)} onKeyDown={(e) => e.key === "Enter" && go(`/r/${r.id}`)}>
                  <span className="item-main">
                    <span className="item-title">
                      {r.title}
                      {r.nagEvery ? <span title="Настойчивый режим"> 🔁</span> : null}
                    </span>
                    <span className="hint">{r.ruleText}</span>
                    {r.enabled && r.nextAt && <span className="hint">Ближайшее: {fmtNext(r.rule, r.nextAt, tz)}</span>}
                    {r.enabled && !r.nextAt && <span className="hint">Больше не сработает</span>}
                  </span>
                  <Switch checked={r.enabled} label={r.enabled ? "Выключить" : "Включить"} onChange={(v) => busy !== r.id && toggle(r, v)} />
                </div>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </>
  );
}
