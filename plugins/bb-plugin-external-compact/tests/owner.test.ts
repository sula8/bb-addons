import { describe, expect, it } from "vitest";
import { buildContinuationMessage, parseContinuationMessage } from "../src/chain.js";
import { fitOwner, NO_OWNER_MESSAGES, renderOwner, type OwnerList } from "../src/owner.js";
import { estimateTokens } from "../src/tokens.js";

const BLOCKS = [{ depth: 0, threads: ["thr_a"], text: "СВОДКА" }];
const listOf = (texts: string[], thread = "thr_a"): OwnerList => ({
  ...NO_OWNER_MESSAGES,
  messages: texts.map((text) => ({ thread, text })),
});
const size = (owner: OwnerList) => estimateTokens(renderOwner(owner));
const texts = (owner: OwnerList) => owner.messages.map((m) => m.text);

describe("раздел в сообщении-продолжении", () => {
  it("читается обратно без потерь и стоит перед сводками", () => {
    const owner: OwnerList = { ...listOf(["задача\n\nс абзацем", "## заголовок"]), skipped: 3, skippedThreads: ["thr_x", "thr_y"] };
    const message = buildContinuationMessage(BLOCKS, "thr_a", owner);
    expect(parseContinuationMessage(message)).toEqual({ blocks: BLOCKS, owner, rest: "" });
    expect(message.indexOf("задача")).toBeLessThan(message.indexOf("СВОДКА"));
  });

  it("теги внутри сообщения не ломают разбор", () => {
    const quoted = buildContinuationMessage(BLOCKS, "thr_q", listOf(["чужое"]));
    const parsed = parseContinuationMessage(buildContinuationMessage(BLOCKS, "thr_a", listOf([quoted, "второе"])));
    expect(parsed?.blocks).toEqual(BLOCKS);
    expect(parsed?.owner.messages).toHaveLength(2);
    // Повторный перенос текст больше не меняет.
    const again = parseContinuationMessage(buildContinuationMessage(BLOCKS, "thr_a", parsed!.owner));
    expect(again).toEqual(parsed);
  });
});

describe("fitOwner", () => {
  it("помещается → без изменений, даже длинные", () => {
    const owner = listOf(["a".repeat(30_000), "коротко"]);
    expect(fitOwner(owner, 20_000)).toEqual(owner);
  });

  it("сначала сокращает длинные, короткие остаются целыми", () => {
    const owner = listOf(["задача", `НАЧАЛО${"я".repeat(60_000)}КОНЕЦ`, "порт строго 51877"]);
    const out = fitOwner(owner, 20_000);
    expect(size(out)).toBeLessThanOrEqual(20_000);
    expect(out.skipped).toBe(0);
    expect(texts(out)[0]).toBe("задача");
    expect(texts(out)[1]).toMatch(/^НАЧАЛО[^]*пропущено 44011 символов[^]*КОНЕЦ$/);
    expect(texts(out)[2]).toBe("порт строго 51877");
  });

  it("много коротких → первое и новые остаются, пропуски копятся между сжатиями", () => {
    const first = listOf(Array.from({ length: 300 }, (_, i) => `a${i}`), "thr_a");
    const one = fitOwner(first, 3_000);
    expect(size(one)).toBeLessThanOrEqual(3_000);
    expect(texts(one)[0]).toBe("a0");
    expect(texts(one).at(-1)).toBe("a299");
    expect(one.skipped + one.messages.length).toBe(300);
    expect(one.skippedThreads).toEqual(["thr_a"]);

    const more = listOf(Array.from({ length: 300 }, (_, i) => `b${i}`), "thr_b").messages;
    const two = fitOwner({ ...one, messages: [...one.messages, ...more] }, 3_000);
    expect(size(two)).toBeLessThanOrEqual(3_000);
    expect(texts(two)[0]).toBe("a0");
    expect(texts(two).at(-1)).toBe("b299");
    expect(two.skipped + two.messages.length).toBe(600);
    expect(two.skippedThreads).toEqual(["thr_a", "thr_b"]);
  });

  it("первое и последнее остаются при любом пределе", () => {
    expect(texts(fitOwner(listOf(["первое", "второе", "третье"]), 1))).toEqual(["первое", "третье"]);
    expect(texts(fitOwner(listOf(["одно"]), 1))).toEqual(["одно"]);
  });
});
