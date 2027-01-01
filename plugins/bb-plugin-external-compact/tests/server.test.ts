import { afterEach, expect, it, vi } from "vitest";
import { parseContinuationMessage } from "../src/chain.js";
import { SUMMARIZER_MODEL } from "../src/contract.js";

const pool = vi.hoisted(() => ({ keys: vi.fn(() => ["key-SECRET"]), record: vi.fn() }));
vi.mock("@bb-addons/voice-keys", () => ({
  poolFor: () => pool,
  migrateFile: () => {},
  classify: (status: number) => `status-${status}`,
}));
const { default: plugin } = await import("../server.js");

afterEach(() => vi.unstubAllGlobals());

const ROWS = Array.from({ length: 7 }, (_, i) => ({
  seq: (i + 1) * 10,
  type: i === 0 ? "client/turn/requested" : "item/completed",
  data:
    i === 0
      ? { initiator: "user", input: [{ type: "text", text: "задача" }] }
      : { item: { type: "agentMessage", id: `i${i}`, text: `шаг-${i};` } },
}));

interface Cli {
  run(argv: string[], ctx: object): Promise<{ exitCode: number; stderr?: string }>;
}
type Rpc = Record<string, (input: object) => Promise<unknown>>;

/** Минимальный хост: только то, что плагин берёт у bb. */
async function setup() {
  const spawn = vi.fn(async (_args: { prompt?: string }) => ({ id: "thr_next" }));
  const logs: string[] = [];
  const registered: { rpc?: Rpc; cli?: Cli } = {};
  const bb = {
    settings: { define: () => ({ get: async () => ({}) }) },
    log: { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m) },
    rpc: { register: (_contract: unknown, rpc: Rpc) => (registered.rpc = rpc) },
    cli: { register: (cli: Cli) => (registered.cli = cli) },
    sdk: {
      threads: {
        get: async () => ({ projectId: "proj", environmentId: "env", providerId: "codex", title: "T" }),
        defaultExecutionOptions: async () => ({ model: "m", reasoningLevel: "high" }),
        context: async () => ({ usage: { modelContextWindow: 400_000 } }),
        spawn,
        events: {
          // Сервер вправе отдать страницу короче запрошенной.
          list: async ({ afterSeq, limit }: { afterSeq?: string; limit: string }) => {
            if (Number(limit) > 100) throw new Error("limit cannot exceed 100 events per request");
            return ROWS.filter((r) => r.seq > Number(afterSeq ?? 0)).slice(0, 3);
          },
        },
      },
    },
  };
  await plugin(bb as unknown as Parameters<typeof plugin>[0]);
  return { rpc: registered.rpc!, cli: registered.cli!, logs, spawn };
}

it("RPC: вся история из журнала событий → Gemini → новый тред", async () => {
  const fetchImpl = vi.fn<typeof fetch>(
    async () =>
      new Response(
        JSON.stringify({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "СВОДКА" }] } }] }),
      ),
  );
  vi.stubGlobal("fetch", fetchImpl);
  const { rpc, spawn } = await setup();
  const result = await rpc.compactThread({ threadId: "thr_src" });
  expect(result).toMatchObject({ ok: true, newThreadId: "thr_next" });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  const sent = String(fetchImpl.mock.calls[0][1]?.body);
  for (let i = 1; i < ROWS.length; i++) expect(sent).toContain(`шаг-${i};`);
  expect(spawn.mock.calls[0][0]).toMatchObject({
    projectId: "proj",
    providerId: "codex",
    model: "m",
    reasoningLevel: "high",
    title: "[compact] T",
  });
  expect(parseContinuationMessage(spawn.mock.calls[0][0].prompt ?? "")?.blocks).toEqual([
    { depth: 0, threads: ["thr_src"], text: "СВОДКА" },
  ]);
  expect(pool.keys).toHaveBeenCalledWith("gemini", SUMMARIZER_MODEL);
  expect(pool.record).toHaveBeenCalledWith("key-SECRET", "ok", 0, undefined, SUMMARIZER_MODEL);
});

it("CLI: сбой Gemini → код 1, ключа нет ни в выводе, ни в логе", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async () => new Response("quota for key-SECRET", { status: 429 })),
  );
  const { cli, logs, spawn } = await setup();
  const out = await cli.run(["thr_src"], {});
  expect(out.exitCode).toBe(1);
  expect(out.stderr).toContain("rate_limited");
  expect(logs.length).toBeGreaterThan(0);
  expect(JSON.stringify([out, logs])).not.toContain("key-SECRET");
  expect(spawn).not.toHaveBeenCalled();
  // Пауза из-за квоты — только для этой модели.
  expect(pool.record).toHaveBeenLastCalledWith("key-SECRET", "status-429", 0, undefined, SUMMARIZER_MODEL);
});
