import { useEffect, useState } from "react";
import { fmtDateRu, fmtMinutes, localDay, localMinutes } from "../../shared/schedule";
import { api, confirmDialog, haptic, tgApp, type FeedItem, type Me, type ReactNotify, type Team } from "./api";
import { Chips, Dot, Empty, Loading, flash, go, useLoad } from "./ui";

const REACTIONS = ["👏", "❤️", "💪", "🔥"];

// ---------- Список команд ----------

export function Teams() {
  const { data, error, reload } = useLoad(() => api.teams(), []);
  const [name, setName] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const create = async () => {
    if (name === null) return;
    setBusy(true);
    try {
      const { id } = await api.createTeam(name);
      haptic();
      go(`/team/${id}/about`);
    } catch (e) {
      flash((e as Error).message);
      setBusy(false);
    }
  };

  if (error) return <p className="error">{error}</p>;
  if (!data) return <Loading />;

  return (
    <>
      <h1>Команды</h1>
      {data.teams.length === 0 && name === null && (
        <Empty title="Вы пока не в команде">
          Соберите команду из друзей или коллег: там видно выполненные дела друг друга, и можно поддержать реакцией. Пропуски не видны, рейтингов нет. Чтобы вступить в чужую команду, откройте ссылку-приглашение.
        </Empty>
      )}
      <ul className="list">
        {data.teams.map((t) => (
          <li key={t.id}>
            <div className="item" role="button" tabIndex={0} onClick={() => go(`/team/${t.id}`)} onKeyDown={(e) => e.key === "Enter" && go(`/team/${t.id}`)}>
              <span className="t-avatar" aria-hidden>
                👥
              </span>
              <span className="item-main">
                <span className="item-title">{t.name}</span>
                <span className="hint">
                  {plural(t.members, "участник", "участника", "участников")}
                  {t.isOwner ? " · вы создатель" : ""}
                </span>
              </span>
              <span className="hint" aria-hidden>
                ›
              </span>
            </div>
          </li>
        ))}
      </ul>

      {name === null ? (
        <div className="form-actions t-gap">
          <button type="button" className="btn primary wide" onClick={() => setName("")}>
            + Создать команду
          </button>
        </div>
      ) : (
        <form
          className="card"
          onSubmit={(e) => {
            e.preventDefault();
            create();
          }}
        >
          <label>
            <span className="label">Название команды</span>
            <input value={name} maxLength={40} autoFocus placeholder="Например, бег по утрам" onChange={(e) => setName(e.target.value)} />
          </label>
          <div className="row-inline t-gap">
            <button type="submit" className="btn primary" disabled={busy}>
              Создать
            </button>
            <button type="button" className="btn" onClick={() => setName(null)}>
              Отмена
            </button>
          </div>
        </form>
      )}

      <button type="button" className="link-btn" onClick={() => go("/teams/privacy")}>
        🔒 Что команды видят о моих делах
      </button>
    </>
  );
}

// ---------- Лента команды ----------

