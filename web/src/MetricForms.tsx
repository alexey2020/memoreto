import { useEffect, useState } from "react";
import { COLORS } from "../../shared/colors";
import { fmtValue, parseValue } from "../../shared/metrics";
import { api, confirmDialog, haptic, tgApp, type Metric } from "./api";
import { useMetrics } from "./Metrics";
import { Chips, Dot, Empty, Loading, flash, go } from "./ui";

/** Внести замер: все показатели на одном экране. occ — напоминание о замере, которое закроется после сохранения. */
export function MeasureForm(props: { occ?: number }) {
  const { data: raw, error } = useMetrics();
  // Чтение считается само — его в форму замера не выводим
  const data = raw && { ...raw, metrics: raw.metrics.filter((m) => !m.auto) };
  const [day, setDay] = useState("");
  const [values, setValues] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (data && !day) setDay(data.today);
  }, [data, day]);

  if (error) return <Empty title="Не получилось загрузить">{error}</Empty>;
  if (!data) return <Loading />;
  if (!data.metrics.length) {
    return (
      <Empty title="Пока нет показателей">
        <button type="button" className="btn primary" onClick={() => go("/metric/new")}>
          + Добавить показатель
        </button>
      </Empty>
    );
  }

  const lastOf = (id: number) => [...data.points].reverse().find((p) => p.metricId === id && p.day <= (day || data.today));

  const save = async () => {
    const parsed: Record<number, number> = {};
    for (const [id, raw] of Object.entries(values)) {
      if (!raw.trim()) continue;
      const v = parseValue(raw);
      if (v === null) return flash(`Не похоже на число: «${raw}»`);
      parsed[Number(id)] = v;
    }
    if (!Object.keys(parsed).length) return flash("Заполните хотя бы одно поле");
    setBusy(true);
    try {
      const res = await api.measure(day, parsed, props.occ);
      haptic();
      flash(`Сохранено значений: ${res.saved}`);
      // Открыли из напоминания в чате — возвращаемся в чат, там уже отмечено «Сделано»
      if (props.occ && tgApp?.close) setTimeout(() => tgApp.close(), 700);
      else go("/metrics");
    } catch (e) {
      flash((e as Error).message);
      setBusy(false);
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
      <h1>Замер</h1>
      <label>
        <span className="label">Дата</span>
        <input type="date" value={day} max={data.today} onChange={(e) => setDay(e.target.value)} />
      </label>
      <p className="hint">Заполните то, что посчитали сейчас, — пустые поля пропускаются. Повторный замер за тот же день заменит прежний.</p>
      {data.metrics.map((m) => {
        const last = lastOf(m.id);
        return (
          <label key={m.id}>
            <span className="label">
              <Dot color={m.color} /> <span className="m-field-name">{m.name}</span>
              {m.unit ? ` · ${m.unit}` : ""}
            </span>
            <input
              inputMode="decimal"
              value={values[m.id] ?? ""}
              placeholder={last ? `было ${fmtValue(last.value)}` : "значение"}
              onChange={(e) => setValues({ ...values, [m.id]: e.target.value })}
            />
            {m.howto && <small className="hint m-howto">{m.howto}</small>}
          </label>
        );
      })}
      <div className="form-actions">
        <button type="submit" className="btn primary wide" disabled={busy}>
          Сохранить замер
        </button>
      </div>
    </form>
  );
}

const BETTER_OPTIONS: { value: Metric["better"]; label: string }[] = [
  { value: "less", label: "Лучше меньше" },
  { value: "more", label: "Лучше больше" },
];

/** Создать или настроить показатель */
export function MetricForm(props: { id?: number }) {
  const { data, error } = useMetrics();
  const existing = props.id ? data?.metrics.find((m) => m.id === props.id) : undefined;
  const [form, setForm] = useState<{ name: string; unit: string; howto: string; color: string; goal: string; better: Metric["better"] } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (form || !data) return;
    if (existing) setForm({ ...existing, goal: existing.goal === null ? "" : String(existing.goal) });
    else if (!props.id) setForm({ name: "", unit: "", howto: "", color: COLORS[data.metrics.length % COLORS.length], goal: "", better: "less" });
  }, [data, existing, form, props.id]);

  if (error) return <Empty title="Не получилось загрузить">{error}</Empty>;
  if (!data) return <Loading />;
  if (props.id && !existing) return <Empty title="Показатель не найден" />;
  if (!form) return <Loading />;

  const set = (patch: Partial<typeof form>) => setForm({ ...form, ...patch });

  const save = async () => {
    const goal = form.goal.trim() ? parseValue(form.goal) : null;
    if (form.goal.trim() && goal === null) return flash("Цель должна быть числом");
    const input = { name: form.name, unit: form.unit, howto: form.howto, color: form.color, better: form.better, goal };
    setBusy(true);
    try {
      if (props.id) await api.updateMetric(props.id, input);
      else await api.createMetric(input);
      haptic();
      flash(props.id ? "Сохранено" : "Показатель добавлен. Раз в неделю я напомню сделать замер — расписание можно поменять в «Напоминаниях».");
      go("/metrics");
    } catch (e) {
      flash((e as Error).message);
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!(await confirmDialog(`Удалить «${form.name}»? Показатель и его история пропадут из графиков.`))) return;
    try {
      await api.deleteMetric(props.id!);
      go("/metrics");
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
      <h1>{props.id ? "Показатель" : "Новый показатель"}</h1>
      <label>
        <span className="label">Название</span>
        <input value={form.name} maxLength={60} placeholder="Например, письма в почте" autoFocus={!props.id} onChange={(e) => set({ name: e.target.value })} />
      </label>
      <label>
        <span className="label">Что считаем</span>
        <input value={form.unit} maxLength={30} placeholder="писем, фото, кг, страниц…" onChange={(e) => set({ unit: e.target.value })} />
      </label>
      <label>
        <span className="label">Где посмотреть это число</span>
        <textarea rows={2} value={form.howto} maxLength={300} placeholder="Подсказка себе: например, «Почта → Все письма → число справа вверху»" onChange={(e) => set({ howto: e.target.value })} />
      </label>
      <span className="label">Что хорошо</span>
      <Chips options={BETTER_OPTIONS} value={form.better} onChange={(better) => set({ better })} />
      <p className="hint">{form.better === "less" ? "Например, письма, фото, вкладки: рост покажем красным, снижение — зелёным." : "Например, шаги или прочитанные страницы: рост покажем зелёным."}</p>
      <label>
        <span className="label">Цель, {form.better === "less" ? "не больше" : "не меньше"} (необязательно)</span>
        <input inputMode="decimal" value={form.goal} placeholder="например, 1 000" onChange={(e) => set({ goal: e.target.value })} />
      </label>
      <span className="label">Цвет на графике</span>
      <div className="colors" role="radiogroup" aria-label="Цвет">
        {COLORS.map((c) => (
          <button
            key={c}
            type="button"
            role="radio"
            aria-checked={form.color === c}
            aria-label={c}
            className={form.color === c ? "swatch on" : "swatch"}
            style={{ background: c }}
            onClick={() => set({ color: c })}
          />
        ))}
      </div>
      <div className="form-actions">
        <button type="submit" className="btn primary wide" disabled={busy}>
          {props.id ? "Сохранить" : "Добавить"}
        </button>
        {props.id && (
          <button type="button" className="btn danger wide" onClick={remove}>
            Удалить показатель
          </button>
        )}
      </div>
    </form>
  );
}
