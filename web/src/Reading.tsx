import { useEffect, useMemo, useState } from "react";
import { fmtPace, forecastDay, pace, percent, pluralRu, readPages, streak, sumLogs, totalPages, daysBetween, type DayLog } from "../../shared/reading";
import { dayIndex } from "../../shared/metrics";
import { fmtDateRu, fmtDay } from "../../shared/schedule";
import { api, confirmDialog, haptic, type Book, type BookInput, type BookStatus, type ReadingData } from "./api";
import { Chips, Empty, Loading, ProgressNav, flash, go, useLoad } from "./ui";

const dateRu = (day: string, withYear = false) => fmtDateRu(dayIndex(day), withYear);
const addDays = (day: string, n: number) => fmtDay(dayIndex(day) + n);
const daysWord = (n: number) => pluralRu(n, ["день", "дня", "дней"]);

const TABS: { value: BookStatus; label: string }[] = [
  { value: "reading", label: "Читаю" },
  { value: "queue", label: "В очереди" },
  { value: "done", label: "Прочитано" },
];

const RANGES = [
  { value: 7, label: "7 дней" },
  { value: 30, label: "Месяц" },
];

export function Reading(props: { occ?: number }) {
  const { data, error, reload } = useLoad<ReadingData>(() => api.reading(), []);
  const [tab, setTab] = useState<BookStatus>("reading");

  const logs = useMemo(() => {
    const byBook = new Map<number, DayLog>();
    for (const l of data?.log ?? []) {
      const m = byBook.get(l.bookId) ?? {};
      m[l.day] = l.pages;
      byBook.set(l.bookId, m);
    }
    return { byBook, all: sumLogs([...byBook.values()]) };
  }, [data]);

  if (error) return <Empty title="Не получилось загрузить">{error}</Empty>;
  if (!data) return <Loading />;

  const counts = Object.fromEntries(TABS.map((t) => [t.value, data.books.filter((b) => b.status === t.value).length])) as Record<BookStatus, number>;
  const lastDay = (b: Book) => Object.keys(logs.byBook.get(b.id) ?? {}).sort().at(-1) ?? "";
  const items = data.books.filter((b) => b.status === tab);
  if (tab === "done") items.sort((a, b) => (b.finishedDay ?? "").localeCompare(a.finishedDay ?? ""));
  else if (tab === "reading") items.sort((a, b) => lastDay(b).localeCompare(lastDay(a)));

  return (
    <>
      <ProgressNav current="reading" />
      <h1>Чтение</h1>
      {data.books.length ? (
        <>
          <Stats data={data} all={logs.all} reload={reload} />
          <WeekChart all={logs.all} goal={data.goal} today={data.today} />
          <Chips options={TABS.map((t) => ({ value: t.value, label: `${t.label} · ${counts[t.value]}` }))} value={tab} onChange={setTab} />
          {items.map((b) => (
            <BookCard key={b.id} book={b} log={logs.byBook.get(b.id) ?? {}} today={data.today} occ={props.occ} reload={reload} />
          ))}
          {!items.length && (
            <p className="hint r-empty">
              {tab === "reading" ? "Сейчас ничего не читаете. Начните книгу из очереди или добавьте новую." : tab === "queue" ? "Очередь пуста." : "Прочитанные книги появятся здесь."}
            </p>
          )}
        </>
      ) : (
        <Empty title="Отслеживайте чтение">
          <p>Добавьте книгу, которую читаете: название и страницы. Каждый вечер бот напомнит почитать, а здесь будут серия, темп и прогноз, когда дочитаете.</p>
        </Empty>
      )}
      <button type="button" className="btn wide" onClick={() => go("/book/new")}>
        + Добавить книгу
      </button>
    </>
  );
}

function Stats(props: { data: ReadingData; all: DayLog; reload: () => void }) {
  const { data, all } = props;
  const [editGoal, setEditGoal] = useState(false);
  const [goal, setGoal] = useState(String(data.goal));
  const today = all[data.today] ?? 0;
  const s = streak(all, data.today);
  const p = pace(all, data.today);

  const saveGoal = async () => {
    const g = Number(goal);
    if (!(Number.isInteger(g) && g >= 1 && g <= 1000)) return flash("Цель — от 1 до 1000 страниц");
    try {
      await api.setReadingGoal(g);
      setEditGoal(false);
      props.reload();
    } catch (e) {
      flash((e as Error).message);
    }
  };

  return (
    <div className="m-summary r-stats">
      <div>
        <span className="m-lbl">Сегодня</span>
        <b className="m-big">
          {today} <small className="hint">из {data.goal} стр.</small>
        </b>
        <div className="m-bar">
          <i style={{ width: `${Math.min(100, (today / data.goal) * 100)}%`, background: "var(--accent)" }} />
        </div>
        {editGoal ? (
          <span className="row-inline r-goal">
            <input inputMode="numeric" value={goal} onChange={(e) => setGoal(e.target.value)} aria-label="Цель, страниц в день" autoFocus />
            <button type="button" className="link-btn" onClick={saveGoal}>
              OK
            </button>
          </span>
        ) : (
          <button type="button" className="link-btn r-goal-btn" onClick={() => setEditGoal(true)}>
            {today >= data.goal ? "Цель выполнена ✓" : `Осталось ${data.goal - today}`} · изменить цель
          </button>
        )}
      </div>
      <div>
        <span className="m-lbl">Серия</span>
        <b className="m-big">
          {s} <small className="hint">{daysWord(s)} подряд</small>
        </b>
        <span className="hint">{s === 0 ? "Запишите страницы — и серия начнётся" : today > 0 ? "Сегодня уже засчитано" : "Почитайте сегодня, чтобы продлить"}</span>
        <span className="m-lbl r-pace-lbl">Темп</span>
        <b>{p > 0 ? `${fmtPace(p)} стр. в день` : "—"}</b>
        <span className="hint">за последние 14 дней</span>
      </div>
    </div>
  );
}

