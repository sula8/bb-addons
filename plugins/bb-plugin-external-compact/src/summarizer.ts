/**
 * Очередь суммаризаторов одного сжатия (спека «Модель и доступ»): Gemini, затем
 * провайдер самого треда. Переход один раз и в одну сторону: исчерпанная квота
 * не вернётся до конца сжатия.
 */
import { ExternalCompactError, type CompactErrorCode } from "./errors.js";
import { estimateTokens } from "./tokens.js";

/** Возвращает ответ суммаризатора на готовый промпт. */
export type Summarize = (prompt: string, signal?: AbortSignal) => Promise<string>;
export interface Log {
  info(msg: string): void;
  warn(msg: string): void;
}

export interface Summarizer {
  /** Кому уходит история: для диалога, журнала и результата. */
  name: string;
  /** Безопасный размер одного запроса. */
  maxRequestTokens: number;
  summarize: Summarize;
}

/** Суммаризатор недоступен. Ошибка самого запроса или ответа — не повод менять модель. */
const UNAVAILABLE: ReadonlySet<CompactErrorCode> = new Set(["no_keys", "rate_limited"]);

export class SummarizerQueue {
  readonly #items: readonly Summarizer[];
  readonly #log: Log;
  readonly #used = new Set<string>();
  #index = 0;

  constructor(items: readonly Summarizer[], log: Log) {
    if (items.length === 0) throw new Error("нет ни одного суммаризатора");
    this.#items = items;
    this.#log = log;
  }

  get maxRequestTokens(): number {
    return this.#items[this.#index].maxRequestTokens;
  }

  /** Кто дал хотя бы один ответ, по порядку. */
  get used(): string[] {
    return [...this.#used];
  }

  /**
   * Ответ первого доступного суммаризатора. `too_large` — промпт не помещается в
   * его запрос, в том числе после перехода на модель с меньшим окном.
   */
  readonly summarize: Summarize = async (prompt, signal) => {
    const tokens = estimateTokens(prompt);
    for (;;) {
      const current = this.#items[this.#index];
      if (tokens > current.maxRequestTokens) {
        throw new ExternalCompactError(
          "too_large",
          `запрос — около ${tokens} токенов, предел ${current.name} — ${current.maxRequestTokens}`,
        );
      }
      try {
        const text = await current.summarize(prompt, signal);
        this.#used.add(current.name);
        return text;
      } catch (e) {
        const next = this.#items[this.#index + 1];
        if (next === undefined || !(e instanceof ExternalCompactError) || !UNAVAILABLE.has(e.code)) throw e;
        this.#log.warn(`external-compact: ${current.name}: ${e.code}, дальше сжимает ${next.name}`);
        this.#index++;
      }
    }
  };
}
