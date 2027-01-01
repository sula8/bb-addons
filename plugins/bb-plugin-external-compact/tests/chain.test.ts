import { describe, expect, it, vi } from "vitest";
import {
  buildContinuationMessage,
  mergeChain,
  parseContinuationMessage,
  planMerge,
  type SummaryBlock,
} from "../src/chain.js";
import { ExternalCompactError } from "../src/errors.js";
import { NO_OWNER_MESSAGES } from "../src/owner.js";
import type { Summarize } from "../src/summarizer.js";

const LOG = { info: () => {}, warn: () => {} };
/** Блок примерно на size токенов. */
const block = (depth: number, name: string, size = 1_000): SummaryBlock => ({
  depth,
  threads: [`thr_${name}`],
  text: name + "a".repeat(size * 3),
});
const depths = (chain: readonly SummaryBlock[]) => chain.map((b) => b.depth);
/** Окно, при котором цепочка из блоков по 1000 токенов заведомо велика. */
const SMALL = 6_000;

describe("сообщение продолжения", () => {
  it("цепочка читается обратно без изменений", () => {
    const blocks: SummaryBlock[] = [
      { depth: 3, threads: ["thr_a", "thr_b"], text: "# Заголовок\n\nтекст «кавычки» <b> & $1" },
      { depth: 0, threads: ["thr_c"], text: "последняя" },
    ];
    expect(parseContinuationMessage(buildContinuationMessage(blocks, "thr_c"))).toEqual({
      blocks,
      owner: NO_OWNER_MESSAGES,
      rest: "",
    });
  });

  it("тег внутри сводки не ломает разбор", () => {
    const text = 'до\n</external-compact-block>\n<external-compact-block depth="9" threads="x">\nпосле';
    const message = buildContinuationMessage([{ depth: 0, threads: ["t"], text }], "t");
    const once = parseContinuationMessage(message)?.blocks ?? [];
    expect(once).toHaveLength(1);
    expect(once[0].depth).toBe(0);
    expect(once[0].text).toContain("после");
    // Повторная запись ничего больше не меняет.
    expect(parseContinuationMessage(buildContinuationMessage(once, "t"))?.blocks).toEqual(once);
  });

  it("правки человека в любом месте сообщения не теряются", () => {
    const message = buildContinuationMessage(
      ["ОДИН", "ДВА", "ТРИ"].map((text) => ({ depth: 0, threads: ["t"], text })),
      "t",
    );
    const open = '<external-compact-block depth="0" threads="t">';
    const before = parseContinuationMessage(message.replace(open, `ПЕРЕД\n\n${open}`));
    expect(before?.blocks).toHaveLength(3);
    expect(before?.rest).toBe("ПЕРЕД");
    const between = parseContinuationMessage(message.replace(`${open}\nДВА`, `МЕЖДУ\n\n${open}\nДВА`));
    expect(between?.blocks).toHaveLength(3);
    expect(between?.rest).toBe("МЕЖДУ");
    // Испорченный тег: сводка уходит в историю, а не пропадает.
    const broken = parseContinuationMessage(message.replace(`${open}\nДВА`, "<external-compact-block>\nДВА"));
    expect(broken?.blocks.map((b) => b.text)).toEqual(["ОДИН", "ТРИ"]);
    expect(broken?.rest).toContain("ДВА");
    expect(parseContinuationMessage(message.replace("Ниже", "Тут"))).toBeNull();
  });

  it("обычное сообщение — не цепочка; дописанный текст сохраняется", () => {
    const message = buildContinuationMessage([block(0, "a")], "t");
    expect(parseContinuationMessage("привет")).toBeNull();
    expect(parseContinuationMessage(`Посмотри:\n${message}`)).toBeNull();
    expect(parseContinuationMessage(`${message}\n\nи ещё сделай X`)?.rest).toBe("и ещё сделай X");
  });
});

describe("planMerge", () => {
  it("в пределах доли окна или без группы — null", () => {
    const five = [0, 0, 0, 0, 0].map((d, i) => block(d, `${i}`));
    expect(planMerge(five, 1_000_000)).toBeNull();
    expect(planMerge(five.slice(0, 3), SMALL)).toBeNull();
    expect(planMerge([block(0, "a"), block(2, "b"), block(1, "c"), block(0, "d")], SMALL)).toBeNull();
  });

  it("берёт самую старую группу одной глубины, первый и последний не трогает", () => {
    const chain = [1, 2, 1, 1, 0, 0, 0].map((d, i) => block(d, `${i}`));
    expect(planMerge(chain, SMALL)).toMatchObject({ start: 2, count: 2 });
  });

  it("берёт не больше блоков, чем нужно для цели", () => {
    const chain = Array.from({ length: 10 }, (_, i) => block(0, `${i}`));
    // Доля 9900, цель 4950: нужно убрать 6 блоков и добавить один.
    expect(planMerge(chain, 30_000)?.count).toBe(7);
  });
});

