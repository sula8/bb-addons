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
  type Log,
  type Summarize,
  type SummaryBlock,
} from "./chain.js";
import { errMessage, ExternalCompactError } from "./errors.js";
import { readHistory, type HistoryEvent } from "./history.js";
import { estimateTokens, splitByTokens } from "./tokens.js";

/** Безопасный размер одного запроса при окне суммаризатора около 1M. */
export const MAX_REQUEST_TOKENS = 800_000;
/** Сколько из него могут занять прежние сводки, приложенные для справки. */
export const MAX_REFERENCE_TOKENS = 200_000;
/** Запись крупнее делится на части, чтобы запрос всегда заполнялся. */
export const MAX_ENTRY_TOKENS = 100_000;
/** Предел новой части истории: около 32 полных запросов. */
export const MAX_HISTORY_TOKENS = 32 * MAX_REQUEST_TOKENS;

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
    // Правила стоят после истории: до неё модель их теряла и копировала в блок весь
    // накопленный список. Полнота идёт первой: один запрет повторов ведёт к пропускам.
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
function referenceBlocks(blocks: readonly SummaryBlock[]): SummaryBlock[] {
  let start = blocks.length;
  let used = 0;
  while (start > 0) {
    used += estimateTokens(renderChain([blocks[start - 1]]));
    if (used > MAX_REFERENCE_TOKENS) break;
    start--;
  }
  return blocks.slice(start);
}

/** Сжимает новую часть истории: один запрос — один блок глубины 0 в конце цепочки. */
export async function foldHistory(
  history: { blocks: readonly SummaryBlock[]; entries: readonly string[] },
  threadId: string,
  summarize: Summarize,
): Promise<SummaryBlock[]> {
  const queue = history.entries
    .flatMap((entry) => splitByTokens(entry, MAX_ENTRY_TOKENS))
    .map((text) => ({ text, tokens: estimateTokens(text) }));
  const total = queue.reduce((sum, e) => sum + e.tokens, 0);
  if (total > MAX_HISTORY_TOKENS) {
    throw new ExternalCompactError(
      "too_large",
      `новая часть истории — около ${total} токенов, предел ${MAX_HISTORY_TOKENS}`,
    );
  }
  const blocks = [...history.blocks];
  for (let next = 0; next < queue.length; ) {
    const earlier = referenceBlocks(blocks);
    let room = MAX_REQUEST_TOKENS - estimateTokens(buildSummaryPrompt(earlier, ""));
    const chunk: string[] = [];
    while (next < queue.length && (chunk.length === 0 || queue[next].tokens <= room)) {
      room -= queue[next].tokens;
      chunk.push(queue[next].text);
      next++;
    }
    const text = await summarize(buildSummaryPrompt(earlier, chunk.join("\n\n")));
    blocks.push({ depth: 0, threads: [threadId], text });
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
  hasKeys(): Promise<boolean>;
  getAutoArchive(): Promise<boolean>;
  getThread(threadId: string): Promise<ContinuationTarget | null>;
  /** Окно модели треда; null — неизвестно. */
  getContextWindow(threadId: string): Promise<number | null>;
  /** События треда по возрастанию seq. */
  listEvents(threadId: string): Promise<HistoryEvent[]>;
  summarize: Summarize;
  spawnContinuation(target: ContinuationTarget, prompt: string): Promise<string>;
  archiveSource(threadId: string): Promise<void>;
  log: Log;
}

export interface CompactThreadResult {
  ok: boolean;
  newThreadId?: string;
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
    if (!(await deps.hasKeys())) {
      throw new ExternalCompactError(
        "no_keys",
        "Нет доступных ключей Gemini. Проверьте Voice STT → Ключи API.",
      );
    }
    const thread = await deps.getThread(threadId);
    if (thread === null) {
      throw new ExternalCompactError("thread_not_found", `тред ${threadId} не найден`);
    }
    // provider-devin §11.1 п. 3: отказ до чтения истории и вызова Gemini.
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
    const history = readHistory(events);
    if (history.entries.length === 0) {
      throw new ExternalCompactError("nothing_to_compact", "в треде нет новой истории для сжатия");
    }
    const folded = await foldHistory(history, threadId, deps.summarize);
    const chain = await mergeChain(folded, {
      contextWindow: (await deps.getContextWindow(threadId)) ?? DEFAULT_CONTEXT_WINDOW,
      summarize: deps.summarize,
      log: deps.log,
    });
    const newThreadId = await deps.spawnContinuation(
      { ...thread, title: continuationTitle(thread.title ?? threadId) },
      buildContinuationMessage(chain, threadId),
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
        `новых ${folded.length - history.blocks.length}, в цепочке ${chain.length}`,
    );
    return { ok: true, newThreadId };
  } catch (e) {
    const err =
      e instanceof ExternalCompactError ? e : new ExternalCompactError("internal", errMessage(e));
    deps.log.warn(`external-compact: ${threadId} failed: ${err.code}: ${err.message}`);
    return { ok: false, error: `${err.code}: ${err.message}` };
  }
}
