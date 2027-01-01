/**
 * Оркестрация external-compact (спека docs/specs/external-compact.md): новая
 * часть истории треда сжимается в блоки цепочки, цепочка при необходимости
 * сливается, работа продолжается в новом треде. Сайд-эффекты уходят через
 * внедряемые deps — серверные привязки живут в server.ts.
 */
import {
  buildContinuationMessage,
  DEFAULT_CONTEXT_WINDOW,
  mergeChain,
  renderChain,
  sizeOf,
  type SummaryBlock,
} from "./chain.js";
import { errMessage, ExternalCompactError } from "./errors.js";
import { readHistory, type HistoryEvent } from "./history.js";
import { fitOwner, OWNER_SHARE_PERCENT } from "./owner.js";
import { SummarizerQueue, type Log, type Summarizer } from "./summarizer.js";
import { estimateTokens, splitByTokens } from "./tokens.js";

/** Какую долю запроса могут занять прежние сводки, приложенные для справки. */
export const REFERENCE_SHARE_PERCENT = 25;
/** Запись крупнее делится на части, чтобы запрос всегда заполнялся. */
export const MAX_ENTRY_TOKENS = 100_000;
/** Предел новой части истории в полных запросах к суммаризатору. */
export const MAX_REQUESTS = 32;

export function buildSummaryPrompt(earlier: readonly SummaryBlock[], history: string): string {
  return [
    "Сожми часть истории сессии агента, чтобы он продолжил работу в новом треде без неё.",
    "Обязательно сохрани:",
    "- цели и задачу владельца, его прямые инструкции и запреты — дословно, если они ещё действуют;",
    "- принятые решения и их причины, отвергнутые варианты;",
    "- состояние репозитория: ветки, изменённые файлы, коммиты, незакоммиченное;",
    "- точные пути, имена, команды и значения, нужные для продолжения;",
    "- открытые задачи, блокеры и следующие шаги;",
    "- ключевые ошибки и как их исправили.",
    "Не добавляй оценок, советов и информации, которой нет в истории.",
    "Ответь только текстом сводки: компактный структурированный markdown на языке сессии.",
    ...(earlier.length === 0
      ? []
      : [
          "",
          "Сначала идут сводки более ранних частей. Они останутся в контексте без изменений:",
          "не пересказывай их, но отметь, если новая часть отменяет или уточняет сказанное в них.",
          "",
          "# Более ранние сводки (только для справки)",
          "",
          renderChain(earlier),
        ]),
    "",
    "# История, которую нужно сжать",
    "",
    history,
    // Правила стоят после истории: перед длинной историей модель их не удерживает.
    // Полнота идёт первой: один запрет повторов ведёт к пропускам.
    ...(earlier.length === 0
      ? []
      : [
          "",
          "# Что войдёт в сводку",
          "",
          "Из раздела «История, которую нужно сжать» перенеси каждое требование, значение и решение, не пропуская ни одного: в более ранних сводках их нет.",
          "Если новая часть меняет прежний пункт, запиши новое значение и что оно заменяет.",
          "Остальное из более ранних сводок уже сохранено. Не переписывай его и не составляй полных или накопленных списков, даже если такие списки есть в более ранних сводках.",
        ]),
  ].join("\n");
}

/** Самые новые сводки, которые помещаются в справочную часть запроса. */
function referenceBlocks(blocks: readonly SummaryBlock[], maxTokens: number): SummaryBlock[] {
  let start = blocks.length;
  let used = 0;
  while (start > 0) {
    used += sizeOf([blocks[start - 1]]);
    if (used > maxTokens) break;
    start--;
  }
  return blocks.slice(start);
}

/**
 * Сжимает новую часть истории: один запрос — один блок глубины 0 в конце цепочки.
 * Размер запроса задаёт текущий суммаризатор; если его сменила модель с меньшим
 * окном, остаток истории делится заново под неё.
 */
