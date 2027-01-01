/**
 * Цепочка сводок (спека docs/specs/external-compact.md, «Цепочка сводок»).
 *
 * Сжатие добавляет в конец цепочки новые блоки глубины 0 и не трогает прежние.
 * Когда цепочка перерастает свою долю окна модели, соседние блоки одинаковой
 * глубины d сливаются в один блок глубины d + 1. Первый и последний блоки не
 * сливаются. Блок глубины d покрывает не меньше 2^d исходных сводок, поэтому
 * число пересказов одного факта растёт логарифмически.
 *
 * Цепочка хранится в первом сообщении треда-продолжения: отдельного хранилища,
 * которое могло бы разойтись с тредом, нет.
 */
import { errMessage, ExternalCompactError } from "./errors.js";
import { countLostLiterals } from "./literals.js";
import { escapeTags, NO_OWNER_MESSAGES, OWNER_INTRO, renderOwner, type OwnerList, type OwnerMessage } from "./owner.js";
import type { Log, Summarize } from "./summarizer.js";
import { estimateTokens } from "./tokens.js";

export interface SummaryBlock {
  /** Сколько раз пересказана самая старая информация блока после первой сводки. */
  depth: number;
  /** Треды с полной историей, которую покрывает блок, от старых к новым. */
  threads: string[];
  text: string;
}

/** Доля окна модели треда, выше которой цепочка сливается. */
export const CHAIN_SHARE_PERCENT = 33;
/** Цель слияния — процент от этой доли: запас, чтобы не сливать каждый раз. */
export const CHAIN_AIM_PERCENT = 50;
export const MIN_MERGE_BLOCKS = 2;
/** Сколько неудачных ответов допустимо за одно сжатие, на все группы вместе. */
export const MERGE_ATTEMPTS = 4;
/**
 * Сколько точных значений может пропасть при слиянии, в процентах. Часть пропадает
 * законно: старое значение, которое заменила более поздняя сводка.
 */
export const MERGE_MAX_LOST_PERCENT = 20;
/** Меньше этого — не отказ: при малом числе значений процент ничего не говорит. */
export const MERGE_MIN_LOST = 5;
/** Общий лимит на все слияния одного сжатия. */
export const MERGE_TIMEOUT_MS = 180_000;
/** Окно модели, если bb его не сообщил. */
export const DEFAULT_CONTEXT_WINDOW = 200_000;

const TAG = "external-compact-block";
/** Блок сводки, сообщение владельца или отметка о пропущенных сообщениях. */
const PART_PATTERN =
  /^<external-compact-(block|owner|skipped) (?:(?:depth|count)="(\d+)" )?threads="([\w,-]+)">\n([\s\S]*?)\n<\/external-compact-\1>$/gm;

/** Вступление сообщения продолжения: всё, что стоит перед первым блоком. */
const continuationHeader = (sourceThreadId: string): string =>
  [
    `Продолжение сжатого треда @thread:${sourceThreadId}.`,
    "",
    "Ниже — сводки предыдущего контекста от старых к новым. Если они расходятся,",
    "верна более поздняя. В `threads` указаны исходные треды с полной историей:",
    "за деталями обращайся к ним (`bb thread log <id>`).",
    "",
    "",
  ].join("\n");

export function renderBlock(block: SummaryBlock): string {
  return `<${TAG} depth="${block.depth}" threads="${block.threads.join(",")}">\n${escapeTags(block.text)}\n</${TAG}>`;
}

export const renderChain = (blocks: readonly SummaryBlock[]): string =>
  blocks.map(renderBlock).join("\n\n");

/** Сколько токенов блоки займут в сообщении. */
export const sizeOf = (blocks: readonly SummaryBlock[]): number =>
  blocks.reduce((sum, b) => sum + estimateTokens(renderBlock(b)), 0);

