/** RPC между сервером плагина и его `bb.host`: один запрос к CLI провайдера. */
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const fallbackProviderId = z.enum(["codex", "claude-code"]);
export type FallbackProviderId = z.infer<typeof fallbackProviderId>;

/** Запасные модели по провайдеру треда. Предел запроса — в оценке `estimateTokens`. */
export const FALLBACK_MODELS: Record<
  FallbackProviderId,
  { cli: string; model: string; maxRequestTokens: number }
> = {
  // Окно 500k, но Codex не принимает ввод длиннее 1 048 576 символов, а на токен
  // оценки приходится до трёх.
  codex: { cli: "Codex CLI", model: "gpt-6.1-terra", maxRequestTokens: 340_000 },
  // Окно 1M, остальное — запас на инструкции CLI и ответ.
  "claude-code": { cli: "Claude Code CLI", model: "claude-haiku-5-5", maxRequestTokens: 800_000 },
};

export const isFallbackProvider = (id: string | null): id is FallbackProviderId =>
  fallbackProviderId.safeParse(id).success;

/** Срок одного запроса к CLI. */
export const CLI_TIMEOUT_MS = 300_000;

/** Ошибки CLI, которые сервер получает как есть. */
export const hostErrorCode = z.enum(["cli_failed", "invalid_response", "truncated", "timed_out"]);

export const hostContract = defineRpcContract({
  summarize: {
    input: z.object({ providerId: fallbackProviderId, prompt: z.string().min(1) }).strict(),
    output: z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true), text: z.string() }).strict(),
      z.object({ ok: z.literal(false), code: hostErrorCode, message: z.string() }).strict(),
    ]),
  },
});
