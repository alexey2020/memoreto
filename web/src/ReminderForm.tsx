import { useEffect, useMemo, useState } from "react";
import { COLORS } from "../../shared/colors";
import { ALL_DAY_TIME, allDayLate, describeRule, expand, fmtDay, fmtMinutes, fmtNext, fmtWhen, localDay, localMinutes, normalizeRule, RuleError, type Rule, type RuleType } from "../../shared/schedule";
import { api, confirmDialog, haptic, type Me, type Reminder, type ReminderInput } from "./api";
import { Chips, Dot, Loading, Switch, flash, go } from "./ui";

interface Form {
  title: string;
  note: string;
  showNote: boolean;
  categoryId: number | null;
  /** week — дело на неделю: date — любой день этой недели */
  type: RuleType | "week" | "backlog";
  date: string;
  every: number;
  start: string;
  weekDays: number[];
  monthDays: number[];
  /** allDay — дело на весь день, без времени */
  timeMode: "times" | "interval" | "allDay";
  /** «До отметки»: неотмеченное дело не сгорает и напоминает каждое утро */
  carry: boolean;
  times: string[];
  from: string;
  to: string;
  step: number;
  hasEnd: boolean;
  end: string;
  nag: boolean;
  nagEvery: number;
  nagMax: number;
  enabled: boolean;
}

const TYPES: { value: Form["type"]; label: string }[] = [
  { value: "once", label: "Один раз" },
  { value: "week", label: "На неделе" },
  { value: "backlog", label: "Когда-нибудь" },
  { value: "daily", label: "Каждый день" },
  { value: "weekly", label: "По дням недели" },
  { value: "monthly", label: "По числам" },
];
const WD = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];
const STEPS = [5, 10, 15, 20, 30, 45, 60, 90, 120, 180, 240];
const NAG_EVERY = [1, 2, 3, 5, 10, 15, 20, 30, 60];
const NAG_MAX = [1, 2, 3, 4, 5, 6, 8, 10, 15, 20, 30];

const stepLabel = (m: number) => (m % 60 === 0 ? `${m / 60} ч` : m > 60 ? `${Math.floor(m / 60)} ч ${m % 60} мин` : `${m} мин`);

function defaults(me: Me): Form {
  const now = Date.now();
  const today = localDay(now, me.tz);
  // Ближайший целый час: удобная отправная точка для разового напоминания
  const nextHour = Math.min(23, Math.floor(localMinutes(now, me.tz) / 60) + 1);
  const wd = ((new Date(today * 86_400_000).getUTCDay() + 6) % 7) + 1;
  return {
    title: "",
    note: "",
    showNote: false,
    categoryId: null,
    type: "once",
    date: fmtDay(localMinutes(now, me.tz) >= 23 * 60 ? today + 1 : today),
    every: 1,
    start: fmtDay(today),
    weekDays: [wd],
    monthDays: [Number(fmtDay(today).slice(8))],
    timeMode: "times",
    times: [fmtMinutes(nextHour * 60)],
    from: "10:00",
    to: "18:00",
    step: 120,
    hasEnd: false,
    end: fmtDay(today + 30),
    carry: false,
    nag: false,
    nagEvery: me.nagDefault.every,
    nagMax: me.nagDefault.max,
    enabled: true,
  };
}

function fromRule(base: Form, rule: Rule): Form {
  const f: Form = { ...base, type: rule.backlog ? "backlog" : rule.week ? "week" : rule.type };
  if (rule.date) f.date = rule.date;
  if (rule.every) f.every = rule.every;
  if (rule.start) f.start = rule.start;
  if (rule.type === "weekly" && rule.days) f.weekDays = rule.days;
  if (rule.type === "monthly" && rule.days) f.monthDays = rule.days;
  f.carry = !!rule.carry;
  if (rule.allDay) {
    f.timeMode = "allDay";
  } else if (rule.interval) {
    f.timeMode = "interval";
    f.from = rule.interval.from;
    f.to = rule.interval.to;
    f.step = rule.interval.every;
  } else if (rule.times?.length) {
    f.timeMode = "times";
    f.times = rule.times;
  }
  if (rule.end) {
    f.hasEnd = true;
    f.end = rule.end;
  }
  return f;
}

