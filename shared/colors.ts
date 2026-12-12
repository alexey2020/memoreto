/**
 * Цвета категорий. Каждому соответствует цветной кружок-эмодзи,
 * чтобы категорию было видно и в сообщениях бота, и в приложении.
 */
export const PALETTE = [
  { color: "#e5484d", emoji: "🔴" },
  { color: "#f76b15", emoji: "🟠" },
  { color: "#e2b336", emoji: "🟡" },
  { color: "#46a758", emoji: "🟢" },
  { color: "#0090ff", emoji: "🔵" },
  { color: "#8e4ec6", emoji: "🟣" },
  { color: "#a0663c", emoji: "🟤" },
  { color: "#6f6f6f", emoji: "⚫" },
];
export const COLORS = PALETTE.map((p) => p.color);
export const colorEmoji = (color: string | null | undefined) => PALETTE.find((p) => p.color === color)?.emoji ?? "⚪";