/** Первое сообщение треда-продолжения. */
export function buildContinuationMessage(
  blocks: readonly SummaryBlock[],
  sourceThreadId: string,
  owner: OwnerList = NO_OWNER_MESSAGES,
): string {
  return continuationHeader(sourceThreadId) + renderOwner(owner) + renderChain(blocks);
}

/**
 * Цепочка и сообщения владельца из первого сообщения треда. `rest` — весь текст
 * вне тегов: человек мог отредактировать сообщение. null — вступление не наше или блоков нет,
 * тогда сообщение целиком считается обычной историей.
 */
export function parseContinuationMessage(
  message: string,
): { blocks: SummaryBlock[]; owner: OwnerList; rest: string } | null {
  const source = /@thread:([\w-]+)\./.exec(message)?.[1];
  if (source === undefined || !message.startsWith(continuationHeader(source))) return null;
  const blocks: SummaryBlock[] = [];
  const messages: OwnerMessage[] = [];
  let skipped = 0;
  let skippedThreads: string[] = [];
  const outside: string[] = [];
  let end = continuationHeader(source).length;
  if (message.startsWith(OWNER_INTRO, end)) end += OWNER_INTRO.length;
  for (const match of message.matchAll(PART_PATTERN)) {
    const [whole, kind, number, ids, text] = match;
    const threads = ids.split(",");
    outside.push(message.slice(end, match.index));
    if (kind === "block") blocks.push({ depth: Number(number ?? 0), threads, text });
    else if (kind === "owner") messages.push({ thread: threads[0], text });
    else {
      skipped = Number(number ?? 0);
      skippedThreads = threads;
    }
    end = match.index + whole.length;
  }
  if (blocks.length === 0) return null;
  outside.push(message.slice(end));
  const rest = outside.map((s) => s.trim()).filter((s) => s !== "");
  return { blocks, owner: { messages, skipped, skippedThreads }, rest: rest.join("\n\n") };
}

export interface MergePlan {
  /** Позиция первого блока группы в цепочке. */
  start: number;
  count: number;
  /** Сколько токенов можно отдать цепочке после слияния. */
  aim: number;
}

/**
 * Самая старая группа соседних блоков одной глубины между первым и последним.
 * В группу входит столько блоков, сколько нужно для цели, но не меньше двух.
 * Поиск идёт с позиции `from`. null — цепочка в пределах доли или сливать нечего.
 */
export function planMerge(
  blocks: readonly SummaryBlock[],
  contextWindow: number,
  from = 1,
): MergePlan | null {
  const sizes = blocks.map((b) => sizeOf([b]));
  const total = sizes.reduce((a, b) => a + b, 0);
  const share = Math.floor((contextWindow * CHAIN_SHARE_PERCENT) / 100);
  if (total <= share) return null;
  const aim = Math.floor((share * CHAIN_AIM_PERCENT) / 100);
  const last = blocks.length - 1;
  for (let start = from; start < last; ) {
    let end = start + 1;
    while (end < last && blocks[end].depth === blocks[start].depth) end++;
    if (end - start >= MIN_MERGE_BLOCKS) {
      let count = 0;
      let rest = total;
      let longest = 0;
      // Размер результата оцениваем по самой длинной сводке группы.
      while (start + count < end && (count < MIN_MERGE_BLOCKS || rest + longest > aim)) {
        rest -= sizes[start + count];
        longest = Math.max(longest, sizes[start + count]);
        count++;
      }
      return { start, count, aim };
    }
    start = end;
  }
  return null;
}

export function buildMergePrompt(group: readonly SummaryBlock[], targetTokens: number): string {
  return [
    "Ниже — соседние сводки одной сессии агента, от старых к новым.",
    "Объедини их в одну самостоятельную сводку: исходные сводки исчезнут, поэтому не ссылайся на них.",
    "Дословно сохрани требования и запреты владельца, решения и их причины, отвергнутые варианты,",
    "пути, команды, имена, значения и незавершённую работу. При противоречии верно более позднее. Убери повторы.",
    "Результат должен быть не длиннее самой длинной из исходных сводок.",
    targetTokens > 0
      ? `Ориентир — не больше ${targetTokens} токенов.`
      : "Напиши самую короткую сводку, которая сохраняет всё перечисленное.",
    "Ответь только текстом сводки: markdown на языке исходных сводок, без вступления и заключения.",
    "",
    "---",
    "",
    renderChain(group),
  ].join("\n");
}

