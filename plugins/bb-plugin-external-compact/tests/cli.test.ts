import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FALLBACK_MODELS } from "../src/host-contract.js";
import { CLIS, codexMcpOff, parseClaude, parseCodex, summarizeWithCli } from "../src/cli.js";

const lines = (...events: object[]) => events.map((e) => JSON.stringify(e)).join("\n");
const message = (text: string) => ({ type: "item.completed", item: { type: "agent_message", text } });

describe("parseClaude", () => {
  const reply = (over: object) => JSON.stringify({ is_error: false, stop_reason: "end_turn", result: "СВОДКА", ...over });
  it("законченный ответ", () => expect(parseClaude(reply({}), 0)).toBe("СВОДКА"));
  it.each([
    ["truncated", reply({ stop_reason: "max_tokens" }), 0],
    ["invalid_response", reply({ stop_reason: "refusal" }), 0],
    ["invalid_response", reply({ result: " " }), 0],
    ["cli_failed", reply({ is_error: true, result: "limit reached" }), 1],
    ["cli_failed", "не JSON", 1],
  ])("%s: %s", (code, out, exit) => {
    expect(() => parseClaude(out, exit)).toThrow(expect.objectContaining({ code }));
  });
  it("незаконченный ответ не попадает в ошибку", () => {
    expect(() => parseClaude(reply({}), 1)).toThrow("claude завершился с кодом 1");
  });
});

describe("parseCodex", () => {
  it("ответ — последняя реплика законченного хода", () => {
    expect(parseCodex(lines(message("читаю"), message("СВОДКА"), { type: "turn.completed" }), 0)).toBe("СВОДКА");
  });
  it("ход не закончен → cli_failed с причиной, без текста реплик", () => {
    const out = lines(message("часть истории"), { type: "turn.failed", error: { message: "usage limit" } });
    expect(() => parseCodex(out, 1)).toThrow(expect.objectContaining({ code: "cli_failed", message: "codex: usage limit" }));
    expect(() => parseCodex(lines(message("часть истории")), 0)).toThrow("codex завершился с кодом 0");
  });
});

describe("codexMcpOff", () => {
  it("выключает каждый сервер по имени", () => {
    expect(codexMcpOff("[]", 0)).toEqual([]);
    expect(codexMcpOff(JSON.stringify([{ name: "a.b" }, { name: "c" }]), 0)).toEqual([
      "-c",
      'mcp_servers={"a.b"={enabled=false},"c"={enabled=false}}',
    ]);
  });
  it.each([["не JSON", 0], ["{}", 0], ["[{}]", 0], ["[]", 1]])("список не прочитан (%s, код %s) → cli_failed", (out, code) => {
    expect(() => codexMcpOff(out, code)).toThrow(expect.objectContaining({ code: "cli_failed" }));
  });
});

describe("summarizeWithCli", () => {
  let tempDir: string;
  beforeAll(async () => void (tempDir = await mkdtemp(join(tmpdir(), "ec-cli-"))));
  afterAll(() => rm(tempDir, { recursive: true, force: true }));
  const node = (script: string) => ({
    command: process.execPath,
    args: ["-e", script],
    parse: (out: string, code: number | null) => `${code}:${out}`,
  });

  it("большой промпт идёт через stdin, каталог пустой и удаляется", async () => {
    vi.stubEnv("CLAUDECODE", "1");
    const script = `let n = 0; process.stdin.on("data", (d) => (n += d.length)).on("end", () =>
      console.log(n, require("fs").readdirSync(".").length, process.env.CLAUDECODE))`;
    expect(await summarizeWithCli(node(script), "я".repeat(2_000_000), { tempDir })).toBe("0:4000000 0 undefined\n");
    expect(await readdir(tempDir)).toEqual([]);
    vi.unstubAllEnvs();
  });

  it("сбой подготовки → промпт никуда не уходит", async () => {
    const parse = vi.fn(() => "ответ");
    const cli = { ...node(""), parse, prepare: { args: ["-e", "process.exit(3)"], toArgs: codexMcpOff } };
    await expect(summarizeWithCli(cli, "p", { tempDir })).rejects.toMatchObject({ code: "cli_failed" });
    expect(parse).not.toHaveBeenCalled();
  });

  it("зависший процесс → timed_out, каталог удалён", async () => {
    const hung = summarizeWithCli(node("setInterval(() => {}, 1000)"), "p", { tempDir, timeoutMs: 300 });
    await expect(hung).rejects.toMatchObject({ code: "timed_out" });
    expect(await readdir(tempDir)).toEqual([]);
  });

  it("CLI не установлен → cli_failed", async () => {
    const missing = { ...node(""), command: "no-such-cli-for-test" };
    await expect(summarizeWithCli(missing, "p", { tempDir })).rejects.toMatchObject({ code: "cli_failed" });
  });

  it("самый длинный запрос к Codex укладывается в его предел символов", () => {
    expect(FALLBACK_MODELS.codex.maxRequestTokens * 3).toBeLessThan(1_048_576);
  });

  it("инструменты выключены у обоих CLI", () => {
    const claude = CLIS["claude-code"].args;
    expect(claude[claude.indexOf("--tools") + 1]).toBe("");
    expect(claude).toContain("--strict-mcp-config");
    for (const feature of ["shell_tool", "unified_exec", "apps", "plugins", "hooks", "browser_use", "code_mode_host"]) {
      expect(CLIS.codex.args[CLIS.codex.args.indexOf(feature) - 1]).toBe("--disable");
    }
  });
});
