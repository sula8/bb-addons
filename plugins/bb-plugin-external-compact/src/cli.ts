/**
 * Один запрос к CLI провайдера на машине треда. Вход в провайдер — тот, что уже
 * настроен у CLI. Инструменты выключены: промпт содержит чужой текст, и модель
 * не должна ничего исполнять. Вывод CLI целиком в ошибки не попадает: в нём
 * может быть история.
 */
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { experimental_sanitizeInheritedChildProcessEnv as sanitizeEnv } from "@get-bb/plugin-sdk/host";
import { errMessage, ExternalCompactError } from "./errors.js";
import { FALLBACK_MODELS, type FallbackProviderId } from "./host-contract.js";

export const CLI_TIMEOUT_MS = 300_000;

interface Cli {
  command: string;
  args: readonly string[];
  /** Предварительный вызов того же CLI: его вывод даёт недостающие аргументы. */
  prepare?: { args: readonly string[]; toArgs(stdout: string, exitCode: number | null): string[] };
  /** Текст законченного ответа; остальное — ошибка. */
  parse(stdout: string, exitCode: number | null): string;
}

const SYSTEM_PROMPT = "Ты сжимаешь историю сессий агента. Отвечай только текстом сводки.";
/** Всё, через что Codex может исполнять команды или выйти наружу. */
const CODEX_DISABLED = [
  "shell_tool",
  "unified_exec",
  "apps",
  "plugins",
  "hooks",
  "image_generation",
  "browser_use",
  "view_image",
  "sleep_tool",
  "code_mode_host",
];

const failed = (command: string, reason: unknown, exitCode: number | null): ExternalCompactError =>
  new ExternalCompactError(
    "cli_failed",
    typeof reason === "string" && reason !== ""
      ? `${command}: ${reason.slice(0, 300)}`
      : `${command} завершился с кодом ${exitCode ?? "сигнала"}`,
  );

function finished(command: string, text: unknown): string {
  const trimmed = typeof text === "string" ? text.trim() : "";
  if (trimmed === "") throw new ExternalCompactError("invalid_response", `${command} вернул ответ без текста`);
  return trimmed;
}

function parseJson(line: string): Record<string, any> | null {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === "object" && value !== null ? value : null;
  } catch {
    return null;
  }
}

export function parseClaude(stdout: string, exitCode: number | null): string {
  const data = parseJson(stdout);
  if (data === null) throw failed("claude", null, exitCode);
  if (data.stop_reason === "max_tokens") {
    throw new ExternalCompactError("truncated", "claude оборвал сводку по лимиту вывода");
  }
  // При ошибке `result` — её описание, а не ответ модели.
  if (exitCode !== 0 || data.is_error) throw failed("claude", data.is_error ? data.result : null, exitCode);
  if (data.stop_reason !== "end_turn") {
    throw new ExternalCompactError("invalid_response", "claude не закончил ответ");
  }
  return finished("claude", data.result);
}

export function parseCodex(stdout: string, exitCode: number | null): string {
  let text: unknown;
  let error: unknown;
  let completed = false;
  for (const line of stdout.split("\n")) {
    const event = parseJson(line);
    // Перед ответом бывают промежуточные реплики, ответ — последняя.
    if (event?.type === "item.completed" && event.item?.type === "agent_message") text = event.item.text;
    else if (event?.type === "turn.completed") completed = true;
    else if (event?.type === "turn.failed") error = event.error?.message;
    else if (event?.type === "error") error ??= event.message;
  }
  if (exitCode !== 0 || !completed) throw failed("codex", error, exitCode);
  return finished("codex", text);
}

/**
 * Codex запускает MCP-серверы из личного конфига. Пустая таблица их не убирает,
 * а без конфига пропало бы подключение к модели, поэтому каждый выключается по
 * имени. Список не прочитан — запроса не будет.
 */
export function codexMcpOff(stdout: string, exitCode: number | null): string[] {
  let servers: unknown;
  try {
    servers = JSON.parse(stdout);
  } catch {
    servers = null;
  }
  if (exitCode !== 0 || !Array.isArray(servers) || servers.some((s) => typeof s?.name !== "string")) {
    throw new ExternalCompactError("cli_failed", "codex не отдал список MCP-серверов, выключить их нельзя");
  }
  if (servers.length === 0) return [];
  const off = servers.map((s: { name: string }) => `${JSON.stringify(s.name)}={enabled=false}`);
  return ["-c", `mcp_servers={${off.join(",")}}`];
}

export const CLIS: Record<FallbackProviderId, Cli> = {
  codex: {
    command: "codex",
    args: [
      "exec",
      ...["-m", FALLBACK_MODELS.codex.model, "--effort", "medium"],
      ...["-s", "read-only", "--web-search", "disabled", "--no-subagents"],
      ...CODEX_DISABLED.flatMap((feature) => ["--disable", feature]),
      ...["--skip-git-repo-check", "--ephemeral", "--json"],
    ],
    prepare: { args: ["mcp", "list", "--json"], toArgs: codexMcpOff },
    parse: parseCodex,
  },
  "claude-code": {
    command: "claude",
    args: [
      "-p",
      ...["--model", FALLBACK_MODELS["claude-code"].model],
      ...["--tools", "", "--strict-mcp-config", "--setting-sources", "", "--disable-slash-commands"],
      ...["--no-session-persistence", "--system-prompt", SYSTEM_PROMPT, "--output-format", "json"],
    ],
    parse: parseClaude,
  },
};

export async function summarizeWithCli(
  cli: Cli,
  prompt: string,
  opts: { tempDir: string; signal?: AbortSignal; timeoutMs?: number },
): Promise<string> {
  // Пустой каталог: CLI не подхватит инструкции проекта.
  const cwd = await mkdtemp(join(opts.tempDir, "summarize-"));
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? CLI_TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  try {
    const env = sanitizeEnv({ env: process.env });
    // С этой переменной claude считает себя вложенной сессией.
    delete env.CLAUDECODE;
    const run = (args: readonly string[], input: string) =>
      new Promise<{ stdout: string; exitCode: number | null }>((resolve, reject) => {
        const child = spawn(cli.command, args, { cwd, env, signal, stdio: ["pipe", "pipe", "ignore"] });
        const chunks: Buffer[] = [];
        child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
        // CLI может закрыть ввод раньше, чем прочтёт промпт; причину даст код выхода.
        child.stdin.on("error", () => {});
        child.on("error", reject);
        child.on("close", (code) => resolve({ stdout: Buffer.concat(chunks).toString("utf8"), exitCode: code }));
        child.stdin.end(input);
      });
    let extra: string[] = [];
    if (cli.prepare) {
      const listed = await run(cli.prepare.args, "");
      extra = cli.prepare.toArgs(listed.stdout, listed.exitCode);
    }
    const { stdout, exitCode } = await run([...cli.args, ...extra], prompt);
    return cli.parse(stdout, exitCode);
  } catch (e) {
    if (signal.aborted) throw new ExternalCompactError("timed_out", `истёк срок запроса к ${cli.command}`);
    if (e instanceof ExternalCompactError) throw e;
    throw new ExternalCompactError("cli_failed", `${cli.command} не запустился: ${errMessage(e)}`);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