/** Почему слияние нельзя принять. null — можно. Сами значения не называет: журнал их не хранит. */
function rejectReason(group: readonly SummaryBlock[], merged: SummaryBlock): string | null {
  if (sizeOf([merged]) >= sizeOf(group)) return "не сократило цепочку";
  // ID исходных тредов хранятся в самом блоке, в тексте они не нужны.
  const source = group.map((b) => b.text).join("\n");
  const { lost, total } = countLostLiterals(source, merged.text, merged.threads);
  const tooMany = lost >= MERGE_MIN_LOST && lost * 100 > total * MERGE_MAX_LOST_PERCENT;
  return tooMany ? `потеряло ${lost} из ${total} точных значений` : null;
}

/**
 * Сливает группы, пока цепочка не уложится в долю окна, не кончатся группы,
 * попытки или время. Негодный ответ — повод взять группу вдвое меньше, затем
 * пару; если не вышла и она, пара остаётся как есть, а очередь переходит дальше.
 * Слияние необязательно: при сбое остаётся последняя удачная цепочка.
 */
export async function mergeChain(
  blocks: readonly SummaryBlock[],
  opts: { contextWindow: number; summarize: Summarize; log: Log; timeoutMs?: number },
): Promise<SummaryBlock[]> {
  const signal = AbortSignal.timeout(opts.timeoutMs ?? MERGE_TIMEOUT_MS);
  let chain = [...blocks];
  let from = 1;
  let limit = Infinity;
  let failures = 0;
  for (;;) {
    const plan = planMerge(chain, opts.contextWindow, from);
    if (plan === null) return chain;
    const end = plan.start + Math.min(plan.count, limit);
    const group = chain.slice(plan.start, end);
    const untouched = [...chain.slice(0, plan.start), ...chain.slice(end)];
    let reason: string | null;
    try {
      const text = await opts.summarize(buildMergePrompt(group, plan.aim - sizeOf(untouched)), signal);
      // Ответ, пришедший после срока, не принимаем: лимит общий для всех слияний.
      signal.throwIfAborted();
      const merged: SummaryBlock = {
        depth: group[0].depth + 1,
        threads: [...new Set(group.flatMap((b) => b.threads))],
        text,
      };
      reason = rejectReason(group, merged);
      if (reason === null) {
        const before = chain.length;
        chain = [...chain.slice(0, plan.start), merged, ...chain.slice(end)];
        opts.log.info(`external-compact: слияние сводок, блоков было ${before}, стало ${chain.length}`);
        limit = Infinity;
        continue;
      }
    } catch (e) {
      const code = e instanceof ExternalCompactError ? e.code : null;
      if (code !== "truncated" && code !== "too_large") {
        opts.log.warn(`external-compact: слияние сводок остановлено, цепочка сохранена: ${errMessage(e)}`);
        return chain;
      }
      reason = code === "truncated" ? "оборвано по лимиту вывода" : "не помещается в запрос";
    }
    failures++;
    opts.log.warn(
      `external-compact: слияние ${group.length} сводок отклонено (${failures} из ${MERGE_ATTEMPTS}): ${reason}`,
    );
    if (failures === MERGE_ATTEMPTS) return chain;
    if (group.length > MIN_MERGE_BLOCKS) {
      // Предпоследняя попытка — сразу пара: последняя нужна блокам после неё.
      const half = failures >= MERGE_ATTEMPTS - 2 ? 0 : Math.floor(group.length / 2);
      limit = Math.max(MIN_MERGE_BLOCKS, half);
    } else {
      from = plan.start + group.length;
      limit = Infinity;
    }
  }
}
