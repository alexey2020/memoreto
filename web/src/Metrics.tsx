import { useEffect, useMemo, useRef, useState } from "react";
import { dayIndex, fmtPct, fmtSigned, fmtValue, goalProgress, pctChange, trend, type Trend } from "../../shared/metrics";
import { dayParts, fmtDateRu } from "../../shared/schedule";
import { api, confirmDialog, type Metric, type MetricPoint } from "./api";
import { Dot, Empty, Loading, ProgressNav, flash, go, useLoad } from "./ui";

type Data = Awaited<ReturnType<typeof api.metrics>>;

export const useMetrics = () => useLoad<Data>(() => api.metrics(), []);

const dayLabel = (day: string, withYear = false) => fmtDateRu(dayIndex(day), withYear);

const MONTHS_SHORT = ["янв", "фев", "мар", "апр", "мая", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"];
const shortDate = (n: number) => {
  const p = dayParts(n);
  return `${p.d} ${MONTHS_SHORT[p.m - 1]}`;
};

const daysWord = (n: number) => {
  const a = n % 10;
  const b = n % 100;
  return a === 1 && b !== 11 ? "день" : a >= 2 && a <= 4 && (b < 12 || b > 14) ? "дня" : "дней";
};

interface Series {
  m: Metric;
  points: MetricPoint[];
  t: Trend;
}

export function Metrics() {
  const { data, error, reload } = useMetrics();
  const [view, setView] = useState<"index" | number>("index");

  const series: Series[] = useMemo(
    () =>
      (data?.metrics ?? []).map((m) => {
        const points = data!.points.filter((p) => p.metricId === m.id);
        return { m, points, t: trend(points, m.better) };
      }),
    [data],
  );

  if (error) return <Empty title="Не получилось загрузить">{error}</Empty>;
  if (!data) return <Loading />;

  if (!data.metrics.length) {
    return (
      <>
        <ProgressNav current="metrics" />
        <h1>Замеры</h1>
        <Empty title="Отслеживайте любые числа">
          <p>Сколько писем в почте, фото на телефоне, вкладок в браузере — или вес, шаги, прочитанные страницы. Раз в неделю бот напомнит внести значения, а здесь будет видно, куда всё движется.</p>
          <button type="button" className="btn primary" onClick={() => go("/metric/new")}>
            + Добавить показатель
          </button>
        </Empty>
      </>
    );
  }

  const live = series.filter((s) => s.t.last);
  const good = live.filter((s) => s.t.good === true).length;
  const judged = live.filter((s) => s.t.good !== null).length;
  const lastDay = data.points.length ? data.points[data.points.length - 1].day : null;
  const ago = lastDay ? dayIndex(data.today) - dayIndex(lastDay) : null;
  const shown = view === "index" ? live : live.filter((s) => s.m.id === view);

  return (
    <>
      <ProgressNav current="metrics" />
      <div className="row">
        <h1>Замеры</h1>
        <button type="button" className="btn primary small" onClick={() => go("/measure")}>
          Внести замер
        </button>
      </div>

      <div className="m-summary">
        <div>
          <span className="m-lbl">В нужную сторону</span>
          <b className="m-big">{judged ? `${good} из ${judged}` : "—"}</b>
          <span className="hint">{judged ? "за последние 30 дней" : "нужно минимум два замера"}</span>
        </div>
        <div>
          <span className="m-lbl">Последний замер</span>
          <b className="m-big">{lastDay ? dayLabel(lastDay) : "—"}</b>
          <span className={ago !== null && ago >= 7 ? "hint m-warn" : "hint"}>
            {ago === null ? "ещё не было" : ago === 0 ? "сегодня" : ago >= 7 ? `${ago} ${daysWord(ago)} назад — пора замерить` : `${ago} ${daysWord(ago)} назад`}
          </span>
        </div>
      </div>

      {live.length > 0 && (
        <>
          <div className="chips m-views">
            <button type="button" className={view === "index" ? "chip on" : "chip"} onClick={() => setView("index")}>
              Все, % от старта
            </button>
            {live.map((s) => (
              <button key={s.m.id} type="button" className={view === s.m.id ? "chip on" : "chip"} onClick={() => setView(s.m.id)}>
                <Dot color={s.m.color} /> {s.m.name}
              </button>
            ))}
          </div>
          <Chart series={shown} index={view === "index"} />
        </>
      )}

      <div className="m-cards">
        {series.map((s) => (
          <MetricCard key={s.m.id} s={s} reload={reload} />
        ))}
      </div>
      <button type="button" className="btn wide" onClick={() => go("/metric/new")}>
        + Добавить показатель
      </button>
    </>
  );
}

function MetricCard(props: { s: Series; reload: () => void }) {
  const { m, t, points } = props.s;
  const [open, setOpen] = useState(false);
  const unit = m.unit || "";
  const pill =
    t.dir === "none" ? (
      <span className="pill">мало данных</span>
    ) : t.dir === "flat" ? (
      <span className="pill">без изменений</span>
    ) : (
      <span className={t.good ? "pill good" : "pill bad"}>{t.dir === "down" ? "↓ уменьшается" : "↑ растёт"}</span>
    );
  const goal = goalProgress(t, m.goal, m.better);
  const pct = t.ref && t.last ? pctChange(t.ref.value, t.last.value) : null;
  const tone = (d: number) => (d === 0 ? "" : (d < 0) === (m.better === "less") ? "good" : "bad");

  const removePoint = async (p: MetricPoint) => {
    if (!(await confirmDialog(`Удалить замер за ${dayLabel(p.day, true)}?`))) return;
    try {
      await api.deleteMeasurement(p.id);
      props.reload();
    } catch (e) {
      flash((e as Error).message);
    }
  };

  return (
    <article className="card m-card">
      <div className="row">
        <span className="m-name">
          <Dot color={m.color} size={12} /> {m.name}
        </span>
        {pill}
      </div>
      <div className="row m-value-row">
        <div>
          <div className="m-value">{t.last ? fmtValue(t.last.value) : "—"}</div>
          <div className="hint">{t.last ? `${unit ? unit + " · " : ""}${dayLabel(t.last.day)}` : "ещё не замерялось"}</div>
        </div>
        <Spark points={points} color={m.color} />
      </div>
      <div className="m-meta">
        <span>
          С прошлого раза
          <br />
          <b className={t.prev && t.last ? tone(t.last.value - t.prev.value) : ""}>{t.prev && t.last ? fmtSigned(t.last.value - t.prev.value) : "—"}</b>
        </span>
        <span>
          За {t.days ? `${t.days} ${daysWord(t.days)}` : "30 дней"}
          <br />
          <b className={t.delta !== null ? tone(t.delta) : ""}>{t.delta !== null ? `${fmtSigned(t.delta)}${pct !== null ? ` · ${fmtPct(pct)}` : ""}` : "—"}</b>
        </span>
      </div>
      {goal && (
        <div className="m-goal">
          {goal.reached ? (
            <span className="good">✓ Цель достигнута: {m.better === "less" ? "не больше" : "не меньше"} {fmtValue(m.goal!)}</span>
          ) : (
            <>
              <div className="row hint">
                <span>
                  Цель: {m.better === "less" ? "≤" : "≥"} {fmtValue(m.goal!)}
                </span>
                <span>осталось {fmtValue(goal.left)}</span>
              </div>
              <div className="m-bar">
                <i style={{ width: `${(goal.progress * 100).toFixed(1)}%`, background: m.color }} />
              </div>
            </>
          )}
        </div>
      )}
      {m.howto && <p className="hint m-howto">{m.auto ? m.howto : `Где посмотреть: ${m.howto}`}</p>}
      {open && (
        <table className="m-table">
          <tbody>
            {[...points].reverse().map((p, i, a) => {
              const prev = a[i + 1];
              const d = prev ? p.value - prev.value : null;
              return (
                <tr key={p.id}>
                  <td>{dayLabel(p.day, true)}</td>
                  <td className="r">{fmtValue(p.value)}</td>
                  <td className={`r ${d !== null ? tone(d) : ""}`}>{d !== null ? fmtSigned(d) : ""}</td>
                  <td className="r">
                    {!m.auto && (
                      <button type="button" className="icon-btn" aria-label={`Удалить замер за ${p.day}`} onClick={() => removePoint(p)}>
                        ×
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
            {!points.length && (
              <tr>
                <td className="hint">Замеров пока нет</td>
              </tr>
            )}
          </tbody>
        </table>
      )}
      <div className="row-inline m-actions">
        <button type="button" className="link-btn" onClick={() => setOpen(!open)}>
          {open ? "Скрыть историю" : "История"}
        </button>
        {m.auto ? (
          <button type="button" className="link-btn" onClick={() => go("/reading")}>
            Открыть чтение
          </button>
        ) : (
          <button type="button" className="link-btn" onClick={() => go(`/metric/${m.id}`)}>
            Настроить
          </button>
        )}
      </div>
    </article>
  );
}

function Spark(props: { points: MetricPoint[]; color: string }) {
  const p = props.points;
  const w = 110;
  const h = 40;
  if (p.length < 2) return <svg width={w} height={h} aria-hidden />;
  const xs = p.map((q) => dayIndex(q.day));
  const t0 = xs[0];
  const t1 = xs[xs.length - 1];
  const lo = Math.min(...p.map((q) => q.value));
  const hi = Math.max(...p.map((q) => q.value));
  const X = (t: number) => 2 + ((t - t0) / (t1 - t0 || 1)) * (w - 8);
  const Y = (v: number) => 4 + (1 - (v - lo) / (hi - lo || 1)) * (h - 10);
  const d = p.map((q, i) => `${i ? "L" : "M"}${X(xs[i]).toFixed(1)},${Y(q.value).toFixed(1)}`).join(" ");
  const e = p[p.length - 1];
  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden>
      <path d={`${d} L${X(t1)},${h} L${X(t0)},${h}Z`} fill={props.color} fillOpacity={0.12} />
      <path d={d} fill="none" stroke={props.color} strokeWidth={2} strokeLinejoin="round" />
      <circle cx={X(t1)} cy={Y(e.value)} r={3.5} fill={props.color} />
    </svg>
  );
}

function niceTicks(lo: number, hi: number, n: number): number[] {
  const span = hi - lo || Math.abs(hi) || 1;
  const step0 = span / n;
  const mag = Math.pow(10, Math.floor(Math.log10(step0)));
  const step = [1, 2, 2.5, 5, 10].map((k) => k * mag).find((s) => s >= step0)!;
  const out: number[] = [];
  for (let v = Math.floor(lo / step) * step; v <= Math.ceil(hi / step) * step + step / 2; v += step) out.push(+v.toFixed(10));
  return out;
}

/** Линейный график: все показатели в % от первого замера или один показатель в абсолютных числах */
function Chart(props: { series: Series[]; index: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(340);
  const [hover, setHover] = useState<number | null>(null);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(Math.max(260, el.clientWidth)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const lines = props.series
    .filter((s) => s.points.length)
    .map((s) => {
      const base = s.points[0].value;
      return { s, pts: s.points.map((p) => ({ t: dayIndex(p.day), v: p.value, y: props.index ? (base ? (p.value / base) * 100 : 100) : p.value })) };
    });
  if (!lines.length) return null;

  const W = width;
  const H = 210;
  const m = { l: props.index ? 42 : 56, r: 10, t: 10, b: 24 };
  const allT = lines.flatMap((l) => l.pts.map((p) => p.t));
  const allY = lines.flatMap((l) => l.pts.map((p) => p.y));
  let t0 = Math.min(...allT);
  let t1 = Math.max(...allT);
  if (t0 === t1) {
    t0 -= 3;
    t1 += 3;
  }
  let y0 = Math.min(...allY);
  let y1 = Math.max(...allY);
  if (props.index) {
    y0 = Math.min(y0, 100);
    y1 = Math.max(y1, 100);
  }
  const pad = (y1 - y0) * 0.12 || Math.max(1, Math.abs(y1) * 0.05);
  y0 -= pad;
  y1 += pad;
  const ticks = niceTicks(y0, y1, 4);
  y0 = ticks[0];
  y1 = ticks[ticks.length - 1];
  const X = (t: number) => m.l + ((t - t0) / (t1 - t0)) * (W - m.l - m.r);
  const Y = (v: number) => m.t + (1 - (v - y0) / (y1 - y0)) * (H - m.t - m.b);
  const days = [...new Set(allT)].sort((a, b) => a - b);
  const nx = Math.max(2, Math.min(5, Math.floor((W - m.l - m.r) / 80)));
  const xt = Array.from({ length: nx }, (_, i) => Math.round(t0 + ((t1 - t0) * i) / (nx - 1)));

  const onMove = (e: React.PointerEvent<SVGRectElement>) => {
    const r = (e.currentTarget.ownerSVGElement as SVGSVGElement).getBoundingClientRect();
    const x = ((e.clientX - r.left) * W) / r.width;
    let best = days[0];
    for (const d of days) if (Math.abs(X(d) - x) < Math.abs(X(best) - x)) best = d;
    setHover(best);
  };
  const rows = hover === null ? [] : lines.map((l) => ({ l, p: l.pts.find((p) => p.t === hover) })).filter((o) => o.p);

  return (
    <div className="m-chart" ref={box}>
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} role="img" aria-label="График замеров">
        {ticks.map((v) => (
          <g key={v}>
            <line x1={m.l} x2={W - m.r} y1={Y(v)} y2={Y(v)} stroke="var(--line)" />
            <text x={m.l - 6} y={Y(v) + 4} textAnchor="end">
              {props.index ? `${v.toLocaleString("ru-RU")}%` : fmtValue(v)}
            </text>
          </g>
        ))}
        {props.index && <line x1={m.l} x2={W - m.r} y1={Y(100)} y2={Y(100)} stroke="var(--hint)" strokeDasharray="3 3" />}
        {xt.map((t, i) => (
          <text key={i} x={X(t)} y={H - 6} textAnchor={i === 0 ? "start" : i === nx - 1 ? "end" : "middle"}>
            {shortDate(t)}
          </text>
        ))}
        {lines.map((l) => (
          <g key={l.s.m.id}>
            {l.pts.length > 1 && (
              <path d={l.pts.map((p, i) => `${i ? "L" : "M"}${X(p.t)},${Y(p.y)}`).join(" ")} fill="none" stroke={l.s.m.color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
            )}
            <circle cx={X(l.pts[l.pts.length - 1].t)} cy={Y(l.pts[l.pts.length - 1].y)} r={3.5} fill={l.s.m.color} />
          </g>
        ))}
        {hover !== null && (
          <g>
            <line x1={X(hover)} x2={X(hover)} y1={m.t} y2={H - m.b} stroke="var(--hint)" />
            {rows.map((o) => (
              <circle key={o.l.s.m.id} cx={X(hover)} cy={Y(o.p!.y)} r={4.5} fill={o.l.s.m.color} stroke="var(--bg)" strokeWidth={2} />
            ))}
          </g>
        )}
        <rect x={m.l} y={m.t} width={W - m.l - m.r} height={H - m.t - m.b} fill="transparent" onPointerMove={onMove} onPointerDown={onMove} onPointerLeave={() => setHover(null)} />
      </svg>
      {hover !== null && rows.length > 0 && (
        <div className="m-tip">
          <div className="hint">{fmtDateRu(hover, true)}</div>
          {rows.map((o) => (
            <div key={o.l.s.m.id} className="row">
              <span>
                <Dot color={o.l.s.m.color} /> {o.l.s.m.name}
              </span>
              <b>
                {fmtValue(o.p!.v)}
                {props.index && <span className="hint"> {Math.round(o.p!.y)}%</span>}
              </b>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
