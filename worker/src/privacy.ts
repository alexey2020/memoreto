/**
 * Приватность в чате: краткая политика (/privacy) и удаление всех своих данных (/delete_me).
 */
import { leaveTeam, type TeamRow } from "./teams";
import { editMessage, sendMessage } from "./telegram";
import type { Env, UserRow } from "./types";

export const privacyUrl = (env: Env) => `${env.APP_URL}/privacy/`;

export function privacyText(env: Env): string {
  return `🔒 <b>Приватность</b>

<b>Что зашифровано.</b> Названия и заметки дел, суммы в денежных делах, категории, список покупок, книги, названия замеров, черновики и обратная связь хранятся в базе зашифрованными. Открытыми остаются только время и расписание, отметки «сделано», числа замеров и страницы — без названий они ничего не говорят.

<b>Кто ещё видит данные.</b> Telegram — вся переписка с ботом. Anthropic (Claude) — фразы, которые вы пишете боту, и вместе с ними список ваших дел и книг, чтобы понять, о каком речь; названия дел для похвалы и бэклога; по условиям Anthropic данные из API не идут на обучение. ИИ можно выключить в /settings — тогда ваши тексты туда не уходят. Cloudflare — там работает бот и лежит база. Сервис курсов валют получает только пару валют (например, рубль к евро), если дело переводит сумму по курсу.

<b>Команды</b> видят только то, что вы сами открыли: новые дела скрыты, пока вы не откроете их в карточке дела.

<b>Честно о разработчике.</b> Названий в базе разработчик не видит. Технически тот, кто выкладывает код бота, мог бы изменить его, чтобы читать названия, — поэтому код открыт: https://github.com/alexey2020/memoreto

<b>Удалить всё</b> — /delete_me. Вопросы — кнопка «💬 Обратная связь».

Подробно: ${privacyUrl(env)}`;
}

export async function askDeleteMe(env: Env, user: UserRow) {
  await sendMessage(
    env,
    user.id,
    `🗑 <b>Удалить все ваши данные?</b>

Удалится всё: напоминания и их история, категории, список покупок, книги и журнал чтения, замеры, черновики, переписка обратной связи, участие в командах и реакции. Если вы создали команду, она перейдёт к самому давнему участнику.

Вернуть данные будет нельзя. Сам бот останется — написать ему можно в любой момент и начать заново.`,
    {
      inline_keyboard: [
        [
          { text: "🗑 Да, удалить всё", callback_data: "dm:y" },
          { text: "Отмена", callback_data: "dm:n" },
        ],
      ],
    },
  );
}

/** Удаляет все данные пользователя. Команды, где он создатель, переходят к другим участникам. */
export async function deleteAllData(env: Env, userId: number, now = Date.now()) {
  const { results: teams } = await env.DB.prepare(
    `SELECT t.* FROM teams t JOIN team_members m ON m.team_id = t.id AND m.user_id = ?1 WHERE t.deleted_at IS NULL`,
  )
    .bind(userId)
    .all<TeamRow>();
  for (const t of teams) await leaveTeam(env, t, userId, now);

  const q = (sql: string) => env.DB.prepare(sql).bind(userId);
  await env.DB.batch([
    q(`DELETE FROM reactions WHERE user_id = ?1 OR event_id IN (SELECT id FROM events WHERE user_id = ?1)`),
    // Удалённые команды, где он был создателем, больше никому не нужны
    q(`DELETE FROM team_members WHERE team_id IN (SELECT id FROM teams WHERE owner_id = ?1)`),
    q(`DELETE FROM teams WHERE owner_id = ?1`),
    q(`DELETE FROM team_members WHERE user_id = ?1`),
    q(`DELETE FROM events WHERE user_id = ?1`),
    q(`DELETE FROM cards WHERE user_id = ?1`),
    q(`DELETE FROM occurrences WHERE user_id = ?1`),
    q(`DELETE FROM drafts WHERE user_id = ?1`),
    q(`DELETE FROM shopping WHERE user_id = ?1`),
    q(`DELETE FROM reading_log WHERE user_id = ?1`),
    q(`DELETE FROM books WHERE user_id = ?1`),
    q(`DELETE FROM measurements WHERE user_id = ?1`),
    q(`DELETE FROM metrics WHERE user_id = ?1`),
    q(`DELETE FROM reminders WHERE user_id = ?1`),
    q(`DELETE FROM categories WHERE user_id = ?1`),
    q(`DELETE FROM feedback WHERE user_id = ?1`),
    q(`DELETE FROM users WHERE id = ?1`),
  ]);
}

export async function handleDeleteMeButton(env: Env, user: UserRow, data: string, chatId: number | undefined, messageId: number | undefined, now: number) {
  const edit = (text: string) => (chatId && messageId ? editMessage(env, chatId, messageId, text) : sendMessage(env, user.id, text));
  if (data === "dm:n") {
    await edit("Хорошо, ничего не удаляю.");
    return;
  }
  await deleteAllData(env, user.id, now);
  // Убираем нижние кнопки — данных больше нет
  await edit("✅ Все ваши данные удалены. Если захотите начать заново — просто напишите мне или отправьте /start.");
  await sendMessage(env, user.id, "До встречи 👋", { remove_keyboard: true });
}