export function TeamFeed(props: { me: Me; id: number }) {
  const { data: team, error } = useLoad(() => api.team(props.id), [props.id]);
  const [author, setAuthor] = useState<number>(0);
  const [items, setItems] = useState<FeedItem[] | null>(null);
  const [more, setMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [feedError, setFeedError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setItems(null);
    setFeedError(null);
    api.feed(props.id, undefined, author || undefined).then(
      (r) => {
        if (!alive) return;
        setItems(r.items);
        setMore(r.more);
      },
      (e) => alive && setFeedError(e.message),
    );
    return () => {
      alive = false;
    };
  }, [props.id, author]);

  const loadMore = async () => {
    if (!items?.length) return;
    setLoadingMore(true);
    try {
      const r = await api.feed(props.id, items.at(-1)!.id, author || undefined);
      setItems([...items, ...r.items]);
      setMore(r.more);
    } catch (e) {
      flash((e as Error).message);
    } finally {
      setLoadingMore(false);
    }
  };

  const react = async (item: FeedItem, emoji: string) => {
    if (item.own) return;
    const had = item.reactions.find((r) => r.emoji === emoji)?.mine ?? false;
    const apply = (on: boolean) =>
      setItems((list) =>
        (list ?? []).map((i) => {
          if (i.id !== item.id) return i;
          const rest = i.reactions.filter((r) => r.emoji !== emoji);
          const cur = i.reactions.find((r) => r.emoji === emoji);
          const count = (cur?.count ?? 0) - (cur?.mine ? 1 : 0) + (on ? 1 : 0);
          const next = count > 0 ? [...rest, { emoji, count, mine: on }] : rest;
          return { ...i, reactions: next.sort((a, b) => REACTIONS.indexOf(a.emoji) - REACTIONS.indexOf(b.emoji)) };
        }),
      );
    apply(!had);
    haptic();
    try {
      const { on } = await api.react(item.id, emoji);
      if (on === had) apply(on);
    } catch (e) {
      apply(had);
      flash((e as Error).message);
    }
  };

  if (error) return <Empty title="Команда не найдена">{error}</Empty>;
  if (!team) return <Loading />;

  const authors = [{ value: 0, label: "Все" }, ...team.members.map((m) => ({ value: m.id, label: m.isMe ? "Я" : m.name }))];

  return (
    <>
      <div className="row">
        <h1>{team.name}</h1>
        <button type="button" className="btn small" onClick={() => go(`/team/${team.id}/about`)}>
          👥 {team.members.length}
        </button>
      </div>
      {team.members.length > 1 && <Chips options={authors} value={author} onChange={setAuthor} />}

      {team.members.length === 1 && (
        <div className="card">
          <p className="t-lead">Пока в команде только вы</p>
          <p className="hint">Позовите людей по ссылке-приглашению — она на экране команды.</p>
          <button type="button" className="btn primary wide" onClick={() => go(`/team/${team.id}/about`)}>
            Пригласить
          </button>
        </div>
      )}

      {feedError && <p className="error">{feedError}</p>}
      {!items && !feedError && <Loading />}
      {items && items.length === 0 && (
        <Empty title="Здесь пока пусто">Когда кто-то из команды нажмёт «Сделано», запись появится здесь. Пропуски сюда не попадают.</Empty>
      )}
      {items && items.length > 0 && (
        <>
          {items.some((i) => i.own) && <p className="hint">Ваши записи показаны так, как их видят другие.</p>}
          <ul className="list t-feed">
            {items.map((i) => (
              <li key={i.id} className="card t-item">
                <div className="row">
                  <span className="t-who">
                    <span className="t-initial" aria-hidden>
                      {i.author.name.slice(0, 1).toUpperCase()}
                    </span>
                    <b>{i.own ? "Вы" : i.author.name}</b>
                  </span>
                  <span className="hint">{when(i.at, props.me.tz)}</span>
                </div>
                <p className="t-what">
                  ✅ {i.title ? <>«{i.title}»</> : i.category ? "Дело из категории" : "Дело сделано"}
                  {i.category && (
                    <span className="pill t-cat">
                      <Dot color={i.category.color} size={8} /> {i.category.name}
                    </span>
                  )}
                </p>
                <div className="t-reacts" role="group" aria-label="Реакции">
                  {REACTIONS.map((e) => {
                    const r = i.reactions.find((x) => x.emoji === e);
                    if (i.own && !r) return null;
                    return (
                      <button
                        key={e}
                        type="button"
                        className={r?.mine ? "t-react on" : "t-react"}
                        aria-pressed={!!r?.mine}
                        disabled={i.own}
                        onClick={() => react(i, e)}
                      >
                        {e}
                        {r ? <span>{r.count}</span> : null}
                      </button>
                    );
                  })}
                  {i.own && i.reactions.length === 0 && <span className="hint">Реакций пока нет</span>}
                </div>
              </li>
            ))}
          </ul>
          {more && (
            <button type="button" className="btn wide" disabled={loadingMore} onClick={loadMore}>
              Показать ещё
            </button>
          )}
        </>
      )}
    </>
  );
}

function when(at: number, tz: string): string {
  const day = localDay(at, tz);
  const today = localDay(Date.now(), tz);
  const time = fmtMinutes(localMinutes(at, tz));
  if (day === today) return time;
  if (day === today - 1) return `вчера, ${time}`;
  return `${fmtDateRu(day)}, ${time}`;
}

function plural(n: number, one: string, few: string, many: string) {
  const m10 = n % 10;
  const m100 = n % 100;
  const w = m10 === 1 && m100 !== 11 ? one : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? few : many;
  return `${n} ${w}`;
}

// ---------- Экран команды: участники и приглашение ----------