export async function foldHistory(
  history: { blocks: readonly SummaryBlock[]; entries: readonly string[] },
  threadId: string,
  summarizer: Pick<SummarizerQueue, "maxRequestTokens" | "summarize">,
): Promise<SummaryBlock[]> {
  const queue = history.entries
    .flatMap((entry) => splitByTokens(entry, MAX_ENTRY_TOKENS))
    .map((text) => ({ text, tokens: estimateTokens(text) }));
  let left = queue.reduce((sum, e) => sum + e.tokens, 0);
  const blocks = [...history.blocks];
  for (let start = 0; start < queue.length; ) {
    const limit = summarizer.maxRequestTokens;
    if (left > MAX_REQUESTS * limit) {
      throw new ExternalCompactError(
        "too_large",
        `несжатая часть истории — около ${left} токенов, предел ${MAX_REQUESTS * limit}`,
      );
    }
    const earlier = referenceBlocks(blocks, (limit * REFERENCE_SHARE_PERCENT) / 100);
    const room = limit - estimateTokens(buildSummaryPrompt(earlier, ""));
    let end = start;
    let used = 0;
    // Единица сверх размера записи — разделитель между записями.
    while (end < queue.length && (end === start || used + queue[end].tokens + 1 <= room)) {
      used += queue[end].tokens + 1;
      end++;
    }
    const chunk = queue.slice(start, end);
    let text: string;
    try {
      text = await summarizer.summarize(buildSummaryPrompt(earlier, chunk.map((e) => e.text).join("\n\n")));
    } catch (e) {
      const resized = summarizer.maxRequestTokens < limit;
      if (resized && e instanceof ExternalCompactError && e.code === "too_large") continue;
      throw e;
    }
    blocks.push({ depth: 0, threads: [threadId], text });
    left -= chunk.reduce((sum, e) => sum + e.tokens, 0);
    start = end;
  }
  return blocks;
}

/** Параметры нового треда-продолжения. */
export interface ContinuationTarget {
  projectId: string | null;
  environmentId: string | null;
  providerId: string | null;
  model: string | null;
  /** Уровень reasoning исходного треда (provider-devin §11.1). */
  reasoningLevel: string | null;
  title: string | null;
}

/** Провайдер, у которого продолжение без известных модели и reasoning не создаётся. */
export const DEVIN_PROVIDER_ID = "acp-devin";

export const DEVIN_UNKNOWN_EXECUTION_MESSAGE =
  "у исходного Devin-треда неизвестны модель или reasoning — продолжение на default каталога не создаётся";

/**
 * Цель продолжения из исходного треда и его `defaultExecutionOptions`
 * (provider-devin §11.1 п. 1): провайдер, модель и reasoning переносятся как есть.
 */
export function continuationTargetFrom(
  thread: {
    projectId?: string | null;
    environmentId?: string | null;
    providerId?: string | null;
    title?: string | null;
    titleFallback?: string | null;
  },
  defaults: { model?: string | null; reasoningLevel?: string | null } | null | undefined,
): ContinuationTarget {
  return {
    projectId: thread.projectId ?? null,
    environmentId: thread.environmentId ?? null,
    providerId: thread.providerId ?? null,
    model: defaults?.model ?? null,
    reasoningLevel: defaults?.reasoningLevel ?? null,
    title: thread.title ?? thread.titleFallback ?? null,
  };
}

/**
 * Аргументы `threads.spawn` продолжения (§11.1 п. 2): `model` и `reasoningLevel`
 * передаются, только если известны. Значение `max` плагин не подставляет и не
 * проверяет (п. 4) — подтверждение «применено == запрошено» делает мост провайдера.
 */
export function continuationSpawnArgs(target: ContinuationTarget, prompt: string) {
  return {
    projectId: target.projectId ?? "",
    ...(target.providerId ? { providerId: target.providerId } : {}),
    ...(target.model ? { model: target.model } : {}),
    ...(target.reasoningLevel ? { reasoningLevel: target.reasoningLevel } : {}),
    environment: target.environmentId
      ? { type: "reuse" as const, environmentId: target.environmentId }
      : { type: "project-default" as const },
    title: target.title ?? undefined,
    prompt,
  };
}

const COMPACT_TITLE_PREFIX = "[compact] ";

