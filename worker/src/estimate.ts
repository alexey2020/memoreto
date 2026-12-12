/**
 * Оценка времени на дело: несколько готовых значений, каждое вдвое больше предыдущего.
 * 0 — дело на контроле, времени не займёт («получить возврат долга»); null — ещё не оценили.
 */
export const ESTIMATES = [15, 30, 60, 120, 240, 0];

/** Коротко, рядом с делом и на кнопке: «30м», «2ч» */
export const fmtEstimate = (min: number) => (!min ? "0" : min % 60 ? `${min}м` : `${min / 60}ч`);

/** Пометка после названия в списке */
export const estimateMark = (min: number | null | undefined) => (min ? ` · ${fmtEstimate(min)}` : "");

/**
 * Сумма по делам дня: «1 ч 30 м», а если часть дел без оценки — «1 ч 30 м + ?».
 * Дела с оценкой 0 ничего не добавляют. Складывать нечего — пустая строка.
 */
export function estimateTotal(list: (number | null)[]): string {
  const sum = list.reduce<number>((a, x) => a + (x ?? 0), 0);
  if (!sum) return "";
  const h = Math.floor(sum / 60);
  const m = sum % 60;
  return `${[h && `${h} ч`, m && `${m} м`].filter(Boolean).join(" ")}${list.some((x) => x === null) ? " + ?" : ""}`;
}