export function TeamAbout(props: { id: number }) {
  const { data: team, error, reload } = useLoad(() => api.team(props.id), [props.id]);
  const [rename, setRename] = useState<string | null>(null);

  if (error) return <Empty title="Команда не найдена">{error}</Empty>;
  if (!team) return <Loading />;

  const share = () => {
    const text = `Присоединяйтесь к команде «${team.name}» в боте-напоминалке: будем видеть выполненные дела друг друга и поддерживать.`;
    const url = `https://t.me/share/url?url=${encodeURIComponent(team.link)}&text=${encodeURIComponent(text)}`;
    if (tgApp?.openTelegramLink) tgApp.openTelegramLink(url);
    else window.open(url, "_blank");
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(team.link);
      haptic();
      flash("Ссылка скопирована");
    } catch {
      flash("Не получилось скопировать — выделите ссылку вручную");
    }
  };
  const act = async (fn: () => Promise<unknown>, done?: string) => {
    try {
      await fn();
      haptic();
      if (done) flash(done);
      reload();
    } catch (e) {
      flash((e as Error).message);
    }
  };

  const me = team.members.find((m) => m.isMe)!;

  return (
    <>
      {rename === null ? (
        <div className="row">
          <h1>{team.name}</h1>
          {team.isOwner && (
            <button type="button" className="icon-btn" aria-label="Переименовать" onClick={() => setRename(team.name)}>
              ✏️
            </button>
          )}
        </div>
      ) : (
        <form
          className="card"
          onSubmit={(e) => {
            e.preventDefault();
            act(() => api.renameTeam(team.id, rename), "Сохранено").then(() => setRename(null));
          }}
        >
          <input value={rename} maxLength={40} autoFocus onChange={(e) => setRename(e.target.value)} />
          <div className="row-inline t-gap">
            <button type="submit" className="btn primary small">
              Сохранить
            </button>
            <button type="button" className="btn small" onClick={() => setRename(null)}>
              Отмена
            </button>
          </div>
        </form>
      )}

      <h2>Пригласить</h2>
      <p className="hint">Вступить можно только по этой ссылке. Человек увидит приглашение в боте и сам решит, вступать ли.</p>
      <p className="t-link" onClick={copy}>
        {team.link}
      </p>
      <div className="row-inline">
        <button type="button" className="btn primary" onClick={share}>
          Отправить в Telegram
        </button>
        <button type="button" className="btn" onClick={copy}>
          Скопировать
        </button>
      </div>
      {team.isOwner && (
        <button
          type="button"
          className="link-btn"
          onClick={async () => {
            if (await confirmDialog("Сделать новую ссылку? Старая перестанет работать, участники останутся в команде.")) act(() => api.newInvite(team.id), "Новая ссылка готова");
          }}
        >
          Сделать новую ссылку
        </button>
      )}

      <h2>
        Участники · {team.members.length} из {team.maxMembers}
      </h2>
      <ul className="list">
        {team.members.map((m) => (
          <li key={m.id} className="item">
            <span className="t-initial" aria-hidden>
              {m.name.slice(0, 1).toUpperCase()}
            </span>
            <span className="item-main">
              <span className="item-title">
                {m.name}
                {m.isMe ? " (вы)" : ""}
              </span>
              {m.isOwner && <span className="hint">создатель</span>}
            </span>
            {team.isOwner && !m.isMe && (
              <button
                type="button"
                className="btn small danger"
                onClick={async () => {
                  if (await confirmDialog(`Убрать ${m.name} из команды? Уведомления не будет.`)) act(() => api.removeMember(team.id, m.id));
                }}
              >
                Убрать
              </button>
            )}
          </li>
        ))}
      </ul>

      <div className="form-actions t-gap">
        <button type="button" className="btn wide" onClick={() => go("/teams/privacy")}>
          🔒 Что команды видят о моих делах
        </button>
        <button
          type="button"
          className="btn danger wide"
          onClick={async () => {
            const last = team.members.length === 1;
            const text = last
              ? "Вы последний участник — после выхода команда исчезнет. Выйти?"
              : me.isOwner
                ? "Выйти из команды? Создателем станет участник, который дольше всех в ней. Остальные уведомления не получат."
                : "Выйти из команды? Остальные уведомления не получат.";
            if (!(await confirmDialog(text))) return;
            try {
              await api.removeMember(team.id, me.id);
              go("/teams");
            } catch (e) {
              flash((e as Error).message);
            }
          }}
        >
          Выйти из команды
        </button>
      </div>
    </>
  );
}

// ---------- Приватность и уведомления ----------

const NOTIFY: { value: ReactNotify; label: string }[] = [
  { value: "daily", label: "Сводкой вечером" },
  { value: "now", label: "Сразу" },
  { value: "off", label: "Не присылать" },
];

export function Privacy(props: { me: Me; reload: () => void }) {
  const { me } = props;
  const [notify, setNotify] = useState<ReactNotify>(me.reactNotify);

  const save = async (fn: () => Promise<unknown>, rollback: () => void) => {
    try {
      await fn();
      haptic();
      props.reload();
    } catch (e) {
      rollback();
      flash((e as Error).message);
    }
  };

  return (
    <>
      <h1>Приватность</h1>
      <p className="hint">
        Команды видят только выполненные дела — пропуски и отложенное не видны никому. Новые дела скрыты от команды.
      </p>
      <p className="hint">
        Что команда увидит о деле, выбирается у каждого дела отдельно — кнопкой «👥 Команде» в его карточке в чате (нажмите номер дела в списке на сегодня или само дело в /list). Каждое нажатие — следующий вариант: не показывать → «✅ Дело сделано» → с категорией → с названием и категорией. Это действует во всех ваших командах; если скрыть дело, из лент пропадут и его прошлые записи.
      </p>

      <h2>Реакции на мои дела</h2>
      <Chips wrap
        options={NOTIFY}
        value={notify}
        onChange={(v) => {
          const prev = notify;
          setNotify(v);
          save(() => api.setReactNotify(v), () => setNotify(prev));
        }}
      />
      <p className="hint">
        {notify === "daily"
          ? "В 20:00 бот пришлёт одно сообщение: кто и как вас поддержал за день."
          : notify === "now"
            ? "Бот напишет сразу, как только кто-то поставит реакцию. В большой команде это может быть часто."
            : "Реакции будут видны только в ленте."}
      </p>
    </>
  );
}
