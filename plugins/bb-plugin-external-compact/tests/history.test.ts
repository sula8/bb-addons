import { describe, expect, it } from "vitest";
import { buildContinuationMessage } from "../src/chain.js";
import { MAX_TOOL_TEXT_CHARS, readHistory, type HistoryEvent } from "../src/history.js";
import { elideMiddle, estimateTokens, splitByTokens } from "../src/tokens.js";

const request = (text: string, extra: object = {}): HistoryEvent => ({
  type: "client/turn/requested",
  data: { initiator: "user", input: [{ type: "text", text }], ...extra },
});
const item = (data: object): HistoryEvent => ({ type: "item/completed", data: { item: { id: "i", ...data } } });
const cleared: HistoryEvent = { type: "thread/context/cleared", data: {} };
const chainMessage = buildContinuationMessage([{ depth: 1, threads: ["thr_0"], text: "СВОДКА" }], "thr_0");

describe("readHistory", () => {
  it("собирает сообщения, команды, правки и сбои по порядку", () => {
    const { blocks, entries } = readHistory([
      request("сделай X"),
      item({ type: "reasoning", content: ["тайные мысли"] }),
      item({ type: "commandExecution", command: "npm test", status: "failed", exitCode: 1, aggregatedOutput: "1 failed" }),
      item({ type: "fileChange", status: "completed", changes: [{ path: "a.ts", kind: "update", diff: "+строка" }] }),
      item({ type: "toolCall", tool: "search", arguments: { q: "запрос" }, result: "ответ", presentation: { label: "вид" } }),
      item({ type: "agentMessage", text: "готово" }),
      { type: "turn/completed", data: { status: "completed" } },
      { type: "turn/completed", data: { status: "failed", error: { message: "лимит" } } },
    ]);
    expect(blocks).toEqual([]);
    expect(entries).toEqual([
      "## Пользователь\n\nсделай X",
      "## Команда (failed, код 1)\n\nnpm test\n\n1 failed",
      "## Изменение файлов (completed)\n\nupdate a.ts\n+строка",
      '## Действие toolCall\n\n{"tool":"search","arguments":{"q":"запрос"},"result":"ответ"}',
      "## Агент\n\nготово",
      "## Ход не завершён (failed)\n\nлимит",
    ]);
  });

  it("различает отправителей, показывает вложения, пропускает /compact", () => {
    const { entries } = readHistory([
      request("от агента", { initiator: "agent", senderThreadId: "thr_x" }),
      request("от bb", { initiator: "system" }),
      request("/compact"),
      { type: "client/turn/requested", data: { initiator: "user", input: [{ type: "localImage", path: "/a.png" }] } },
    ]);
    expect(entries).toEqual([
      "## Сообщение от агента thr_x\n\nот агента",
      "## Системное сообщение\n\nот bb",
      "## Пользователь\n\n[вложение localImage: /a.png]",
    ]);
  });

  it("шаги субагента и копии сообщений не дублируются", () => {
    const { entries } = readHistory([
      item({ type: "agentMessage", text: "внутри", parentToolCallId: "p" }),
      item({ type: "userMessage", clientRequestId: "creq", content: [{ type: "text", text: "копия" }] }),
      item({ type: "userMessage", content: [{ type: "text", text: "от провайдера" }] }),
    ]);
    expect(entries).toEqual(["## Сообщение от провайдера\n\nот провайдера"]);
  });

  it("длинный вывод сокращается с отметкой, сообщения — никогда", () => {
    const long = "x".repeat(MAX_TOOL_TEXT_CHARS * 3);
    const { entries } = readHistory([
      item({ type: "commandExecution", command: "c", status: "completed", aggregatedOutput: long }),
      item({ type: "agentMessage", text: long }),
    ]);
    expect(entries[0]).toContain(`пропущено ${MAX_TOOL_TEXT_CHARS * 2} символов`);
    expect(entries[1]).toContain(long);
  });

  it("в продолжении цепочка отделяется от новой истории", () => {
    const { blocks, entries } = readHistory([request(chainMessage), item({ type: "agentMessage", text: "новое" })]);
    expect(blocks).toEqual([{ depth: 1, threads: ["thr_0"], text: "СВОДКА" }]);
    expect(entries).toEqual(["## Агент\n\nновое"]);
  });

  it("после очистки контекста ни сводки, ни прежние сообщения не берутся", () => {
    const { blocks, entries } = readHistory([request(chainMessage), request("старое"), cleared, request("новое")]);
    expect(blocks).toEqual([]);
    expect(entries).toEqual(["## Пользователь\n\nновое"]);
  });
});

describe("tokens", () => {
  it("оценивает с запасом", () => {
    expect(estimateTokens("abcdef")).toBe(2);
    expect(estimateTokens("привет")).toBe(6);
  });
  it("splitByTokens делит без потерь, в пределах лимита и не режет суррогатные пары", () => {
    for (const text of ["строка\n".repeat(50), "a".repeat(1_000), "😀".repeat(101), ""]) {
      const parts = splitByTokens(text, 25);
      expect(parts.join("")).toBe(text);
      for (const p of parts) {
        expect(estimateTokens(p)).toBeLessThanOrEqual(25);
        expect(() => encodeURIComponent(p)).not.toThrow();
      }
    }
  });
  it("elideMiddle сохраняет начало и конец", () => {
    expect(elideMiddle("короткий", 100)).toBe("короткий");
    expect(elideMiddle("AAAA" + "b".repeat(50) + "CCCC", 8)).toBe("AAAA\n[… пропущено 50 символов …]\nCCCC");
  });
});
