import { describe, expect, it, vi } from "vitest";
import { buildContinuationMessage, parseContinuationMessage, type SummaryBlock } from "../src/chain.js";
import { ExternalCompactError } from "../src/errors.js";
import {
  buildSummaryPrompt,
  compactThread,
  continuationSpawnArgs,
  continuationTargetFrom,
  foldHistory,
  MAX_ENTRY_TOKENS,
  MAX_HISTORY_TOKENS,
  MAX_REFERENCE_TOKENS,
  MAX_REQUEST_TOKENS,
  type CompactThreadDeps,
} from "../src/external-compact.js";
import type { HistoryEvent } from "../src/history.js";
import { estimateTokens } from "../src/tokens.js";

const SILENT_LOG = { info: () => {}, warn: () => {} };

const userMessage = (text: string): HistoryEvent => ({
  type: "client/turn/requested",
  data: { initiator: "user", input: [{ type: "text", text }] },
});
const agentMessage = (text: string): HistoryEvent => ({
  type: "item/completed",
  data: { item: { type: "agentMessage", id: "i", text } },
});

function makeDeps(overrides: Partial<CompactThreadDeps> = {}): CompactThreadDeps {
  return {
    hasKeys: async () => true,
    getAutoArchive: async () => false,
    getThread: async () => ({
      projectId: "proj_test",
      environmentId: "env_test",
      providerId: "provider-test",
      model: "model-test",
      reasoningLevel: null,
      title: "source thread",
    }),
    getContextWindow: async () => 200_000,
    listEvents: async () => [userMessage("задача"), agentMessage("готово")],
    summarize: async () => "summary text",
    spawnContinuation: async () => "thr_new0000001",
    archiveSource: async () => {},
    log: SILENT_LOG,
    ...overrides,
  };
}

describe("buildSummaryPrompt", () => {
  it("держит обязательные секции спеки", () => {
    const p = buildSummaryPrompt([], "ИСТОРИЯ").toLowerCase();
    for (const part of ["цели", "решени", "репозитор", "открытые задачи", "инструкции", "история"]) {
      expect(p).toContain(part);
    }
    expect(p).not.toContain("более ранние сводки");
  });
});

describe("foldHistory", () => {
  const old: SummaryBlock = { depth: 2, threads: ["thr_0"], text: "СТАРАЯ" };

  it("добавляет блок глубины 0, прежние не меняет и даёт только для справки", async () => {
    const summarize = vi.fn(async (_prompt: string) => "НОВАЯ");
    const out = await foldHistory({ blocks: [old], entries: ["запись 1", "запись 2"] }, "thr_1", summarize);
    expect(out).toEqual([old, { depth: 0, threads: ["thr_1"], text: "НОВАЯ" }]);
    expect(summarize).toHaveBeenCalledTimes(1);
    const prompt = summarize.mock.calls[0][0];
    expect(prompt.indexOf("только для справки")).toBeLessThan(prompt.indexOf("СТАРАЯ"));
    expect(prompt.indexOf("СТАРАЯ")).toBeLessThan(prompt.indexOf("запись 1"));
  });

  it("после истории: сначала перенести всё новое, потом не повторять прежнее", () => {
    const prompt = buildSummaryPrompt([old], "запись 1");
    const keep = prompt.indexOf("не пропуская ни одного");
    expect(keep).toBeGreaterThan(prompt.indexOf("запись 1"));
    expect(prompt.indexOf("Не переписывай")).toBeGreaterThan(keep);
    expect(buildSummaryPrompt([], "запись 1")).not.toContain("# Что войдёт в сводку");
  });

  it("большая история: каждый запрос в пределах, ничего не потеряно, сводки не пересказываются", async () => {
    const entries = Array.from({ length: 23 }, (_, i) => `<${i}>` + "я".repeat(MAX_ENTRY_TOKENS - 50));
    const prompts: string[] = [];
    const out = await foldHistory({ blocks: [], entries }, "thr_1", async (p) => {
      prompts.push(p);
      return `S${prompts.length}`;
    });
    expect(prompts.length).toBeGreaterThan(2);
    for (const p of prompts) expect(estimateTokens(p)).toBeLessThanOrEqual(MAX_REQUEST_TOKENS + 100);
    for (let i = 0; i < entries.length; i++) {
      expect(prompts.filter((p) => p.includes(`<${i}>`))).toHaveLength(1);
    }
    expect(out.map((b) => b.text)).toEqual(prompts.map((_, i) => `S${i + 1}`));
    expect(out.every((b) => b.depth === 0)).toBe(true);
  });

  it("запись больше запроса делится без потерь", async () => {
    const giant = "§".repeat(MAX_REQUEST_TOKENS + 5_000);
    let seen = 0;
    await foldHistory({ blocks: [], entries: [giant] }, "thr_1", async (p) => {
      seen += p.split("§").length - 1;
      return "S";
    });
    expect(seen).toBe(giant.length);
  });

  it("справочная часть ограничена и берёт самые новые сводки", async () => {
    const big = (name: string): SummaryBlock => ({
      depth: 0,
      threads: ["t"],
      text: name + "ю".repeat(MAX_REFERENCE_TOKENS * 0.6),
    });
    let prompt = "";
    await foldHistory({ blocks: [big("ПЕРВАЯ"), big("ВТОРАЯ")], entries: ["e"] }, "thr_1", async (p) => {
      prompt = p;
      return "S";
    });
    expect(prompt).toContain("ВТОРАЯ");
    expect(prompt).not.toContain("ПЕРВАЯ");
  });

  it("сверх предела → too_large без единого запроса", async () => {
    const summarize = vi.fn(async () => "S");
    const entry = "a".repeat(3 * MAX_REQUEST_TOKENS);
    const entries = Array.from({ length: MAX_HISTORY_TOKENS / MAX_REQUEST_TOKENS + 1 }, () => entry);
    await expect(foldHistory({ blocks: [], entries }, "t", summarize)).rejects.toMatchObject({
      code: "too_large",
    });
    expect(summarize).not.toHaveBeenCalled();
  });
});

