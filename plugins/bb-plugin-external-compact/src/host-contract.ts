/** RPC между сервером плагина и его `bb.host`: один запрос к CLI провайдера. */
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const hostContract = defineRpcContract({
  summarize: {
    input: z.object({ providerId: z.enum(["codex", "claude-code"]), prompt: z.string().min(1) }).strict(),
    output: z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true), text: z.string() }).strict(),
      z
        .object({
          ok: z.literal(false),
          code: z.enum(["cli_failed", "invalid_response", "truncated", "timed_out"]),
          message: z.string(),
        })
        .strict(),
    ]),
  },
});

export interface FallbackModel {
  /** Название для диалога, журнала и результата. */
  name: string;
  model: string;
  /** С запасом на инструкции самого CLI и ответ; в оценке `estimateTokens`. */
  maxRequestTokens: number;
}

/** Запасные модели по провайдеру треда. */
export const FALLBACK_MODELS = {
  // Окно 500k, но Codex не принимает ввод длиннее 1 048 576 символов, а на токен
  // оценки приходится до трёх.
  codex: { name: "Codex CLI, gpt-6.1-terra", model: "gpt-6.1-terra", maxRequestTokens: 340_000 },
  // Окно 1M.
  "claude-code": {
    name: "Claude Code CLI, claude-haiku-5-5",
    model: "claude-haiku-5-5",
    maxRequestTokens: 800_000,
  },
} as const satisfies Record<string, FallbackModel>;

export type FallbackProviderId = keyof typeof FALLBACK_MODELS;

export const isFallbackProvider = (id: string | null): id is FallbackProviderId =>
  id !== null && Object.hasOwn(FALLBACK_MODELS, id);
