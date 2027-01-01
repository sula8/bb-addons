/**
 * История треда из журнала событий bb: прежняя цепочка сводок и новая часть,
 * которую ещё предстоит сжать (спека docs/specs/external-compact.md, «Поток»).
 */
import { parseContinuationMessage, type SummaryBlock } from "./chain.js";
import { NO_OWNER_MESSAGES, type OwnerList, type OwnerMessage } from "./owner.js";
import { elideMiddle } from "./tokens.js";

/** Типы событий, из которых собирается история. */
export const HISTORY_EVENT_TYPES = [
  "client/turn/requested",
  "item/completed",
  "turn/completed",
  "thread/context/cleared",
] as const;

/** Вывод инструментов длиннее этого сокращается посередине с отметкой о пропуске. */
export const MAX_TOOL_TEXT_CHARS = 4_000;

export interface HistoryEvent {
  type: string;
  data: unknown;
}

export interface ThreadHistory {
  /** Сводки прежних сжатий, от старых к новым. */
  blocks: SummaryBlock[];
  /** Сообщения владельца: из прежних сжатий и новые. */
  owner: OwnerList;
  /** Записи новой части истории по порядку, включая новые сообщения владельца. */
  entries: string[];
}

type Fields = Record<string, unknown>;
const fields = (v: unknown): Fields =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Fields) : {};
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const tool = (v: unknown): string => elideMiddle(str(v), MAX_TOOL_TEXT_CHARS);
const section = (title: string, ...body: string[]): string =>
  [`## ${title}`, ...body.filter((s) => s.trim() !== "")].join("\n\n");

/** Текст сообщения; вложения — ссылками, их содержимого в журнале нет. */
function contentText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      const p = fields(part);
      if (p.type === "text") return str(p.text);
      return `[вложение ${str(p.type)}: ${str(p.path) || str(p.name) || "без имени"}]`;
    })
    .join("\n")
    .trim();
}

const isOwner = (data: Fields): boolean => data.initiator !== "agent" && data.initiator !== "system";

function requestTitle(data: Fields): string {
  if (isOwner(data)) return "Пользователь";
  if (data.initiator === "system") return "Системное сообщение";
  return `Сообщение от агента ${str(data.senderThreadId)}`.trim();
}

/** Текст запроса; пусто, если это команда сжатия. */
function requestText(data: Fields): string {
  const text = contentText(data.input);
  return text === "/compact" ? "" : text;
}

function renderItem(item: Fields): string | null {
  switch (item.type) {
    case "agentMessage":
      return str(item.text).trim() === "" ? null : section("Агент", str(item.text));
    case "plan":
      return section("План агента", str(item.text));
    case "userMessage": {
      // С clientRequestId это копия client/turn/requested.
      const text = item.clientRequestId === undefined ? contentText(item.content) : "";
      return text === "" ? null : section("Сообщение от провайдера", text);
    }
    case "commandExecution": {
      const code = typeof item.exitCode === "number" ? `, код ${item.exitCode}` : "";
      return section(`Команда (${str(item.status)}${code})`, tool(item.command), tool(item.aggregatedOutput));
    }
    case "fileChange": {
      const changes = (Array.isArray(item.changes) ? item.changes : []).map(fields);
      return section(
        `Изменение файлов (${str(item.status)})`,
        ...changes.map((c) =>
          [`${str(c.kind)} ${str(c.path)}${c.movePath ? ` → ${str(c.movePath)}` : ""}`, tool(c.diff)].join("\n"),
        ),
        str(item.error),
      );
    }
    case "reasoning":
    case "contextCompaction":
      return null;
    default: {
      const { type, id: _id, presentation: _view, ...rest } = item;
      const json = JSON.stringify(rest, (_key, value: unknown) =>
        value === null ? undefined : typeof value === "string" ? tool(value) : value,
      );
      return section(`Действие ${str(type)}`, elideMiddle(json, 2 * MAX_TOOL_TEXT_CHARS));
    }
  }
}

function renderEvent(event: HistoryEvent): string | null {
  const data = fields(event.data);
  if (event.type === "client/turn/requested") {
    const text = requestText(data);
    return text === "" ? null : section(requestTitle(data), text);
  }
  if (event.type === "turn/completed") {
    if (data.status === "completed") return null;
    return section(`Ход не завершён (${str(data.status)})`, str(fields(data.error).message));
  }
  if (event.type === "item/completed") {
    const item = fields(data.item);
    // Шаги субагента сведены в результате его вызова.
    return item.parentToolCallId === undefined ? renderItem(item) : null;
  }
  return null;
}

export function readHistory(events: readonly HistoryEvent[], threadId: string): ThreadHistory {
  // После очистки контекста агент не видит ни прежних сообщений, ни сводок.
  const cleared = events.map((e) => e.type).lastIndexOf("thread/context/cleared");
  let active = events.slice(cleared + 1);
  let blocks: SummaryBlock[] = [];
  let earlier: OwnerList = NO_OWNER_MESSAGES;
  const said: OwnerMessage[] = [];
  const entries: string[] = [];
  if (cleared === -1) {
    const first = active.findIndex((e) => e.type === "client/turn/requested");
    const chain =
      first === -1 ? null : parseContinuationMessage(contentText(fields(active[first].data).input));
    if (chain !== null) {
      blocks = chain.blocks;
      earlier = chain.owner;
      if (chain.rest !== "") {
        entries.push(section("Пользователь", chain.rest));
        said.push({ thread: threadId, text: chain.rest });
      }
      active = active.slice(first + 1);
    }
  }
  for (const event of active) {
    const entry = renderEvent(event);
    if (entry === null) continue;
    entries.push(entry);
    const data = fields(event.data);
    if (event.type === "client/turn/requested" && isOwner(data)) {
      said.push({ thread: threadId, text: requestText(data) });
    }
  }
  return { blocks, owner: { ...earlier, messages: [...earlier.messages, ...said] }, entries };
}