function WeekChart(props: { all: DayLog; goal: number; today: string }) {
  const [range, setRange] = useState(7);
  const days = Array.from({ length: range }, (_, i) => addDays(props.today, i - range + 1));
  const values = days.map((d) => props.all[d] ?? 0);
  const max = Math.max(props.goal, 1, ...values);
  const sum = values.reduce((a, b) => a + b, 0);
  const met = values.filter((v) => v >= props.goal).length;
  const labelEvery = range === 7 ? 1 : 5;
  return (
    <section className="r-week">
      <Chips options={RANGES} value={range} onChange={setRange} />
      <div className="r-chart" style={{ gridTemplateColumns: `repeat(${range}, minmax(0, 1fr))`, gap: range === 7 ? 8 : 2 }}>
        <div className="r-goal-line" style={{ bottom: `${(props.goal / max) * 100}%` }}>
          <span>цель {props.goal}</span>
        </div>
        {values.map((v, i) => (
          <div key={days[i]} className={`r-col${v >= props.goal ? " met" : ""}${v === 0 ? " zero" : ""}`} style={{ height: `${(v / max) * 100}%` }} title={`${dateRu(days[i])}: ${v} стр.`} />
        ))}
      </div>
      <div className="r-labels" style={{ gridTemplateColumns: `repeat(${range}, minmax(0, 1fr))`, gap: range === 7 ? 8 : 2 }}>
        {days.map((d, i) => (
          <span key={d} className={i === range - 1 ? "today" : ""}>
            {(range - 1 - i) % labelEvery === 0 ? (range === 7 ? values[i] : dateRu(d).split(" ")[0]) : ""}
          </span>
        ))}
      </div>
      <p className="hint">
        За {range === 7 ? "7 дней" : "30 дней"}: {sum} стр., цель выполнена в {met} из {range} {daysWord(range)}.
      </p>
    </section>
  );
}

