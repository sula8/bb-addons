/**
 * Запрос к AI Studio. Ключ уходит только в заголовок x-goog-api-key и не
 * попадает в логи, ошибки и RPC-ответы.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { SUMMARIZER_MODEL } from "./contract.js";
import { ExternalCompactError, type CompactErrorCode } from "./errors.js";

export const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta";
export const SUMMARIZE_TIMEOUT_MS = 180_000;
/** Паузы перед повторами при 503, на все ключи вместе: перегружена модель, а не ключ. */
export const OVERLOAD_PAUSES_MS: readonly number[] = [5_000, 20_000];

export const NO_KEYS_MESSAGE = "Нет доступных ключей Gemini. Проверьте Voice STT → Ключи API.";

/**
 * 429 — квота, 403 — ключ без доступа, 5xx — временный сбой: следующий ключ
 * может ответить. 503 (модель перегружена) от ключа не зависит, 404 (модель
 * снята) и 400 (запрос не принят) не повторяются.
 */
export interface GeminiHttpErrorInfo {
  code: CompactErrorCode;
  /** Пробовать ли следующий ключ из пула. */
  tryNextKey: boolean;
}
export function mapGeminiHttpError(status: number): GeminiHttpErrorInfo {
  if (status === 503) return { code: "rate_limited", tryNextKey: false };
  if (status === 429 || status === 403 || status >= 500) return { code: "rate_limited", tryNextKey: true };
  return { code: "gemini_rejected", tryNextKey: false };
}

interface GeminiGenerateResponse {
  candidates?: {
    finishReason?: string;
    content?: { parts?: { text?: string; thought?: boolean }[] };
  }[];
  promptFeedback?: { blockReason?: string };
}

/** Текст законченного ответа. Обрезанный или прерванный ответ — ошибка. */
function completeText(data: GeminiGenerateResponse): string {
  const candidate = data.candidates?.[0];
  if (candidate === undefined) {
    const reason = data.promptFeedback?.blockReason;
    throw new ExternalCompactError(
      "invalid_response",
      reason ? `Gemini заблокировал запрос: ${reason}` : "Gemini вернул ответ без текста",
    );
  }
  if (candidate.finishReason === "MAX_TOKENS") {
    throw new ExternalCompactError("truncated", "Gemini оборвал сводку по лимиту вывода");
  }
  if (candidate.finishReason !== "STOP") {
    throw new ExternalCompactError(
      "invalid_response",
      `Gemini не закончил ответ: ${candidate.finishReason ?? "причина не указана"}`,
    );
  }
  const text = (candidate.content?.parts ?? [])
    .filter((p) => p.thought !== true)
    .map((p) => p.text ?? "")
    .join("")
    .trim();
  if (text === "") throw new ExternalCompactError("invalid_response", "Gemini вернул ответ без текста");
  return text;
}

export interface SummarizeOptions {
  report?: (key: string, status: number) => void;
  /** Общий срок вызывающего. Его истечение — не сбой ключа. */
  signal?: AbortSignal;
  /** Подмена fetch в тестах. */
  fetchImpl?: typeof fetch;
  apiBase?: string;
  model?: string;
  /** Подмена пауз при 503 в тестах. */
  overloadPausesMs?: readonly number[];
}

/** Один запрос `generateContent` с переходом на следующий ключ при сбое. */
export async function summarizeWithGemini(
  prompt: string,
  keys: readonly string[],
  opts: SummarizeOptions = {},
): Promise<string> {
  const doFetch = opts.fetchImpl ?? fetch;
  const url = `${opts.apiBase ?? GEMINI_API_BASE}/models/${opts.model ?? SUMMARIZER_MODEL}:generateContent`;
  const checkDeadline = (): void => {
    if (opts.signal?.aborted) throw new ExternalCompactError("timed_out", "истёк срок запроса к Gemini");
  };
  const pauses = [...(opts.overloadPausesMs ?? OVERLOAD_PAUSES_MS)];
  let lastError = new ExternalCompactError("no_keys", NO_KEYS_MESSAGE);
  for (const key of keys) {
    let res: Response | null = null;
    let body = "";
    for (;;) {
      checkDeadline();
      const timeout = AbortSignal.timeout(SUMMARIZE_TIMEOUT_MS);
      try {
        res = await doFetch(url, {
          method: "POST",
          redirect: "error",
          headers: { "content-type": "application/json", "x-goog-api-key": key },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            generationConfig: { temperature: 0.2 },
          }),
          signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout,
        });
        // Тело читается под тем же сроком, что и запрос.
        body = await res.text();
      } catch {
        checkDeadline();
        res = null;
        break;
      }
      const pause = res.status === 503 ? pauses.shift() : undefined;
      if (pause === undefined) break;
      await sleep(pause, undefined, { signal: opts.signal }).catch(checkDeadline);
    }
    if (res === null) {
      opts.report?.(key, 503);
      lastError = new ExternalCompactError("rate_limited", "Запрос к Gemini не прошёл: сеть или тайм-аут");
      continue;
    }
    if (res.ok) {
      opts.report?.(key, 200);
      let data: GeminiGenerateResponse;
      try {
        data = JSON.parse(body) as GeminiGenerateResponse;
      } catch {
        throw new ExternalCompactError("invalid_response", "Gemini вернул не-JSON ответ");
      }
      return completeText(data);
    }
    const badKey = res.status === 401 || /API_KEY_INVALID|API key not valid/i.test(body);
    // Перегрузка модели — не сбой ключа.
    if (res.status !== 503) opts.report?.(key, badKey ? 401 : res.status);
    const info = mapGeminiHttpError(res.status);
    lastError = new ExternalCompactError(
      info.code,
      `Gemini HTTP ${res.status}: ${body.split(key).join("[redacted]").slice(0, 300)}`,
    );
    if (!info.tryNextKey && !badKey) throw lastError;
  }
  throw lastError;
}
