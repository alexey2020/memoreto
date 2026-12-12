import { pluralRu } from "../../shared/reading";
import { useState } from "react";
import { COLORS } from "../../shared/colors";
import { fmtMinutes, localMinutes } from "../../shared/schedule";
import { api, confirmDialog, haptic, type Category, type Me, type PraiseMode, type PraiseTone } from "./api";
import { Chips, Dot, flash } from "./ui";

const deviceTz = Intl.DateTimeFormat().resolvedOptions().timeZone;

function allZones(): string[] {
  try {
    return (Intl as any).supportedValuesOf("timeZone") as string[];
  } catch {
    return [deviceTz, "Europe/Moscow"];
  }
}

export function Settings(props: { me: Me; reload: () => void }) {
  const { me } = props;
  const [tz, setTz] = useState(me.tz);
  const zones = allZones();

  const saveTz = async (next: string) => {
    setTz(next);
    try {
      await api.setTz(next);
      haptic();
      flash("Часовой пояс сохранён");
      props.reload();
    } catch (e) {
      flash((e as Error).message);
    }
  };

  return (
    <>
      <h1>Настройки</h1>

      <h2>Часовой пояс</h2>
      <select className="wide" value={tz} onChange={(e) => saveTz(e.target.value)}>
        {!zones.includes(tz) && <option value={tz}>{tz}</option>}
        {zones.map((z) => (
          <option key={z} value={z}>
            {z.replace(/_/g, " ")}
          </option>
        ))}
      </select>
      <p className="hint">Сейчас там {fmtMinutes(localMinutes(Date.now(), tz))}.</p>
      {deviceTz && deviceTz !== tz && (
        <button type="button" className="link-btn" onClick={() => saveTz(deviceTz)}>
          Взять пояс телефона: {deviceTz.replace(/_/g, " ")}
        </button>
      )}

      <h2>Категории</h2>
      <Categories me={me} reload={props.reload} />

      <h2>ИИ</h2>
      <Ai me={me} reload={props.reload} />

      <h2>Похвала</h2>
      <Praise me={me} reload={props.reload} />

      <h2>Звук напоминаний</h2>
      <p className="hint">
        Поставьте чату с ботом свой звук уведомления: откройте профиль бота → «Уведомления» → «Звук». Тогда по звуку сразу будет понятно, что это напоминание. Если нужна тишина,
        там же можно временно выключить звук только у бота.
      </p>
    </>
  );
}

const MODE_OPTIONS: { value: PraiseMode; label: string }[] = [
  { value: "off", label: "Выключена" },
  { value: "sometimes", label: "Иногда" },
  { value: "always", label: "Всегда" },
];
const TONE_OPTIONS: { value: PraiseTone; label: string }[] = [
  { value: "warm", label: "Тёплый" },
  { value: "calm", label: "Сдержанный" },
  { value: "business", label: "Деловой" },
];
const TONE_EXAMPLES: Record<PraiseTone, string> = {
  warm: "Готово — и можно немного выдохнуть. Хорошая работа 🌿",
  calm: "Отчёт отправлен. Одним делом меньше.",
  business: "Задача закрыта. Следующая — по плану.",
};

const AI_OPTIONS = [
  { value: "on", label: "Включён" },
  { value: "off", label: "Выключен" },
];

function Ai(props: { me: Me; reload: () => void }) {
  const [on, setOn] = useState(props.me.ai);
  const save = async (next: boolean) => {
    setOn(next);
    try {
      await api.setAi(next);
      haptic();
      props.reload();
    } catch (e) {
      setOn(!next);
      flash((e as Error).message);
    }
  };
  return (
    <>
      <Chips options={AI_OPTIONS} value={on ? "on" : "off"} onChange={(v) => save(v === "on")} />
      <p className="hint">
        {on
          ? "Claude (Anthropic) разбирает фразы, которые вы пишете боту, подбирает похвалу и категории для бэклога. Вместе с фразой он получает список ваших дел и книг."
          : "Ваши тексты в Anthropic не уходят. Бот понимает фразы попроще: «завтра в 10 позвонить маме». Изменить дело словами нельзя, только кнопками."}
      </p>
    </>
  );
}

