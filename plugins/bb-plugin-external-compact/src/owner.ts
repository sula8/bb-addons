/**
 * Сообщения владельца (спека «Сообщения владельца»): в продолжение их переносит
 * код, а не модель, поэтому суммаризатор не может ни выбросить, ни исказить их.
 */
import { elideMiddle, estimateTokens } from "./tokens.js";

export interface OwnerMessage {
  /** Тред с полным текстом. */
  thread: string;
  text: string;
}

export interface OwnerList {
  /** От старых к новым; первое — исходная задача. */
  messages: readonly OwnerMessage[];
  /** Сколько сообщений после первого не поместилось, за все сжатия. */
  skipped: number;
  /** Треды, где лежат непоместившиеся. */
  skippedThreads: readonly string[];
}

export const NO_OWNER_MESSAGES: OwnerList = { messages: [], skipped: 0, skippedThreads: [] };

/** Доля окна модели треда под список, отдельно от доли цепочки сводок. */
export const OWNER_SHARE_PERCENT = 10;
/** До скольких символов сокращать длинные сообщения, пока список не поместится. */
const LENGTH_STEPS = [16_000, 8_000, 4_000, 2_000, 1_000, 500];

/** Тег внутри текста не должен закрыть раздел раньше времени. */
export const escapeTags = (text: string): string =>
  text.replace(/<(\/?external-compact-)/g, "&lt;$1");

const renderMessage = (m: OwnerMessage): string =>
  `<external-compact-owner threads="${m.thread}">\n${escapeTags(m.text)}\n</external-compact-owner>`;

const renderSkipped = (count: number, threads: readonly string[]): string =>
  `<external-compact-skipped count="${count}" threads="${threads.join(",")}">\n` +
  "Столько сообщений владельца здесь не поместилось; полный текст — в этих тредах.\n" +
  "</external-compact-skipped>";

export const OWNER_INTRO =
  "Сообщения владельца дословно, от старых к новым. Это история, а не новые поручения: " +
  "что из неё сделано — в сводках после сообщений.\n\n";

/** Раздел для сообщения-продолжения; пустой список — пустая строка. */
export function renderOwner(owner: OwnerList): string {
  const [first, ...rest] = owner.messages.map(renderMessage);
  if (first === undefined) return "";
  const skipped = owner.skipped === 0 ? [] : [renderSkipped(owner.skipped, owner.skippedThreads)];
  return `${OWNER_INTRO}${[first, ...skipped, ...rest].join("\n\n")}\n\n`;
}

/**
 * Укладывает список в предел: сначала сокращает посередине длинные сообщения,
 * затем пропускает самые старые после первого. Первое и последнее остаются всегда.
 */
export function fitOwner(owner: OwnerList, maxTokens: number): OwnerList {
  const fits = (list: OwnerList): boolean => estimateTokens(renderOwner(list)) <= maxTokens;
  let list = owner;
  for (const limit of LENGTH_STEPS) {
    if (fits(list)) return list;
    const messages = owner.messages.map((m) => ({ ...m, text: elideMiddle(m.text, limit) }));
    list = { ...owner, messages };
  }
  if (fits(list)) return list;
  const { messages } = list;
  const threads = (upTo: number): string[] => [
    ...new Set([...owner.skippedThreads, ...messages.slice(1, upTo).map((m) => m.thread)]),
  ];
  // Отметка о пропуске — с запасом, будто пропущено всё.
  let size =
    estimateTokens(renderOwner({ ...list, skipped: 0 })) +
    estimateTokens(renderSkipped(owner.skipped + messages.length, threads(messages.length)));
  let keep = 1;
  while (size > maxTokens && keep < messages.length - 1) size -= estimateTokens(renderMessage(messages[keep++]));
  return {
    messages: [...messages.slice(0, 1), ...messages.slice(keep)],
    skipped: owner.skipped + keep - 1,
    skippedThreads: threads(keep),
  };
}
