# Приёмка BBA-1. Строка журнала о сверке сборки без `undefined`

Релиз плагина `orchestrator`. Нормативный текст — [orchestrator.md](../orchestrator.md) r34.96, §24.3 пп. 2–4. Отдельного ADR нет: архитектура и контракты не меняются. При расхождении этого договора со спекой верна спека.

> [!WARNING]
> Код по этому договору не начинается, пока спека не прошла `spec_review`.

## Дефект

При старте плагин пишет в журнал `orchestrator: installed build matches code (undefined)`.

`verifyInstalledBuild()` возвращает `MATCH` без `expectedCommit`, когда коммит репозитория узнать не удалось и сверка прошла по времени файлов. Например, `.git` — файл, как в рабочей копии `git worktree`, или ссылка ветки лежит только в `packed-refs`. Ветка `MATCH` в `server.ts` подставляет `expectedCommit?.slice(0, 8)` без проверки.

## Область файлов

**Этап `spec`** — только `docs/specs/orchestrator.md` (шапка и §24.3) и `docs/specs/acceptance/BBA-1.md` [new].

**Этап `code`** — ровно три файла, `docs/**` не меняется:

| Файл | Что сделать |
|---|---|
| `plugins/bb-plugin-orchestrator/src/build-check.ts` | Добавить экспортируемую чистую функцию `formatBuildMatchLog` [new] |
| `plugins/bb-plugin-orchestrator/server.ts` | В ветке `MATCH` — `bb.log.info?.(formatBuildMatchLog(buildCheck))`; дополнить импорт из `./src/build-check.js` |
| `plugins/bb-plugin-orchestrator/tests/build-check.test.ts` | Тесты B1 и B2 |

**Не меняются:** `verifyInstalledBuild`, `writeBuildInfo`, уровни журнала, ветка предупреждения `installed build check [<OUTCOME>]`, `.catch` после неё, другие плагины.

## Контракт

```ts
export function formatBuildMatchLog(
  result: Pick<BuildVerificationResult, "expectedCommit">,
): string;
```

| `expectedCommit` | Строка |
|---|---|
| Непустой SHA | `orchestrator: installed build matches code (<первые 8 знаков SHA>)` — как сейчас |
| `undefined` или пустая строка | `orchestrator: installed build matches code (by file timestamps, commit unknown)` |

## Критерии и тесты

| № | Условие | Ожидание |
|---|---|---|
| B1 | `formatBuildMatchLog({ expectedCommit: "6d3ecf58e010d12a4f4b5b82715833e5f0cbe727" })` | Строго `orchestrator: installed build matches code (6d3ecf58)` |
| B2 | Временный каталог: `dist/server.js`, `dist/app.js` и пустой каталог `.git`; `verifyInstalledBuild({ pluginRoot })`, его результат — в `formatBuildMatchLog` | `outcome` — `MATCH`, `expectedCommit` — `undefined`; строка строго равна `orchestrator: installed build matches code (by file timestamps, commit unknown)` и не содержит `undefined`. Та же строка — для `{ expectedCommit: "" }` |
| B3 | `server.ts` | Строку даёт `formatBuildMatchLog`, уровень — `info`; `expectedCommit` в файле не встречается |
| B4 | Дифф этапа `code` | Только три файла из области; `verifyInstalledBuild`, `writeBuildInfo` и ветка предупреждения прежние |
| B5 | Тесты и типы | `npm run typecheck` и `npm test` завершаются с кодом 0; прежние тесты файла не изменены |

Пустой `.git` в B2 обязателен: он останавливает поиск репозитория выше по дереву, и тест не зависит от того, где лежит временный каталог.

## Проверки этапа `spec`

Из корня репозитория после локального коммита:

```text
node scripts/check-docs-emails.mjs
git diff --check origin/main...HEAD
git diff --name-only origin/main...HEAD
```

В списке файлов — только два документа из области, `git status --short` пуст.

## Проверки этапа `code`

Из корня репозитория после локального коммита:

```sh
git diff --check origin/main...HEAD && git diff --name-only origin/main...HEAD -- . ':(exclude)docs' && cd plugins/bb-plugin-orchestrator && ! grep -n 'expectedCommit' server.ts && npm run typecheck && npm test
```

Код выхода — 0, в списке — ровно три файла этапа `code`. На каждое падение `npm test` — прогон того же теста на базе, результат — в отчёте.

## Вне объёма

Коммит репозитория известен, но `build-info.json` нет, он не читается или в нём `unknown`: сверка тоже идёт по времени файлов, а в строке остаётся SHA. Постановка требует сохранить прежнюю строку при известном `expectedCommit`.