describe("compactThread", () => {
  it("история → сводка → новый тред с цепочкой", async () => {
    const spawn = vi.fn<CompactThreadDeps["spawnContinuation"]>(async () => "thr_new000001");
    const res = await compactThread(makeDeps({ spawnContinuation: spawn }), { threadId: "thr_src000001" });
    expect(res).toEqual({ ok: true, newThreadId: "thr_new000001" });
    const [target, prompt] = spawn.mock.calls[0];
    expect(target).toMatchObject({ environmentId: "env_test", title: "[compact] source thread" });
    expect(prompt).toContain("@thread:thr_src000001");
    expect(parseContinuationMessage(prompt)?.blocks).toEqual([
      { depth: 0, threads: ["thr_src000001"], text: "summary text" },
    ]);
  });

  it("десять сжатий подряд: прежняя история не пересылается, сводки остаются дословно", async () => {
    let first = userMessage("исходная задача");
    for (let round = 1; round <= 10; round++) {
      const prompts: string[] = [];
      let message = "";
      const res = await compactThread(
        makeDeps({
          listEvents: async () => [first, agentMessage(`работа-${round};`)],
          summarize: async (p) => {
            prompts.push(p);
            return `сводка-${round};`;
          },
          spawnContinuation: async (_t, prompt) => {
            message = prompt;
            return `thr_${round + 1}`;
          },
        }),
        { threadId: `thr_${round}` },
      );
      expect(res.ok).toBe(true);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain(`работа-${round};`);
      if (round > 1) expect(prompts[0]).not.toContain(`работа-${round - 1};`);
      const blocks = parseContinuationMessage(message)?.blocks ?? [];
      expect(blocks.map((b) => b.text)).toEqual(
        Array.from({ length: round }, (_, i) => `сводка-${i + 1};`),
      );
      first = userMessage(message);
    }
  });

  it("цепочка сливается по окну модели треда", async () => {
    const blocks = Array.from({ length: 5 }, (_, i) => ({
      depth: 0,
      threads: [`thr_${i}`],
      text: `${i}`.repeat(3_000),
    }));
    let message = "";
    const run = (contextWindow: number) =>
      compactThread(
        makeDeps({
          getContextWindow: async () => contextWindow,
          listEvents: async () => [userMessage(buildContinuationMessage(blocks, "thr_4")), agentMessage("ещё")],
          summarize: async () => "коротко",
          spawnContinuation: async (_t, prompt) => {
            message = prompt;
            return "thr_n";
          },
        }),
        { threadId: "thr_5" },
      );
    await run(1_000_000);
    expect(parseContinuationMessage(message)?.blocks).toHaveLength(6);
    await run(10_000);
    const merged = parseContinuationMessage(message)?.blocks ?? [];
    expect(merged.length).toBeLessThan(6);
    expect(merged[0]).toEqual(blocks[0]);
    expect(merged.at(-1)).toEqual({ depth: 0, threads: ["thr_5"], text: "коротко" });
  });

  it("заголовок не накапливает префикс", async () => {
    const spawn = vi.fn<CompactThreadDeps["spawnContinuation"]>(async () => "thr_n");
    const source = continuationTargetFrom({ projectId: "p", title: "[compact] задача" }, null);
    await compactThread(makeDeps({ getThread: async () => source, spawnContinuation: spawn }), {
      threadId: "thr_1",
    });
    expect(spawn.mock.calls[0][0].title).toBe("[compact] задача");
  });

  it.each<[string, Partial<CompactThreadDeps>]>([
    ["no_keys", { hasKeys: async () => false }],
    ["thread_not_found", { getThread: async () => null }],
    ["nothing_to_compact", { listEvents: async () => [] }],
    [
      "nothing_to_compact",
      {
        listEvents: async () => [
          userMessage(buildContinuationMessage([{ depth: 0, threads: ["t"], text: "S" }], "t")),
        ],
      },
    ],
    [
      "history_unavailable",
      {
        listEvents: async () => {
          throw new Error("boom");
        },
      },
    ],
  ])("%s → отказ без запроса к Gemini и нового треда", async (code, overrides) => {
    const summarize = vi.fn(async () => "S");
    const spawnContinuation = vi.fn(async () => "thr_n");
    const res = await compactThread(makeDeps({ summarize, spawnContinuation, ...overrides }), {
      threadId: "thr_1",
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(new RegExp(`^${code}: `));
    expect(summarize).not.toHaveBeenCalled();
    expect(spawnContinuation).not.toHaveBeenCalled();
  });

  it("обрезанная сводка → truncated, продолжение не создаётся", async () => {
    const spawnContinuation = vi.fn(async () => "thr_n");
    const res = await compactThread(
      makeDeps({
        spawnContinuation,
        summarize: async () => {
          throw new ExternalCompactError("truncated", "оборвано");
        },
      }),
      { threadId: "thr_1" },
    );
    expect(res).toEqual({ ok: false, error: "truncated: оборвано" });
    expect(spawnContinuation).not.toHaveBeenCalled();
  });

  it("autoArchiveSource=on → исходный архивируется; падение архивации не валит результат", async () => {
    const archiveSource = vi.fn(async (_id: string) => {});
    const on = { getAutoArchive: async () => true };
    expect((await compactThread(makeDeps({ ...on, archiveSource }), { threadId: "thr_3" })).ok).toBe(true);
    expect(archiveSource).toHaveBeenCalledWith("thr_3");
    archiveSource.mockRejectedValueOnce(new Error("archive boom"));
    expect((await compactThread(makeDeps({ ...on, archiveSource }), { threadId: "thr_4" })).ok).toBe(true);
  });
});

// provider-devin §11.1 «Продолжение треда в external-compact» и §11.4.
describe("продолжение переносит провайдера, модель и reasoning", () => {
  const SOURCE_THREAD = {
    projectId: "proj_src",
    environmentId: "env_src",
    title: "исполнитель",
  };

  async function runWith(
    providerId: string,
    defaults: { model?: string | null; reasoningLevel?: string | null } | null,
  ) {
    const calls: string[] = [];
    const spawned: ReturnType<typeof continuationSpawnArgs>[] = [];
    const deps = makeDeps({
      getAutoArchive: async () => true,
      getThread: async () => continuationTargetFrom({ ...SOURCE_THREAD, providerId }, defaults),
      listEvents: async () => {
        calls.push("listEvents");
        return [userMessage("задача")];
      },
      summarize: async () => {
        calls.push("summarize");
        return "S";
      },
      spawnContinuation: async (target, prompt) => {
        calls.push("spawn");
        spawned.push(continuationSpawnArgs(target, prompt));
        return "thread-new-438";
      },
      archiveSource: async () => {
        calls.push("archive");
      },
    });
    const res = await compactThread(deps, { threadId: "thread-src-438" });
    return { res, calls, spawned };
  }

  it("acp-devin swe-2-1-medium / max → threads.spawn с той же парой", async () => {
    const { res, spawned } = await runWith("acp-devin", { model: "swe-2-1-medium", reasoningLevel: "max" });
    expect(res.ok).toBe(true);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toMatchObject({
      projectId: "proj_src",
      providerId: "acp-devin",
      model: "swe-2-1-medium",
      reasoningLevel: "max",
      environment: { type: "reuse", environmentId: "env_src" },
    });
  });

  it("другой провайдер с известным reasoning переносит его, с null — поле не передаёт", async () => {
    const known = await runWith("claude-code", { model: "claude-opus-5-5", reasoningLevel: "high" });
    expect(known.spawned[0]).toMatchObject({ providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" });
    const unknown = await runWith("claude-code", { model: "claude-opus-5-5", reasoningLevel: null });
    expect(unknown.res.ok).toBe(true);
    expect(unknown.spawned[0]).not.toHaveProperty("reasoningLevel");
    const noDefaults = await runWith("codex", null);
    expect(noDefaults.res.ok).toBe(true);
    expect(noDefaults.spawned[0]).not.toHaveProperty("reasoningLevel");
    expect(noDefaults.spawned[0]).not.toHaveProperty("model");
  });

  for (const [name, defaults] of [
    ["defaultExecutionOptions = null", null],
    ["без reasoningLevel", { model: "swe-2-1-medium" }],
    ["reasoningLevel = null", { model: "swe-2-1-medium", reasoningLevel: null }],
    ["без модели", { reasoningLevel: "max" }],
  ] as const) {
    it(`acp-devin, ${name} → spawn_failed до чтения истории, Gemini, spawn и архивации`, async () => {
      const { res, calls } = await runWith("acp-devin", defaults);
      expect(res.ok).toBe(false);
      expect(res.error).toBe(
        "spawn_failed: у исходного Devin-треда неизвестны модель или reasoning — продолжение на default каталога не создаётся",
      );
      expect(calls).toEqual([]);
    });
  }

  it("значение max плагин не подставляет: acp-devin с high переносится как есть", async () => {
    const { res, spawned } = await runWith("acp-devin", { model: "swe-2-1-medium", reasoningLevel: "high" });
    expect(res.ok).toBe(true);
    expect(spawned[0]).toMatchObject({ model: "swe-2-1-medium", reasoningLevel: "high" });
  });
});
