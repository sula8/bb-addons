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
import { estimateTokens } from "./tokens.js";

export interface SummaryBlock {
  /** Сколько раз пересказана самая старая информация блока после первой сводки. */
  depth: number;
  /** Треды с полной историей, которую покрывает блок, от старых к новым. */
  threads: string[];
  text: string;
}

/** Возвращает ответ суммаризатора на готовый промпт. */
export type Summarize = (prompt: string, signal?: AbortSignal) => Promise<string>;
export interface Log {
  info(msg: string): void;
  warn(msg: string): void;
}

/** Доля окна модели треда, выше которой цепочка сливается. */
export const CHAIN_SHARE_PERCENT = 33;
/** Цель слияния — процент от этой доли: запас, чтобы не сливать каждый раз. */
export const CHAIN_AIM_PERCENT = 50;
export const MIN_MERGE_BLOCKS = 2;
export const MERGE_ATTEMPTS = 4;
/** Общий лимит на все слияния одного сжатия. */
export const MERGE_TIMEOUT_MS = 180_000;
/** Окно модели, если bb его не сообщил. */
export const DEFAULT_CONTEXT_WINDOW = 200_000;

const TAG = "external-compact-block";
const BLOCK_PATTERN = new RegExp(
  `^<${TAG} depth="(\\d{1,2})" threads="([\\w,-]+)">\\n([\\s\\S]*?)\\n</${TAG}>$`,
  "gm",
);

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
  // Тег внутри сводки не должен закрыть блок раньше времени.
  const text = block.text.replaceAll(`<${TAG}`, `&lt;${TAG}`).replaceAll(`</${TAG}`, `&lt;/${TAG}`);
  return `<${TAG} depth="${block.depth}" threads="${block.threads.join(",")}">\n${text}\n</${TAG}>`;
}

export const renderChain = (blocks: readonly SummaryBlock[]): string =>
  blocks.map(renderBlock).join("\n\n");

/** Первое сообщение треда-продолжения. */
export function buildContinuationMessage(
  blocks: readonly SummaryBlock[],
  sourceThreadId: string,
): string {
  return continuationHeader(sourceThreadId) + renderChain(blocks);
}

/**
 * Цепочка из первого сообщения треда. `rest` — весь текст вне блоков: человек
 * мог отредактировать сообщение. null — вступление не наше или блоков нет,
 * тогда сообщение целиком считается обычной историей.
 */
export function parseContinuationMessage(
  message: string,
): { blocks: SummaryBlock[]; rest: string } | null {
  const source = /@thread:([\w-]+)\./.exec(message)?.[1];
  if (source === undefined || !message.startsWith(continuationHeader(source))) return null;
  const blocks: SummaryBlock[] = [];
  const outside: string[] = [];
  let end = continuationHeader(source).length;
  for (const match of message.matchAll(BLOCK_PATTERN)) {
    outside.push(message.slice(end, match.index));
    blocks.push({ depth: Number(match[1]), threads: match[2].split(","), text: match[3] });
    end = match.index + match[0].length;
  }
  if (blocks.length === 0) return null;
  outside.push(message.slice(end));
  const rest = outside.map((s) => s.trim()).filter((s) => s !== "");
  return { blocks, rest: rest.join("\n\n") };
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
 * null — цепочка в пределах доли или сливать нечего.
 */
export function planMerge(blocks: readonly SummaryBlock[], contextWindow: number): MergePlan | null {
  const sizes = blocks.map((b) => estimateTokens(renderBlock(b)));
  const total = sizes.reduce((a, b) => a + b, 0);
  const share = Math.floor((contextWindow * CHAIN_SHARE_PERCENT) / 100);
  if (total <= share) return null;
  const aim = Math.floor((share * CHAIN_AIM_PERCENT) / 100);
  const last = blocks.length - 1;
  for (let start = 1; start < last; ) {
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

/** Одно слияние: при обрезанном или не сократившемся ответе группа уменьшается. */
async function mergeGroup(
  blocks: readonly SummaryBlock[],
  plan: MergePlan,
  summarize: Summarize,
  signal: AbortSignal,
): Promise<SummaryBlock[]> {
  const size = (part: readonly SummaryBlock[]): number =>
    part.reduce((sum, b) => sum + estimateTokens(renderBlock(b)), 0);
  let count = plan.count;
  for (let attempt = 1; ; attempt++) {
    const group = blocks.slice(plan.start, plan.start + count);
    const untouched = [...blocks.slice(0, plan.start), ...blocks.slice(plan.start + count)];
    let failure: ExternalCompactError;
    try {
      const text = await summarize(buildMergePrompt(group, plan.aim - size(untouched)), signal);
      // Ответ, пришедший после срока, не принимаем: лимит общий для всех слияний.
      signal.throwIfAborted();
      const merged: SummaryBlock = {
        depth: group[0].depth + 1,
        threads: [...new Set(group.flatMap((b) => b.threads))],
        text,
      };
      if (size([merged]) < size(group)) {
        return [...blocks.slice(0, plan.start), merged, ...blocks.slice(plan.start + count)];
      }
      failure = new ExternalCompactError("invalid_response", "слияние не сократило цепочку");
    } catch (e) {
      if (!(e instanceof ExternalCompactError) || e.code !== "truncated") throw e;
      failure = e;
    }
    if (count === MIN_MERGE_BLOCKS || attempt === MERGE_ATTEMPTS) throw failure;
    // Последняя попытка — всегда пара: самый дешёвый вариант.
    count =
      attempt === MERGE_ATTEMPTS - 1
        ? MIN_MERGE_BLOCKS
        : Math.max(MIN_MERGE_BLOCKS, Math.floor(count / 2));
  }
}

/**
 * Сливает группы, пока цепочка не уложится в долю окна, не кончатся группы или
 * время. Слияние необязательно: при сбое остаётся последняя удачная цепочка.
 */
export async function mergeChain(
  blocks: readonly SummaryBlock[],
  opts: { contextWindow: number; summarize: Summarize; log: Log; timeoutMs?: number },
): Promise<SummaryBlock[]> {
  const signal = AbortSignal.timeout(opts.timeoutMs ?? MERGE_TIMEOUT_MS);
  let chain = [...blocks];
  for (let plan = planMerge(chain, opts.contextWindow); plan; plan = planMerge(chain, opts.contextWindow)) {
    try {
      const next = await mergeGroup(chain, plan, opts.summarize, signal);
      opts.log.info(`external-compact: слияние сводок, блоков было ${chain.length}, стало ${next.length}`);
      chain = next;
    } catch (e) {
      opts.log.warn(`external-compact: слияние сводок остановлено, цепочка сохранена: ${errMessage(e)}`);
      break;
    }
  }
  return chain;
}
