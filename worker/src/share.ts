/**
 * Видимость дела для команды: что увидят в ленте, надпись на кнопке «👥 Команде» и следующий вариант по кругу.
 * Общее для карточки дела и для пришедшего напоминания.
 */
import { colorEmoji } from "../../shared/colors";
import { esc } from "./telegram";

/** Своя настройка дела: share_hide — не показывать (NULL — тоже скрыто), share_cat / share_title — что показывать */
export interface ShareFields {
  share_cat: number | null;
  share_title: number | null;
  share_hide: number | null;
}

export interface Share {
  cat: boolean;
  title: boolean;
  hidden: boolean;
}

export function shareOf(shareCat: number | null, shareTitle: number | null, shareHide: number | null): Share {
  if (shareHide !== 0) return { cat: false, title: false, hidden: true };
  return { cat: !!shareCat, title: !!shareTitle, hidden: false };
}

export const shareOfRow = (r: ShareFields) => shareOf(r.share_cat, r.share_title, r.share_hide);

type Cat = { name: string; color: string | null } | null;

/** Что команда увидит в ленте: «✅ Подстричься сделано в категории 🟢 Уход за собой» (HTML) */
export function sharePhrase(title: string, cat: Cat, v: Share): string {
  const what = v.title ? esc(title) : "Дело";
  const where = v.cat && cat ? ` в категории ${colorEmoji(cat.color)} ${esc(cat.name)}` : "";
  return `✅ ${what} сделано${where}`;
}

/** Строка в сообщении. will — «увидит» (дело ещё не отмечено), иначе «видит» */
export function shareLine(title: string, cat: Cat, v: Share, will = true): string {
  if (v.hidden) return "👥 Не показывается в ленте команды";
  return `👥 Команда ${will ? "увидит" : "видит"}: «${sharePhrase(title, cat, v)}»`;
}

/** Надпись на кнопке — короче, чтобы Telegram для компьютера её не обрезал */
export function shareButton(title: string, cat: Cat, v: Share): string {
  if (v.hidden) return "👥 Команде: не показывать";
  const parts: string[] = [];
  if (v.title) parts.push(title);
  if (v.cat && cat) parts.push(cat.name);
  return `👥 Команде: ✅ ${parts.length ? parts.join(" · ") : "Дело сделано"}`;
}

/** Следующий вариант по кругу: не показывать → дело сделано → с категорией → с названием → не показывать */
export function nextShare(v: Share, hasCat: boolean): { hide: number; cat: number; title: number } {
  if (v.hidden) return { hide: 0, cat: 0, title: 0 };
  if (v.title) return { hide: 1, cat: 0, title: 0 };
  if (v.cat) return { hide: 0, cat: 1, title: 1 };
  // «Дело сделано»: дальше — категория, а если её нет — название
  return hasCat ? { hide: 0, cat: 1, title: 0 } : { hide: 0, cat: 0, title: 1 };
}

/** Текст подсказки после переключения (без HTML) */
export function shareToast(title: string, cat: Cat, v: Share): string {
  if (v.hidden) return "Команда не увидит это дело";
  const plain = sharePhrase(title, cat, v).replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  return `Команда увидит: «${plain}»`.slice(0, 190);
}

/** Сохранить следующий вариант видимости дела */
export const saveShare = (db: D1Database, reminderId: number, n: { hide: number; cat: number; title: number }) =>
  db.prepare(`UPDATE reminders SET share_hide = ?1, share_cat = ?2, share_title = ?3 WHERE id = ?4`).bind(n.hide, n.cat, n.title, reminderId).run();