/** Повторное сжатие не наращивает префикс. */
export function continuationTitle(title: string): string {
  return title.startsWith(COMPACT_TITLE_PREFIX) ? title : `${COMPACT_TITLE_PREFIX}${title}`;
}

export interface CompactThreadDeps {
  getAutoArchive(): Promise<boolean>;
  getThread(threadId: string): Promise<ContinuationTarget | null>;
  /** Окно модели треда; null — неизвестно. */
  getContextWindow(threadId: string): Promise<number | null>;
  /** События треда по возрастанию seq. */
  listEvents(threadId: string): Promise<HistoryEvent[]>;
  /** Суммаризаторы для этого треда по порядку предпочтения, хотя бы один. */
  getSummarizers(thread: ContinuationTarget): Promise<readonly Summarizer[]>;
  spawnContinuation(target: ContinuationTarget, prompt: string): Promise<string>;
  archiveSource(threadId: string): Promise<void>;
  log: Log;
}

export interface CompactThreadResult {
  ok: boolean;
  newThreadId?: string;
  /** Кто сделал сводки: название сервиса и модель. */
  summarizers?: string[];
  error?: string;
}

/**
 * Сжимает тред и создаёт продолжение. Сбой слияния или архивации результат не
 * отменяет: сводки уже есть, продолжение уже создано.
 */
export async function compactThread(
  deps: CompactThreadDeps,
  input: { threadId: string },
): Promise<CompactThreadResult> {
  const { threadId } = input;
  try {
    const thread = await deps.getThread(threadId);
    if (thread === null) {
      throw new ExternalCompactError("thread_not_found", `тред ${threadId} не найден`);
    }
    // provider-devin §11.1 п. 3: отказ до чтения истории и её отправки.
    if (
      thread.providerId === DEVIN_PROVIDER_ID &&
      (thread.model === null || thread.reasoningLevel === null)
    ) {
      throw new ExternalCompactError("spawn_failed", DEVIN_UNKNOWN_EXECUTION_MESSAGE);
    }
    let events: HistoryEvent[];
    try {
      events = await deps.listEvents(threadId);
    } catch (e) {
      throw new ExternalCompactError("history_unavailable", `история треда не прочитана: ${errMessage(e)}`);
    }
    const history = readHistory(events, threadId);
    if (history.entries.length === 0) {
      throw new ExternalCompactError("nothing_to_compact", "в треде нет новой истории для сжатия");
    }
    const summarizer = new SummarizerQueue(await deps.getSummarizers(thread), deps.log);
    const folded = await foldHistory(history, threadId, summarizer);
    const contextWindow = (await deps.getContextWindow(threadId)) ?? DEFAULT_CONTEXT_WINDOW;
    const chain = await mergeChain(folded, {
      contextWindow,
      summarize: summarizer.summarize,
      log: deps.log,
    });
    const owner = fitOwner(history.owner, (contextWindow * OWNER_SHARE_PERCENT) / 100);
    const newThreadId = await deps.spawnContinuation(
      { ...thread, title: continuationTitle(thread.title ?? threadId) },
      buildContinuationMessage(chain, threadId, owner),
    );
    if (await deps.getAutoArchive()) {
      try {
        await deps.archiveSource(threadId);
      } catch (e) {
        deps.log.warn(`external-compact: archive ${threadId} failed: ${errMessage(e)}`);
      }
    }
    deps.log.info(
      `external-compact: ${threadId} → ${newThreadId}: прежних сводок ${history.blocks.length}, ` +
        `новых ${folded.length - history.blocks.length}, в цепочке ${chain.length}, сообщений владельца ${owner.messages.length}, ` +
        `пропущено ${owner.skipped}; сжимал ${summarizer.used.join(", ")}`,
    );
    return { ok: true, newThreadId, summarizers: summarizer.used };
  } catch (e) {
    const err =
      e instanceof ExternalCompactError ? e : new ExternalCompactError("internal", errMessage(e));
    deps.log.warn(`external-compact: ${threadId} failed: ${err.code}: ${err.message}`);
    return { ok: false, error: `${err.code}: ${err.message}` };
  }
}
