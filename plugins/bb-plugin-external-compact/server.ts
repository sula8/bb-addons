/** Shared Gemini credentials stay on the server. */
import { poolFor, migrateFile, classify } from "@bb-addons/voice-keys";
import {
  cliCommand,
  defineCli,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { contract, SUMMARIZER_MODEL, type StatusOutput } from "./src/contract.js";
import { errMessage, ExternalCompactError } from "./src/errors.js";
import {
  compactThread,
  continuationSpawnArgs,
  continuationTargetFrom,
  type CompactThreadDeps,
  type ContinuationTarget,
} from "./src/external-compact.js";
import { NO_KEYS_MESSAGE, summarizeWithGemini } from "./src/gemini.js";
import { HISTORY_EVENT_TYPES, type HistoryEvent } from "./src/history.js";
import { CLI_TIMEOUT_MS, FALLBACK_MODELS, hostContract, isFallbackProvider } from "./src/host-contract.js";
import type { Summarizer } from "./src/summarizer.js";

/** Больше событий за один запрос bb не отдаёт. */
const EVENTS_PAGE = 100;
/** Безопасный размер запроса при окне Gemini около 1M. */
const GEMINI_REQUEST_TOKENS = 800_000;
/** Больше срока самого CLI: об истёкшем сроке сообщит машина треда. */
const HOST_CALL_TIMEOUT_MS = CLI_TIMEOUT_MS + 30_000;

export default async function plugin(bb: BbPluginApi) {
  const pool = poolFor(bb.server?.experimental_dataDir);
  migrateFile(pool, bb.server?.experimental_dataDir, "external-compact", "geminiApiKey", "gemini");
  const settings = bb.settings.define({
    model: {
      type: "string",
      default: SUMMARIZER_MODEL,
      label: "Модель внешнего суммаризатора",
      description: `Модель Gemini для внешнего сжатия (по умолчанию ${SUMMARIZER_MODEL})`,
    },
    fallbackToThreadProvider: {
      type: "boolean",
      default: true,
      label: "Запасная модель провайдера треда",
      description:
        `Если Gemini недоступна: треды Codex сжимает ${FALLBACK_MODELS.codex.model}, ` +
        `треды Claude Code — ${FALLBACK_MODELS["claude-code"].model}. ` +
        "Запрос идёт через подключение из настроек этих CLI и расходует его лимиты",
    },
    autoArchiveSource: {
      type: "boolean",
      default: false,
      label: "Архивировать исходный тред",
      description: "Архивировать исходный тред после успешного сжатия",
    },
  });

  const getAutoArchive = async (): Promise<boolean> =>
    (await settings.get()).autoArchiveSource ?? false;
  const getModel = async (): Promise<string> =>
    (await settings.get()).model || SUMMARIZER_MODEL;
  /** Ключи, у которых не исчерпана квота именно этой модели. */
  const keysFor = (model: string): string[] => pool.keys("gemini", model);

  const host = bb.hosts.experimental_client({ contract: hostContract });
  const getFallbackEnabled = async (): Promise<boolean> =>
    (await settings.get()).fallbackToThreadProvider ?? true;

  /** Провайдер самого треда, если он умеет сжимать и это разрешено. */
  const getFallback = async (
    thread: Pick<ContinuationTarget, "providerId" | "environmentId">,
  ): Promise<Summarizer | null> => {
    const { providerId, environmentId } = thread;
    if (!isFallbackProvider(providerId) || environmentId === null) return null;
    if (!(await getFallbackEnabled())) return null;
    const { cli, model, maxRequestTokens } = FALLBACK_MODELS[providerId];
    const name = `${cli}, ${model}`;
    return {
      name,
      maxRequestTokens,
      summarize: async (prompt, signal) => {
        let result;
        try {
          const { hostId } = await bb.sdk.environments.get({ environmentId });
          result = await host.call(
            "summarize",
            { providerId, prompt },
            { hostId, signal, timeoutMs: HOST_CALL_TIMEOUT_MS },
          );
        } catch (e) {
          if (signal?.aborted) throw new ExternalCompactError("timed_out", `истёк срок запроса: ${name}`);
          throw new ExternalCompactError("cli_failed", `машина треда не ответила: ${errMessage(e)}`);
        }
        if (!result.ok) throw new ExternalCompactError(result.code, result.message);
        return result.text;
      },
    };
  };

  const getThread = async (threadId: string): Promise<ContinuationTarget | null> => {
    try {
      const [thread, defaults] = await Promise.all([
        bb.sdk.threads.get({ threadId }),
        bb.sdk.threads.defaultExecutionOptions({ threadId }).catch(() => null),
      ]);
      // provider-devin §11.1: модель и reasoning исходного треда.
      return continuationTargetFrom(thread, defaults);
    } catch {
      return null;
    }
  };

  const collectStatus = async (threadId?: string): Promise<StatusOutput> => {
    const model = await getModel();
    const geminiKeys = keysFor(model).length;
    const thread = threadId === undefined ? null : await getThread(threadId);
    const fallback = thread === null ? null : await getFallback(thread);
    return {
      ready: geminiKeys > 0 || fallback !== null,
      geminiKeys,
      model,
      fallbackEnabled: await getFallbackEnabled(),
      fallback: fallback?.name ?? null,
      autoArchiveSource: await getAutoArchive(),
      ...(geminiKeys === 0 ? { note: NO_KEYS_MESSAGE } : {}),
    };
  };

  const deps: CompactThreadDeps = {
    getAutoArchive,
    getThread,
    getContextWindow: async (threadId) => {
      const ctx = await bb.sdk.threads.context({ threadId }).catch(() => null);
      return ctx?.usage?.modelContextWindow || null;
    },
    listEvents: async (threadId) => {
      const events: HistoryEvent[] = [];
      let afterSeq: string | undefined;
      for (;;) {
        const rows = await bb.sdk.threads.events.list({
          threadId,
          order: "asc",
          limit: String(EVENTS_PAGE),
          types: HISTORY_EVENT_TYPES,
          ...(afterSeq ? { afterSeq } : {}),
        });
        // Страница может быть короче запрошенной, поэтому конец — только пустая.
        if (rows.length === 0) return events;
        for (const row of rows) events.push({ type: row.type, data: row.data });
        afterSeq = String(rows[rows.length - 1].seq);
      }
    },
    getSummarizers: async (thread) => {
      const model = await getModel();
      const fallback = await getFallback(thread);
      const gemini: Summarizer = {
        name: `Google AI Studio, ${model}`,
        maxRequestTokens: GEMINI_REQUEST_TOKENS,
        summarize: (prompt, signal) =>
          summarizeWithGemini(prompt, keysFor(model), {
            model,
            signal,
            // С моделью исчерпанная квота не отключает ключ для голосовых плагинов.
            report: (key, status) =>
              pool.record(key, status === 200 ? "ok" : classify(status), 0, undefined, model),
          }),
      };
      return fallback === null ? [gemini] : [gemini, fallback];
    },
    spawnContinuation: async (target, prompt) => {
      if (!target.projectId) {
        throw new ExternalCompactError(
          "spawn_failed",
          "у исходного треда нет проекта — продолжение создать некуда",
        );
      }
      const spawned = await bb.sdk.threads.spawn(continuationSpawnArgs(target, prompt));
      return spawned.id;
    },
    archiveSource: async (threadId) => {
      await bb.sdk.threads.archive({ threadId });
    },
    log: bb.log,
  };

  const runCompact = (threadId: string) => compactThread(deps, { threadId });

  bb.rpc.register(contract, {
    compactThread: async ({ threadId }) => runCompact(threadId),
    status: async ({ threadId }) => collectStatus(threadId),
  });

  bb.cli.register(
    defineCli({
      name: "external-compact",
      summary:
        "Сжать тред внешней моделью (Gemini, запасная — провайдер треда) и продолжить в новом",
      description:
        "Сжимает новую часть истории треда моделью из настройки model, добавляет сводку " +
        "к прежним и создаёт новый тред с цепочкой сводок в первом сообщении. " +
        "Если Gemini недоступна, сжимает провайдер самого треда (Codex или Claude Code; " +
        "настройка fallbackToThreadProvider, default on). " +
        "Исходный тред не удаляется " +
        "(архивация — настройкой autoArchiveSource, default off).",
      root: cliCommand({
        summary: "Сжать указанный тред и продолжить в новом",
        positionals: [
          { name: "threadId", description: "ID исходного треда (thr_…)", required: true },
        ],
        options: {
          json: { type: "boolean", description: "JSON-вывод результата" },
        },
        unexpectedPositionalHint:
          "Один аргумент — id треда. Подкоманда: bb external-compact status.",
        run: async ({ options, positionals }) => {
          const result = await runCompact(positionals.threadId);
          if (options.json) {
            return {
              exitCode: result.ok ? 0 : 1,
              stdout: `${JSON.stringify(result, null, 2)}\n`,
            };
          }
          if (!result.ok) {
            return { exitCode: 1, stderr: `${result.error ?? "failed"}\n` };
          }
          return {
            exitCode: 0,
            stdout: `Сжатие готово: новый тред @thread:${result.newThreadId} (${result.summarizers?.join(", ")})\n`,
          };
        },
      }),
      commands: {
        status: cliCommand({
          summary: "Проверка настройки ключа и готовности",
          options: {
            json: { type: "boolean", description: "JSON-вывод статуса" },
          },
          run: async ({ options }) => {
            const s = await collectStatus();
            if (options.json) {
              return { exitCode: 0, stdout: `${JSON.stringify(s, null, 2)}\n` };
            }
            const lines = [
              `gemini keys: ${s.geminiKeys > 0 ? `${s.geminiKeys} key(s)` : "не настроены"}`,
              `model: ${s.model}`,
              `fallbackToThreadProvider: ${s.fallbackEnabled ? "on" : "off"}`,
              `autoArchiveSource: ${s.autoArchiveSource ? "on" : "off"}`,
              `ready: ${s.ready ? "yes" : "no"}`,
            ];
            if (s.note) lines.push(`note: ${s.note}`);
            return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
          },
        }),
      },
    }),
  );
}
