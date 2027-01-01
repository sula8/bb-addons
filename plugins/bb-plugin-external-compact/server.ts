/** Shared Gemini credentials stay on the server. */
import { poolFor, migrateFile, classify } from "@bb-addons/voice-keys";
import {
  cliCommand,
  defineCli,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { contract, SUMMARIZER_MODEL, type StatusOutput } from "./src/contract.js";
import { ExternalCompactError } from "./src/errors.js";
import {
  compactThread,
  continuationSpawnArgs,
  continuationTargetFrom,
  type CompactThreadDeps,
} from "./src/external-compact.js";
import { summarizeWithGemini } from "./src/gemini.js";
import { HISTORY_EVENT_TYPES, type HistoryEvent } from "./src/history.js";

/** Больше событий за один запрос bb не отдаёт. */
const EVENTS_PAGE = 100;

export default async function plugin(bb: BbPluginApi) {
  const pool = poolFor(bb.server?.experimental_dataDir);
  migrateFile(pool, bb.server?.experimental_dataDir, "external-compact", "geminiApiKey", "gemini");
  const settings = bb.settings.define({
    model: {
      type: "string",
      default: SUMMARIZER_MODEL,
      label: "Модель внешнего суммаризатора",
      description: "Модель для внешнего сжатия (по умолчанию gemini-3.6-flash)",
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
  const getKeys = async (): Promise<string[]> => pool.keys("gemini", await getModel());

  const collectStatus = async (): Promise<StatusOutput> => {
    const keys = await getKeys();
    const model = await getModel();
    return {
      ready: keys.length > 0,
      geminiKeys: keys.length,
      model,
      autoArchiveSource: await getAutoArchive(),
      ...(keys.length === 0
        ? { note: "Нет доступных ключей Gemini. Проверьте Voice STT → Ключи API." }
        : {}),
    };
  };

  const deps: CompactThreadDeps = {
    hasKeys: async () => (await getKeys()).length > 0,
    getAutoArchive,
    getThread: async (threadId) => {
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
    },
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
    summarize: async (prompt, signal) => {
      const model = await getModel();
      return summarizeWithGemini(prompt, pool.keys("gemini", model), {
        model,
        signal,
        // С моделью исчерпанная квота не отключает ключ для голосовых плагинов.
        report: (key, status) =>
          pool.record(key, status === 200 ? "ok" : classify(status), 0, undefined, model),
      });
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
    status: async () => collectStatus(),
  });

  bb.cli.register(
    defineCli({
      name: "external-compact",
      summary:
        "Сжать тред бесплатной Gemini (AI Studio) и продолжить в новом треде",
      description:
        "Сжимает новую часть истории треда моделью из настройки model, добавляет сводку " +
        "к прежним и создаёт новый тред с цепочкой сводок в первом сообщении. " +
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
            stdout: `Сжатие готово: новый тред @thread:${result.newThreadId}\n`,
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