function Praise(props: { me: Me; reload: () => void }) {
  const [mode, setMode] = useState(props.me.praise.mode);
  const [tone, setTone] = useState(props.me.praise.tone);

  const save = async (m: PraiseMode, t: PraiseTone) => {
    const prev = { mode, tone };
    setMode(m);
    setTone(t);
    try {
      await api.setPraise(m, t);
      haptic();
      props.reload();
    } catch (e) {
      setMode(prev.mode);
      setTone(prev.tone);
      flash((e as Error).message);
    }
  };

  return (
    <>
      <p className="hint">Когда вы нажимаете «Сделано», бот может добавить пару добрых слов про это дело.</p>
      <Chips options={MODE_OPTIONS} value={mode} onChange={(m) => save(m, tone)} />
      {mode === "sometimes" && <p className="hint">Примерно за каждое третье дело — так похвала не приедается.</p>}
      {mode !== "off" && (
        <>
          <p className="field-label">Тон</p>
          <Chips options={TONE_OPTIONS} value={tone} onChange={(t) => save(mode, t)} />
          <p className="hint">Например: «{TONE_EXAMPLES[tone]}»</p>
          {!props.me.ai && <p className="hint">ИИ выключен, поэтому похвала — готовыми фразами.</p>}
        </>
      )}
    </>
  );
}

function Categories(props: { me: Me; reload: () => void }) {
  const [editing, setEditing] = useState<{ id: number | null; name: string; color: string } | null>(null);

  const startNew = () => setEditing({ id: null, name: "", color: COLORS[props.me.categories.length % COLORS.length] });
  const startEdit = (c: Category) => setEditing({ id: c.id, name: c.name, color: c.color });

  const save = async () => {
    if (!editing) return;
    try {
      if (editing.id === null) await api.createCategory(editing.name, editing.color);
      else await api.updateCategory(editing.id, editing.name, editing.color);
      haptic();
      setEditing(null);
      props.reload();
    } catch (e) {
      flash((e as Error).message);
    }
  };

  const remove = async (c: Category) => {
    const n = c.count ?? 0;
    const msg = n
      ? `В категории «${c.name}» ${n} ${pluralRu(n, ["напоминание", "напоминания", "напоминаний"])}. ${n === 1 ? "Оно останется" : "Они останутся"} без категории. Удалить категорию?`
      : `Удалить категорию «${c.name}»?`;
    if (!(await confirmDialog(msg))) return;
    try {
      await api.deleteCategory(c.id);
      setEditing(null);
      props.reload();
    } catch (e) {
      flash((e as Error).message);
    }
  };

  const editor = editing && (
    <div className="card cat-editor">
      <input value={editing.name} autoFocus maxLength={40} placeholder="Название" onChange={(e) => setEditing({ ...editing, name: e.target.value })} />
      <div className="colors" role="radiogroup" aria-label="Цвет">
        {COLORS.map((c) => (
          <button
            key={c}
            type="button"
            role="radio"
            aria-checked={editing.color === c}
            aria-label={c}
            className={editing.color === c ? "swatch on" : "swatch"}
            style={{ background: c }}
            onClick={() => setEditing({ ...editing, color: c })}
          />
        ))}
      </div>
      <div className="row">
        <button type="button" className="btn primary" onClick={save}>
          Сохранить
        </button>
        <button type="button" className="btn" onClick={() => setEditing(null)}>
          Отмена
        </button>
        {editing.id !== null && (
          <button type="button" className="btn danger" onClick={() => remove(props.me.categories.find((c) => c.id === editing.id)!)}>
            Удалить
          </button>
        )}
      </div>
    </div>
  );

  return (
    <>
      <ul className="list">
        {props.me.categories.map((c) =>
          editing?.id === c.id ? (
            <li key={c.id}>{editor}</li>
          ) : (
            <li key={c.id}>
              <div className="cat-row">
                <button type="button" className="item" onClick={() => startEdit(c)}>
                  <Dot color={c.color} size={12} />
                  <span className="item-title">{c.name}</span>
                  <span className="hint">{c.count ? `${c.count} · ` : ""}✎</span>
                </button>
                <button type="button" className="icon-btn" aria-label={`Удалить категорию «${c.name}»`} onClick={() => remove(c)}>
                  🗑
                </button>
              </div>
            </li>
          ),
        )}
      </ul>
      {editing?.id === null ? (
        editor
      ) : (
        <button type="button" className="btn" onClick={startNew}>
          + Новая категория
        </button>
      )}
    </>
  );
}