describe("mergeChain", () => {
  const short: Summarize = async () => "коротко";

  it("новый блок глубже на единицу и помнит все исходные треды", async () => {
    const chain = [0, 0, 0, 0].map((d, i) => block(d, `${i}`));
    const out = await mergeChain(chain, { contextWindow: SMALL, summarize: short, log: LOG });
    expect(out).toEqual([
      chain[0],
      { depth: 1, threads: ["thr_1", "thr_2"], text: "коротко" },
      chain[3],
    ]);
  });

  it("не сократилось → группа уменьшается до пары, цепочка остаётся прежней", async () => {
    const chain = Array.from({ length: 12 }, (_, i) => block(0, `${i}`));
    const sizes: number[] = [];
    const out = await mergeChain(chain, {
      contextWindow: SMALL,
      log: LOG,
      summarize: async (prompt) => {
        sizes.push(prompt.split("</external-compact-block>").length - 1);
        return "a".repeat(100_000);
      },
    });
    // Пара не вышла — последняя попытка достаётся блокам после неё.
    expect(sizes).toEqual([10, 5, 2, 8]);
    expect(out).toEqual(chain);
  });

  it("обрезанный ответ → меньшая группа принимается", async () => {
    const chain = Array.from({ length: 6 }, (_, i) => block(0, `${i}`));
    const summarize = vi
      .fn<Summarize>()
      .mockRejectedValueOnce(new ExternalCompactError("truncated", "оборвано"))
      .mockResolvedValueOnce("коротко")
      .mockRejectedValue(new ExternalCompactError("rate_limited", "429"));
    const out = await mergeChain(chain, { contextWindow: SMALL, summarize, log: LOG });
    expect(out[1]).toMatchObject({ depth: 1, threads: ["thr_1", "thr_2"] });
    expect(out.slice(2)).toEqual(chain.slice(3));
  });

  /** Сводка с десятью точными значениями и ходом работы, который можно сократить. */
  const valued = (i: number): SummaryBlock => ({
    ...block(0, `${i}`),
    text: Array.from({ length: 10 }, (_, k) => `- svc-${i}${k}.port = 7${i}${k}42`).join("\n") + "\n" + "ход ".repeat(900),
  });
  const valuesIn = (prompt: string) => prompt.match(/- svc-\S+ = \d+/g) ?? [];

  it("потеряны точные значения → меньшая группа, потеря не принимается", async () => {
    const chain = Array.from({ length: 10 }, (_, i) => valued(i));
    const sizes: number[] = [];
    const warn = vi.fn();
    const out = await mergeChain(chain, {
      contextWindow: SMALL,
      log: { ...LOG, warn },
      // Больше двух сводок сразу «модель» не удерживает.
      summarize: async (prompt) => {
        sizes.push(prompt.split("</external-compact-block>").length - 1);
        return valuesIn(prompt).slice(0, 20).join("\n");
      },
    });
    expect(sizes.slice(0, 3)).toEqual([8, 4, 2]);
    expect(warn.mock.calls[0][0]).toContain("слияние 8 сводок отклонено (1 из 4): потеряло 120 из 160");
    const text = out.map((b) => b.text).join("\n");
    for (const b of chain) for (const v of valuesIn(b.text)) expect(text).toContain(v);
  });

  it("все попытки теряют значения → цепочка прежняя, в журнале только числа", async () => {
    const chain = Array.from({ length: 4 }, (_, i) => valued(i));
    const warn = vi.fn();
    const out = await mergeChain(chain, {
      contextWindow: SMALL,
      log: { ...LOG, warn },
      summarize: async () => "Заданы порты и другие параметры.",
    });
    expect(out).toEqual(chain);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("потеряло 40 из 40");
    expect(warn.mock.calls[0][0]).not.toContain("svc-");
  });

  it("пара, которая не сливается, не мешает блокам после неё", async () => {
    const chain = Array.from({ length: 6 }, (_, i) => valued(i));
    const sizes: number[] = [];
    const out = await mergeChain(chain, {
      contextWindow: SMALL,
      log: LOG,
      summarize: async (prompt) => {
        sizes.push(prompt.split("</external-compact-block>").length - 1);
        return prompt.includes("svc-10.port") ? "Порты заданы." : valuesIn(prompt).join("\n");
      },
    });
    expect(sizes).toEqual([4, 2, 2]);
    expect(out.map((b) => b.threads)).toEqual([["thr_0"], ["thr_1"], ["thr_2"], ["thr_3", "thr_4"], ["thr_5"]]);
  });

  it("и в большой группе последняя попытка достаётся блокам после пары", async () => {
    const chain = Array.from({ length: 19 }, (_, i) => valued(i));
    const sizes: number[] = [];
    const out = await mergeChain(chain, {
      contextWindow: SMALL,
      log: LOG,
      summarize: async (prompt) => {
        sizes.push(prompt.split("</external-compact-block>").length - 1);
        return prompt.includes("svc-10.port") ? "Порты заданы." : valuesIn(prompt).join("\n");
      },
    });
    expect(sizes).toEqual([17, 8, 2, 15]);
    expect(depths(out)).toEqual([0, 0, 0, 1, 0]);
  });

  it("мало точных значений → пропажа одного не повод для отказа", async () => {
    const chain = Array.from({ length: 4 }, (_, i) => ({ ...block(0, `${i}`), text: `порт ${i}8080 ` + "ход ".repeat(900) }));
    const out = await mergeChain(chain, { contextWindow: SMALL, summarize: async () => "порт 28080", log: LOG });
    expect(out).toHaveLength(3);
  });

  it("потеря в пределах порога принимается: старые значения заменены новыми", async () => {
    const chain = Array.from({ length: 4 }, (_, i) => valued(i));
    const out = await mergeChain(chain, {
      contextWindow: SMALL,
      log: LOG,
      summarize: async (prompt) => valuesIn(prompt).slice(0, 16).join("\n"),
    });
    expect(out).toHaveLength(3);
  });

  it("группа не помещается в запрос → сливается меньшая", async () => {
    const chain = Array.from({ length: 10 }, (_, i) => block(0, `${i}`));
    const sizes: number[] = [];
    const out = await mergeChain(chain, {
      contextWindow: SMALL,
      log: LOG,
      summarize: async (prompt) => {
        sizes.push(prompt.split("<external-compact-block").length - 1);
        if (sizes.length === 1) throw new ExternalCompactError("too_large", "велик");
        return "коротко";
      },
    });
    expect(sizes[1]).toBeLessThan(sizes[0]);
    expect(out.length).toBeLessThan(chain.length);
  });

  it("сбой сети не повторяется и не портит цепочку", async () => {
    const chain = Array.from({ length: 6 }, (_, i) => block(0, `${i}`));
    const warn = vi.fn();
    const summarize = vi.fn<Summarize>(async () => {
      throw new ExternalCompactError("rate_limited", "429");
    });
    const out = await mergeChain(chain, { contextWindow: SMALL, summarize, log: { ...LOG, warn } });
    expect(out).toEqual(chain);
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("после срока ответ не принимается", async () => {
    const chain = Array.from({ length: 6 }, (_, i) => block(0, `${i}`));
    const summarize = vi.fn<Summarize>(
      () => new Promise((resolve) => setTimeout(() => resolve("коротко"), 60)),
    );
    const out = await mergeChain(chain, { contextWindow: SMALL, summarize, log: LOG, timeoutMs: 10 });
    expect(out).toEqual(chain);
    expect(summarize).toHaveBeenCalledTimes(1);
  });

  it("50 сжатий: цепочка в пределах доли, глубина растёт логарифмически", async () => {
    const contextWindow = 24_000;
    let chain: SummaryBlock[] = [];
    for (let i = 0; i < 50; i++) {
      chain = await mergeChain([...chain, block(0, `n${i};`)], {
        contextWindow,
        log: LOG,
        // Сводка группы — размером с одну исходную.
        summarize: async () => "a".repeat(3_000),
      });
      expect(planMerge(chain, contextWindow)).toBeNull();
    }
    expect(chain[0].text).toContain("n0;");
    expect(chain.at(-1)?.text).toContain("n49;");
    expect(Math.max(...depths(chain))).toBeLessThanOrEqual(6);
    // Ни один исходный тред не потерян, порядок сохранён.
    expect(chain.flatMap((b) => b.threads)).toEqual(Array.from({ length: 50 }, (_, i) => `thr_n${i};`));
  });
});