function BookCard(props: { book: Book; log: DayLog; today: string; occ?: number; reload: () => void }) {
  const { book: b, log, today } = props;
  const [page, setPage] = useState("");
  const [busy, setBusy] = useState(false);
  const started = readPages(b) > 0;
  const pct = percent(b);

  const record = async (e: React.FormEvent) => {
    e.preventDefault();
    const n = Number(page);
    if (!Number.isInteger(n) || n < 0) return flash("Номер страницы — число");
    setBusy(true);
    try {
      const res = await api.setPage(b.id, n, props.occ);
      haptic();
      flash(res.finished ? `🎉 Книга дочитана: «${b.title}»` : res.delta > 0 ? `+${res.delta} стр. · «${b.title}»` : res.delta < 0 ? `Исправлено: стр. ${res.book.pos}` : "Без изменений");
      setPage("");
      props.reload();
    } catch (err) {
      flash((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const start = async () => {
    try {
      await api.updateBook(b.id, { ...b, status: "reading" });
      props.reload();
    } catch (err) {
      flash((err as Error).message);
    }
  };

  let meta: string | null = null;
  if (b.status === "reading") {
    const left = totalPages(b) - readPages(b);
    const f = forecastDay(b, log, today);
    const p = pace(log, today);
    meta = f && p > 0 ? `Осталось ${left} стр. При ${fmtPace(p)} стр. в день дочитаете к ${dateRu(f)}.` : `Осталось ${left} стр. Прогноз появится после новых записей.`;
  } else if (b.status === "done") {
    meta = `Дочитана${b.finishedDay ? ` ${dateRu(b.finishedDay, true)}` : ""}`;
    if (b.startedDay && b.finishedDay) {
      const d = daysBetween(b.startedDay, b.finishedDay) + 1;
      meta += ` · ${d} ${daysWord(d)}, около ${fmtPace(totalPages(b) / d)} стр. в день`;
    }
  }

  return (
    <article className="card r-book">
      <div className="row r-book-head">
        <div>
          <b className="r-title">{b.title}</b>
          {b.author && <div className="hint">{b.author}</div>}
        </div>
        <span className="hint r-pages">{started ? `стр. ${b.pos} из ${b.lastPage} · ${pct}%` : `стр. ${b.firstPage}–${b.lastPage}`}</span>
      </div>
      {b.status !== "queue" && (
        <div className="r-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-label="Прочитано">
          <i style={{ width: `${pct}%` }} />
        </div>
      )}
      {b.status === "reading" && b.startedDay && started && (
        <p className="hint">
          Начата {dateRu(b.startedDay)}, {daysBetween(b.startedDay, today) + 1}-й день
        </p>
      )}
      {meta && <p className="hint">{meta}</p>}
      <div className="row-inline r-actions">
        {b.status === "reading" && (
          <form className="row-inline r-log" onSubmit={record}>
            <input className="num" inputMode="numeric" value={page} placeholder={started ? `стр. ${b.pos}` : `стр. ${b.firstPage}`} onChange={(e) => setPage(e.target.value)} aria-label="Остановился на странице" />
            <button type="submit" className="btn primary small" disabled={busy || !page.trim()}>
              Записать
            </button>
          </form>
        )}
        {b.status === "queue" && (
          <button type="button" className="btn primary small" onClick={start}>
            Начать читать
          </button>
        )}
        <button type="button" className="link-btn r-edit" onClick={() => go(`/book/${b.id}`)}>
          Изменить
        </button>
      </div>
    </article>
  );
}

const STATUS_OPTIONS: { value: BookStatus; label: string }[] = [
  { value: "reading", label: "Читаю" },
  { value: "queue", label: "В очередь" },
  { value: "done", label: "Прочитана" },
];

/** Добавить или изменить книгу */
export function BookForm(props: { id?: number }) {
  const { data, error } = useLoad<ReadingData>(() => api.reading(), []);
  const existing = props.id ? data?.books.find((b) => b.id === props.id) : undefined;
  const [form, setForm] = useState<{ title: string; author: string; first: string; last: string; pos: string; status: BookStatus } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (form || !data) return;
    if (existing) {
      setForm({
        title: existing.title,
        author: existing.author,
        first: String(existing.firstPage),
        last: String(existing.lastPage),
        pos: readPages(existing) > 0 ? String(existing.pos) : "",
        status: existing.status,
      });
    } else if (!props.id) setForm({ title: "", author: "", first: "1", last: "", pos: "", status: "reading" });
  }, [data, existing, form, props.id]);

  if (error) return <Empty title="Не получилось загрузить">{error}</Empty>;
  if (!data) return <Loading />;
  if (props.id && !existing) return <Empty title="Книга не найдена" />;
  if (!form) return <Loading />;

  const set = (patch: Partial<typeof form>) => setForm({ ...form, ...patch });

  const save = async () => {
    const input: BookInput = {
      title: form.title,
      author: form.author,
      firstPage: Number(form.first || 1),
      lastPage: Number(form.last),
      pos: form.pos.trim() ? Number(form.pos) : null,
      status: form.status,
    };
    if (!input.title.trim()) return flash("Укажите название");
    if (!(input.lastPage >= input.firstPage)) return flash("Последняя страница — не меньше первой");
    setBusy(true);
    try {
      if (props.id) await api.updateBook(props.id, input);
      else await api.createBook(input);
      haptic();
      flash(props.id ? "Сохранено" : "Книга добавлена. Каждый вечер в 21:00 я напомню почитать — время можно поменять в «Списке».");
      go("/reading");
    } catch (e) {
      flash((e as Error).message);
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!(await confirmDialog(`Удалить «${form.title}»? Книга и её история пропадут.`))) return;
    try {
      await api.deleteBook(props.id!);
      go("/reading");
    } catch (e) {
      flash((e as Error).message);
    }
  };

  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <h1>{props.id ? "Книга" : "Новая книга"}</h1>
      <label>
        <span className="label">Название</span>
        <input value={form.title} maxLength={200} placeholder="Например, «Война и мир»" autoFocus={!props.id} onChange={(e) => set({ title: e.target.value })} />
      </label>
      <label>
        <span className="label">Автор</span>
        <input value={form.author} maxLength={120} onChange={(e) => set({ author: e.target.value })} />
      </label>
      <div className="r-pair">
        <label>
          <span className="label">Первая страница текста</span>
          <input inputMode="numeric" value={form.first} onChange={(e) => set({ first: e.target.value })} />
        </label>
        <label>
          <span className="label">Последняя страница</span>
          <input inputMode="numeric" value={form.last} onChange={(e) => set({ last: e.target.value })} />
        </label>
      </div>
      <p className="hint">Можно не считать предисловие и примечания: тогда прогресс будет честнее.</p>
      <label>
        <span className="label">Остановились на странице</span>
        <input inputMode="numeric" value={form.pos} placeholder="пусто — ещё не начата" onChange={(e) => set({ pos: e.target.value })} />
      </label>
      <span className="label">Статус</span>
      <Chips options={STATUS_OPTIONS} value={form.status} onChange={(status) => set({ status })} />
      <div className="form-actions">
        <button type="submit" className="btn primary wide" disabled={busy}>
          {props.id ? "Сохранить" : "Добавить"}
        </button>
        {props.id && (
          <button type="button" className="btn danger wide" onClick={remove}>
            Удалить книгу
          </button>
        )}
      </div>
    </form>
  );
}
