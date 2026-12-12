/**
 * Единственная дверь к Claude. Человек выключил ИИ в настройках — клиента не получить,
 * поэтому его тексты в Anthropic не уйдут, даже если кто-то забудет проверить настройку.
 */
import Anthropic from "@anthropic-ai/sdk";
import type { Env, UserRow } from "./types";

export type AiUser = Pick<UserRow, "ai">;

export const aiOn = (env: Env, user: AiUser) => !!env.ANTHROPIC_API_KEY && user.ai !== 0;

export function claude(env: Env, user: AiUser, options: { maxRetries: number; timeout: number }): Anthropic {
  if (!aiOn(env, user)) throw new Error("ИИ выключен");
  return new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, ...options });
}

export const setAi = (env: Env, userId: number, on: boolean) => env.DB.prepare(`UPDATE users SET ai = ?1 WHERE id = ?2`).bind(on ? 1 : 0, userId).run();
