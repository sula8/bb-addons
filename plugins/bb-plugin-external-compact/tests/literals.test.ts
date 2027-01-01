import { describe, expect, it } from "vitest";
import { countLostLiterals, exactLiterals } from "../src/literals.js";

describe("exactLiterals", () => {
  it("берёт пути, имена, числа, хеши и адреса, знаки по краям не мешают", () => {
    const text =
      "Правка в `src/chain.ts`, порт 51877. Коммит (7d6dfdf); billing-030.shard_key=924729, https://a.example/v1.";
    expect([...exactLiterals(text)]).toEqual([
      "src/chain.ts",
      "51877",
      "7d6dfdf",
      "billing-030.shard_key",
      "924729",
      "https://a.example/v1",
    ]);
  });

  it("обычные слова, короткие числа и вставленные данные не считает", () => {
    expect(exactLiterals(`просто текст and plain words 12 ... ${"a1".repeat(500)}`).size).toBe(0);
  });

  it("длинные ряды знаков не замедляют разбор", () => {
    const started = Date.now();
    exactLiterals("@-./".repeat(250_000));
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe("countLostLiterals", () => {
  it("считает пропавшие; другое оформление — не потеря", () => {
    expect(countLostLiterals("port = 51877, src/a.ts, 48213", "| port | `51877` | src/a.ts:12 |")).toEqual({
      lost: 1,
      total: 3,
    });
  });
  it("ID тредов самого блока потерей не считаются", () => {
    expect(countLostLiterals("из сводки thr_az2m7: 51877", "51877", ["thr_az2m7"])).toEqual({ lost: 0, total: 1 });
  });
  it("без точных значений терять нечего", () => {
    expect(countLostLiterals("только слова", "слова")).toEqual({ lost: 0, total: 0 });
  });
});