function toRule(f: Form): Rule {
  if (f.type === "backlog") return normalizeRule({ type: "once", backlog: true });
  if (f.type === "week") return normalizeRule({ type: "once", date: f.date, week: true });
  const raw: Rule = { type: f.type };
  if (f.carry) raw.carry = true;
  if (f.timeMode === "allDay") raw.allDay = true;
  else if (f.timeMode === "interval") raw.interval = { from: f.from, to: f.to, every: f.step };
  else raw.times = f.times;
  if (f.type === "once") raw.date = f.date;
  if (f.type === "daily") {
    raw.every = f.every;
    if (f.every > 1) raw.start = f.start;
  }
  if (f.type === "weekly") raw.days = f.weekDays;
  if (f.type === "monthly") raw.days = f.monthDays;
  if (f.type !== "once" && f.hasEnd) raw.end = f.end;
  return normalizeRule(raw);
}

function toggleIn(list: number[], v: number): number[] {
  return list.includes(v) ? list.filter((x) => x !== v) : [...list, v];
}

export function ReminderForm(props: { me: Me; id?: number; draftId?: number; onCategoriesChanged: () => void }) {
  const { me } = props;
  const [form, setForm] = useState<Form | null>(props.id || props.draftId ? null : defaults(me));
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [newCat, setNewCat] = useState<string | null>(null);

  useEffect(() => {
    if (props.id) {
      api.reminder(props.id).then(
        (r: Reminder) =>
          setForm({
            ...fromRule(defaults(me), r.rule),
            title: r.title,
            note: r.note,
            showNote: !!r.note,
            categoryId: r.categoryId,
            nag: r.nagEvery != null,
            nagEvery: r.nagEvery ?? me.nagDefault.every,
            nagMax: r.nagMax ?? me.nagDefault.max,
            enabled: r.enabled,
          }),
        (e) => setLoadError(e.message),
      );
    } else if (props.draftId) {
      api.draft(props.draftId).then(
        (d) => setForm({ ...fromRule(defaults(me), d.rule), title: d.title, nag: d.persistent }),
        (e) => setLoadError(e.message),
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.id, props.draftId]);

  // Предпросмотр: описание и ближайшие срабатывания — тем же кодом, что и на сервере
  const preview = useMemo(() => {
    if (!form) return null;
    try {
      const rule = toRule(form);
      const now = Date.now();
      return { rule, text: describeRule(rule), next: expand(rule, me.tz, now, now + 400 * 86_400_000, 5), error: null };
    } catch (e) {
      return { rule: null, text: "", next: [], error: e instanceof RuleError ? e.message : String(e) };
    }
  }, [form, me.tz]);

  if (loadError) return <p className="error">{loadError}</p>;
  if (!form || !preview) return <Loading />;

  const set = (patch: Partial<Form>) => setForm({ ...form, ...patch });

  const addCategory = async () => {
    const name = (newCat ?? "").trim();
    if (!name) return setNewCat(null);
    try {
      const color = COLORS[me.categories.length % COLORS.length];
      const { id } = await api.createCategory(name, color);
      setNewCat(null);
      set({ categoryId: id });
      props.onCategoriesChanged();
    } catch (e) {
      flash((e as Error).message);
    }
  };

  const save = async () => {
    if (!form.title.trim()) return flash("Напишите, о чём напомнить");
    if (!preview.rule) return flash(preview.error ?? "Проверьте расписание");
    const input: ReminderInput = {
      title: form.title,
      note: form.showNote ? form.note : "",
      categoryId: form.categoryId,
      rule: preview.rule,
      nagEvery: form.nag ? form.nagEvery : null,
      nagMax: form.nag ? form.nagMax : null,
      enabled: form.enabled,
      ...(props.draftId ? { draftId: props.draftId } : {}),
    };
    setSaving(true);
    try {
      if (props.id) await api.update(props.id, input);
      else await api.create(input);
      haptic();
      flash("Сохранено");
      history.length > 1 ? history.back() : go("/list");
    } catch (e) {
      haptic("error");
      flash((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!props.id || !(await confirmDialog(`Удалить «${form.title}»?`))) return;
    try {
      await api.remove(props.id);
      flash("Удалено");
      go("/list");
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
      <h1>{props.id ? "Напоминание" : "Новое напоминание"}</h1>

      <label>
        <span className="label">О чём напомнить</span>
        <input value={form.title} maxLength={me.limits.title} placeholder="Например, выпить таблетки" onChange={(e) => set({ title: e.target.value })} autoFocus={!props.id && !props.draftId} />
      </label>
      {form.showNote ? (
        <label>
          <span className="label">Заметка</span>
          <textarea rows={2} value={form.note} maxLength={me.limits.note} onChange={(e) => set({ note: e.target.value })} />
        </label>
      ) : (
        <button type="button" className="link-btn" onClick={() => set({ showNote: true })}>
          + Заметка
        </button>
      )}

      <span className="label">Категория</span>
      <div className="chips wrap">
        <button type="button" className={form.categoryId === null ? "chip on" : "chip"} onClick={() => set({ categoryId: null })}>
          Без категории
        </button>
        {me.categories.map((c) => (
          <button key={c.id} type="button" className={form.categoryId === c.id ? "chip on" : "chip"} onClick={() => set({ categoryId: c.id })}>
            <Dot color={c.color} /> {c.name}
          </button>
        ))}
        {newCat === null ? (
          <button type="button" className="chip ghost" onClick={() => setNewCat("")}>
            + Новая
          </button>
        ) : (
          <span className="new-cat">
            <input
              value={newCat}
              autoFocus
              placeholder="Название"
              maxLength={40}
              onChange={(e) => setNewCat(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  addCategory();
                }
              }}
            />
            <button type="button" className="btn small" onClick={addCategory}>
              OK
            </button>
          </span>
        )}
      </div>

      <span className="label">Повторять</span>
      <Chips wrap options={TYPES} value={form.type} onChange={(type) => set({ type })} />

      {form.type === "once" && (
        <label>
          <span className="label">Дата</span>
          <input type="date" value={form.date} onChange={(e) => set({ date: e.target.value })} />
        </label>
      )}

      {form.type === "week" && (
        <>
          <label>
            <span className="label">Неделя — любой её день</span>
            <input type="date" value={form.date} onChange={(e) => set({ date: e.target.value })} />
          </label>
          <p className="hint">Без напоминаний: всю неделю дело видно в списке дня, в разделе «На неделе». Возьмите его на день, когда будете делать. Неотмеченное к воскресенью переедет на следующую неделю.</p>
        </>
      )}

      {form.type === "daily" &&
        (form.every === 1 ? (
          <button type="button" className="link-btn" onClick={() => set({ every: 2 })}>
            Не каждый день, а раз в несколько дней
          </button>
        ) : (
          <div className="row-inline">
            <span>Раз в</span>
            <input className="num" type="number" min={1} max={365} value={form.every} onChange={(e) => set({ every: Math.max(1, Number(e.target.value) || 1) })} />
            <span>дн., начиная с</span>
            <input type="date" value={form.start} onChange={(e) => set({ start: e.target.value })} />
          </div>
        ))}

      {form.type === "weekly" && (
        <>
          <div className="day-picker">
            {WD.map((w, i) => (
              <button key={w} type="button" aria-pressed={form.weekDays.includes(i + 1)} className={form.weekDays.includes(i + 1) ? "on" : ""} onClick={() => set({ weekDays: toggleIn(form.weekDays, i + 1) })}>
                {w}
              </button>
            ))}
          </div>
          <div className="quick">
            <button type="button" className="link-btn" onClick={() => set({ weekDays: [1, 2, 3, 4, 5] })}>
              Будни
            </button>
            <button type="button" className="link-btn" onClick={() => set({ weekDays: [6, 7] })}>
              Выходные
            </button>
            <button type="button" className="link-btn" onClick={() => set({ weekDays: [1, 2, 3, 4, 5, 6, 7] })}>
              Все
            </button>
          </div>
        </>
      )}

      {form.type === "monthly" && (
        <div className="month-picker">
          {Array.from({ length: 31 }, (_, i) => i + 1).map((d) => (
            <button key={d} type="button" aria-pressed={form.monthDays.includes(d)} className={form.monthDays.includes(d) ? "on" : ""} onClick={() => set({ monthDays: toggleIn(form.monthDays, d) })}>
              {d}
            </button>
          ))}
          <button type="button" aria-pressed={form.monthDays.includes(-1)} className={form.monthDays.includes(-1) ? "on last" : "last"} onClick={() => set({ monthDays: toggleIn(form.monthDays, -1) })}>
            Последний день
          </button>
        </div>
      )}

      {form.type === "backlog" && <p className="hint">В бэклоге, без даты и напоминаний. Дела бэклога — в чате, вкладка «🗂 Бэклог»: оттуда их берут на неделю или на сегодня.</p>}

      {form.type !== "week" && form.type !== "backlog" && (
        <>
      <span className="label">Время</span>
      <Chips
        wrap
        options={[
          { value: "times" as const, label: "В определённое время" },
          { value: "interval" as const, label: "С интервалом" },
          { value: "allDay" as const, label: "В течение дня" },
        ]}
        value={form.timeMode}
        onChange={(timeMode) => set({ timeMode })}
      />
      {form.timeMode === "allDay" ? (
        <p className="hint">
          Без конкретного времени. В {ALL_DAY_TIME} придёт одно сообщение с кнопкой «Сделано»{form.type === "once" && !form.carry ? " и «На завтра»" : ""}, а в списке дня дело будет в блоке «В течение дня».
        </p>
      ) : form.timeMode !== "interval" ? (
        <div className="times">
          {form.times.map((t, i) => (
            <span key={i} className="time-field">
              <input type="time" value={t} onChange={(e) => set({ times: form.times.map((x, j) => (j === i ? e.target.value : x)) })} />
              {form.times.length > 1 && (
                <button type="button" className="icon-btn" aria-label="Убрать время" onClick={() => set({ times: form.times.filter((_, j) => j !== i) })}>
                  ×
                </button>
              )}
            </span>
          ))}
          {form.times.length < 24 && (
            <button type="button" className="chip ghost" onClick={() => set({ times: [...form.times, form.times.at(-1) ?? "09:00"] })}>
              + Ещё время
            </button>
          )}
        </div>
      ) : (
        <div className="row-inline">
          <span>Каждые</span>
          <select value={form.step} onChange={(e) => set({ step: Number(e.target.value) })}>
            {STEPS.map((s) => (
              <option key={s} value={s}>
                {stepLabel(s)}
              </option>
            ))}
          </select>
          <span>с</span>
          <input type="time" value={form.from} onChange={(e) => set({ from: e.target.value })} />
          <span>до</span>
          <input type="time" value={form.to} onChange={(e) => set({ to: e.target.value })} />
        </div>
      )}

      {form.type !== "once" && (
        <div className="row-inline">
          <label className="check">
            <input type="checkbox" checked={form.hasEnd} onChange={(e) => set({ hasEnd: e.target.checked })} />
            До даты
          </label>
          {form.hasEnd && <input type="date" value={form.end} onChange={(e) => set({ end: e.target.value })} />}
        </div>
      )}

      <div className="card nag">
        <div className="row">
          <span>
            <b>📌 До отметки</b>
            <br />
            <span className="hint">Не сгорает в полночь: ждёт в списке дня и напоминает каждое утро, пока не нажму «Сделано»</span>
          </span>
          <Switch checked={form.carry} label="До отметки" onChange={(carry) => set({ carry })} />
        </div>
      </div>
      <div className="card nag">
        <div className="row">
          <span>
            <b>🔁 Настойчиво</b>
            <br />
            <span className="hint">Повторять, пока не нажму «Сделано»</span>
          </span>
          <Switch checked={form.nag} label="Настойчивый режим" onChange={(nag) => set({ nag })} />
        </div>
        {form.nag && (
          <div className="row-inline">
            <span>Каждые</span>
            <select value={form.nagEvery} onChange={(e) => set({ nagEvery: Number(e.target.value) })}>
              {NAG_EVERY.map((m) => (
                <option key={m} value={m}>
                  {stepLabel(m)}
                </option>
              ))}
            </select>
            <span>до</span>
            <select value={form.nagMax} onChange={(e) => set({ nagMax: Number(e.target.value) })}>
              {NAG_MAX.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
            <span>раз</span>
          </div>
        )}
      </div>

        </>
      )}

      {props.id && (
        <div className="card row">
          <span>Включено</span>
          <Switch checked={form.enabled} label="Включено" onChange={(enabled) => set({ enabled })} />
        </div>
      )}

      <div className="preview" aria-live="polite">
        {preview.error ? (
          <p className="error">{preview.error}</p>
        ) : (
          <>
            <p>
              <b>{preview.text}</b>
            </p>
            {preview.rule?.backlog ? (
              <p className="hint">Дело будет в бэклоге.</p>
            ) : preview.rule?.week ? (
              <p className="hint">Дело будет в разделе «На неделе» списка дня.</p>
            ) : preview.rule?.allDay ? (
              allDayLate(preview.rule, me.tz, Date.now()) !== null ? (
                <p className="hint">Утреннее сообщение уже не придёт — дело сразу появится в списке на сегодня.</p>
              ) : preview.next.length > 0 ? (
                <p className="hint">Сообщение придёт {fmtNext(preview.rule, preview.next[0], me.tz)} — в {ALL_DAY_TIME}.</p>
              ) : (
                <p className="error">Этот день уже прошёл</p>
              )
            ) : preview.next.length > 0 ? (
              <ul className="hint">
                {preview.next.map((t) => (
                  <li key={t}>{fmtWhen(t, me.tz)}</li>
                ))}
              </ul>
            ) : (
              <p className="error">Это время уже прошло</p>
            )}
          </>
        )}
      </div>

      <div className="form-actions">
        <button type="submit" className="btn primary wide" disabled={saving}>
          {saving ? "Сохраняю…" : "Сохранить"}
        </button>
        {props.id && (
          <button type="button" className="btn danger wide" onClick={remove}>
            Удалить
          </button>
        )}
      </div>
    </form>
  );
}
