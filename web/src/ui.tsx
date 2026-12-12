import { useEffect, useState, type ReactNode } from "react";
import { colorEmoji } from "../../shared/colors";
import type { Category } from "./api";

/** Telegram дописывает в hash свои данные (#tgWebAppData=…), поэтому путём считаем только то, что начинается с «/». */
function currentPath(): string {
  const h = location.hash.slice(1);
  return h.startsWith("/") ? h : "/";
}

export function useHash(): string {
  const [hash, setHash] = useState(currentPath);
  useEffect(() => {
    const onChange = () => setHash(currentPath());
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return hash;
}

export const go = (path: string) => {
  location.hash = path;
};

/** Короткая плашка внизу экрана — подтверждение действия */
let showToast: ((m: string | null) => void) | null = null;
let toastTimer: ReturnType<typeof setTimeout> | undefined;

export function flash(text: string) {
  showToast?.(text);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => showToast?.(null), 3000);
}

export function Toast() {
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    showToast = setMsg;
    return () => {
      showToast = null;
    };
  }, []);
  if (!msg) return null;
  return (
    <div className="toast" role="status">
      {msg}
    </div>
  );
}

/** Загрузка данных с состояниями «грузится / ошибка» и возможностью обновить */
export function useLoad<T>(load: () => Promise<T>, deps: unknown[]) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let alive = true;
    setError(null);
    load().then(
      (d) => alive && setData(d),
      (e) => alive && setError(e.message),
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);
  return { data, error, reload: () => setTick((n) => n + 1) };
}

export function Empty(props: { title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <p className="empty-title">{props.title}</p>
      {props.children && <div className="hint">{props.children}</div>}
    </div>
  );
}

export function Loading() {
  return <p className="hint loading">Загрузка…</p>;
}

/** Цветная точка категории */
export function Dot(props: { color?: string | null; size?: number }) {
  const size = props.size ?? 10;
  return <span className="dot" style={{ background: props.color ?? "var(--hint)", width: size, height: size }} aria-hidden />;
}

export function categoryLabel(cats: Category[], id: number | null): { name: string; color: string | null; emoji: string } {
  const c = cats.find((x) => x.id === id);
  return c ? { name: c.name, color: c.color, emoji: colorEmoji(c.color) } : { name: "Без категории", color: null, emoji: "⚪" };
}

export function Chips<T extends string | number>(props: { options: { value: T; label: string }[]; value: T; onChange: (v: T) => void; wrap?: boolean }) {
  return (
    <div className={props.wrap ? "chips wrap" : "chips"} role="radiogroup">
      {props.options.map((o) => (
        <button
          key={String(o.value)}
          type="button"
          role="radio"
          aria-checked={o.value === props.value}
          className={o.value === props.value ? "chip on" : "chip"}
          onClick={() => props.onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** Переключатель внутри вкладки «Прогресс»: чтение и замеры */
export function ProgressNav(props: { current: "reading" | "metrics" }) {
  return (
    <div className="seg" role="tablist">
      <a href="#/reading" role="tab" aria-selected={props.current === "reading"} className={props.current === "reading" ? "on" : ""}>
        📚 Чтение
      </a>
      <a href="#/metrics" role="tab" aria-selected={props.current === "metrics"} className={props.current === "metrics" ? "on" : ""}>
        📊 Замеры
      </a>
    </div>
  );
}

export function Switch(props: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={props.checked}
      aria-label={props.label}
      className={props.checked ? "switch on" : "switch"}
      onClick={(e) => {
        e.stopPropagation();
        props.onChange(!props.checked);
      }}
    />
  );
}
