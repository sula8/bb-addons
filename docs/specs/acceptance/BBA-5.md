# Приёмка BBA-5. Координатор сливает PR своей выкладки

Релиз плагина `orchestrator`. Нормативный текст — [orchestrator-release.md](../orchestrator-release.md) r11.45, §2 «Слияние своего PR» [new] (ниже — «норма»), и [orchestrator.md](../orchestrator.md) r34.99, §18.3, §18.5, §35.4 п.6, §35.5 п.3. Решение — [ADR-0111](../../adr/0111-orchestrator-own-pr-merge.md) [new]. При расхождении этого договора со спекой верна спека.

> [!WARNING]
> Код по этому договору не начинается, пока спека не прошла `spec_review`. Ключ `allowPrMerge` не включается ни в одном рабочем проекте, пока не пройден раздел «Стенд».

## Итог для владельца

Владелец ставит проекту `allowPrMerge: true` и нажимает «Принять». После этого координатор сам сливает PR своей выкладки командой `bb orchestrator pr-merge <KEY>`. Без этого всё как раньше.

Технически плагин не отличает «Принять» владельца от такого же вызова агента. Держат это правило для агентов и уведомление о каждом подтверждении, как у остальных настроек владельца ([ADR-0094](../../adr/0094-orchestrator-owner-only-setting-confirmation.md)). Это принятый остаточный риск.

## Файлы

Пути — от `plugins/bb-plugin-orchestrator/`. Этап `code` файлы `docs/**` не трогает.

| Файл | Что меняется |
|---|---|
| `src/pr-merge.ts` [new] | `runPrMerge`, `readPrForMerge`, `judgePrMerge`, константы |
| `src/release-config.ts` | Ключ `allowPrMerge`: разбор, предупреждения, `ResolvedProject` |
| `src/trust.ts` | Ключ в снимке доверия, запись при первом снимке, `prMergePermission` |
| `src/store.ts` | `latestExecConfirmation`; миграции нет |
| `src/instance-state.ts` | `prMergeLocks`, `prMergeSeq` |
| `src/release.ts` | Замок в `runRelease`; сверка перед записью в `prWatch`; вторая строка итога в `finishPublished`; экспорт помощников, если нужен |
| `server.ts` | Команда `pr-merge`, справка |
| `src/i18n/ru.ts`, `src/i18n/en.ts` | Строки; хвост роли координатора |
| `skills/orchestrator-coordinator*/SKILL.md`, `skills/orchestrator-setup*/SKILL.md` | §35.5 п.3, оба языка |
| `README.md`, `README.ru.md` | Команда, ключ, «Принять», проверка на тестовом репозитории до включения |
| `tests/pr-merge.test.ts` [new] | M1–M36, I1–I5 |
| `tests/onboarding-and-locks.test.ts`, `tests/roles.test.ts` | G1, G2 |

**Не меняются:** `detectCoordinatorBypassCommand` и правила сторожа, обработка `merging`, матрица переходов, публикация в режимах `push` и `pr`, провайдеры `command` и `none`, схема БД.

## Контракт

**Успех**, код 0. С `--json`:

```json
{ "ok": true, "taskKey": "DEMO-1", "releaseId": 7, "prUrl": "https://github.com/o/r/pull/1", "alreadyMerged": false, "mergeSha": "<sha>", "headMatches": true, "targetMatches": true }
```

`mergeSha`, `headMatches` и `targetMatches` — `null`, если значение неизвестно: ответ взят из базы или PR не удалось перечитать. Предупреждение печатается только при `false`.

**Отказ** — `OrchestratorError`, ненулевой код выхода, текст на языке плагина и подсказка следующего шага. В режиме `strict` вместо «повторить `release`» — передать причину владельцу (норма п.2, «Граф»).

| Код | Когда | Подсказка |
|---|---|---|
| `no-caller-thread`, `not-a-coordinator`, `release-disabled`, `release-config-invalid` | как у `release` | прежние |
| `pr-merge-disabled` | `allowPrMerge` не включён у проекта, при любом режиме | PR сливает владелец; ключ включает он же |
| `pr-merge-unsupported` | ключ включён, но цель не `pr`, провайдер не `github`, проект `excluded`; `pr_url` не разбирается | — |
| `pr-merge-unconfirmed` | ключ включён, но не принят или принят для другой ветки | владельцу — нажать «Принять» |
| `pr-merge-not-ready` | занят замок; нет подходящей опубликованной выкладки; узел графа не в `pr_open` | что именно не так; для `stalled` — `resume <KEY>` |
| `pr-foreign` | репозиторий не тот или не определился, другой координатор, более новая запись того же PR у другой задачи, форк, не та ветка | — |
| `pr-closed` | PR закрыт без слияния | переоткрыть или выложить заново |
| `pr-head-moved` | вершина не равна `published_sha` | повторить `release` |
| `pr-conflict` | конфликт с целевой веткой | повторить `release` |
| `pr-checks-pending` | общий итог `PENDING` или `EXPECTED`; проверок нет и не прошло 2 минут | `gh pr checks <url> --watch`, затем повтор |
| `pr-checks-failed` | общий итог `FAILURE` или `ERROR`; до 5 имён, если они есть | исправить и повторить `release` |
| `pr-blocked` | черновик, ревью, `mergeStateStatus` не `CLEAN`, незнакомое значение | причина; при `BEHIND` — `release` |
| `pr-state-unknown` | `UNKNOWN` после 5 чтений | повторить через минуту |
| `pr-read-failed` | PR не прочитан, запроса на слияние не было | повторить |
| `pr-merge-rejected` | GitHub отказал, PR не влит | текст GitHub |
| `pr-merge-unclear` | итог запроса неизвестен | повторить, это безопасно |

Весь текст от `gh` проходит `maskCommandOutput`. Адрес `origin` не печатается.

## Критерии

Тесты работают на подставном `cmd.run`, который записывает все вызовы, с управляемыми часами и паузами; в сеть и на GitHub они не ходят. **«Без следа»** означает отказ до отправки: вызова с `PUT` нет, строка `releases` до и после совпадает целиком, `bb tasks update` не вызван. **«Под опросом»**: `pr_state = 'open'`, `pr_checked_at` и `pr_closed_at` — `NULL`, счётчик ошибок 0, остальная строка прежняя.

| № | Условие | Ожидание |
|---|---|---|
| M1 | Ключа нет; ключ `false`; ключ только в `defaults` | `pr-merge-disabled`, без следа, `gh` не вызван. Для `defaults` — ещё предупреждение `rc.prMergeIgnored` |
| M2 | Ключ включён, запись `pending`; записи нет вовсе | `pr-merge-unconfirmed`, без следа |
| M3 | Принято; затем сменён `target.branch` проекта, отдельно — `defaults.target.branch`, который проект наследует | Оба раза `pr-merge-unconfirmed`, даже если снимок доверия ещё не обновлён |
| M4 | Ключ включён при самом первом снимке; `checks` там же | Запись `pending` есть только для `allowPrMerge` |
| M5 | Принято → выключено → снова включено, снимок обновлялся каждый раз | `pr-merge-unconfirmed` до нового «Принять» |
| M6 | Все условия выполнены | Ровно один `PUT` с `merge_method=merge` и полным `published_sha`. Код 0, `headMatches` и `targetMatches` — `true` |
| M7 | После M6 — такт насоса, `gh pr view` отвечает `MERGED` | Опрос идёт сразу, не через 5 минут. `pr_state` — `merged`, задача `done`, одна строка «PR влит», одно событие `pr.merged`, задача графа `release/done`. Сравнивается с прогоном, где PR слил владелец: итог тот же |
| M8 | Более новая выкладка задачи в `auditing`, `publishing`, `rejected`, `failed` | `pr-merge-not-ready`, без следа |
| M9 | Вызвал другой координатор; отдельно — преемник по `coordinatorLineage` | `pr-foreign`, без следа; преемнику разрешено |
| M10 | Тот же `pr_url` есть в более новой записи другой задачи | `pr-foreign`, без следа |
| M11 | PR из форка; другая `headRefName`; другая `baseRefName` | `pr-foreign`, без следа |
| M12 | `headRefOid` другой; отдельно — последний коммит в ответе другой | `pr-head-moved`, без следа |
| M13 | Ответ `PUT` — 409, перечитали: PR открыт, вершина другая. Отдельно: 405, вершина наша | `pr-head-moved`; `pr-merge-rejected`. Запись под опросом, задача и граф прежние |
| M14 | `CONFLICTING`; `DIRTY` | `pr-conflict`, без следа, даже если проверок нет |
| M15 | Общий итог `FAILURE`; `ERROR`; `PENDING`; `EXPECTED`; незнакомый — каждый при `CLEAN` и при `UNSTABLE` | `pr-checks-failed` дважды; `pr-checks-pending` дважды; `pr-blocked`. Без следа |
| M16 | `FAILURE`, имена упавших есть; имён нет; упавших больше 5 | `pr-checks-failed` во всех трёх; в тексте до 5 имён |
| M17 | Упала одна необязательная проверка: итог `FAILURE` | `pr-checks-failed`, без следа |
| M18 | Итог `null`, статус `CLEAN`: 119 999 мс после публикации; 120 000 мс | `pr-checks-pending`; слияние |
| M19 | Репозиторий из `pr_url` отличается от `origin` хостом; владельцем; именем. Отличается только регистр; `origin` в форме `git@хост:владелец/имя.git` | `pr-foreign`, без следа, GitHub не читается, адреса `origin` в тексте нет; в двух последних — слияние |
| M20 | `common_dir` пуст; `git remote get-url` упал; рабочая копия `repo_path` удалена, а `common_dir` на месте; запись создана при провайдере `command` с PR в другом репозитории, затем проект переведён на `github` | `pr-foreign`; `pr-foreign`; слияние; `pr-foreign` |
| M21 | Итог `SUCCESS`, но статус `UNSTABLE`; `HAS_HOOKS`; `BLOCKED`; `BEHIND`; незнакомый. Отдельно: черновик; `REVIEW_REQUIRED` и `CHANGES_REQUESTED` при `CLEAN` | `pr-blocked`, без следа |
| M22 | `UNKNOWN` дважды, затем `CLEAN` | 3 чтения, 2 паузы по 3 с, слияние |
| M23 | `UNKNOWN` всегда; `UNKNOWN`, а на втором чтении вершина сдвинулась | 5 чтений и `pr-state-unknown`; `pr-head-moved` после второго. Без следа |
| M24 | `pr_state` — `merging`, `merged` | Код 0, `alreadyMerged: true`, `mergeSha` из базы, если есть, `headMatches` и `targetMatches` — `null`, предупреждения нет, `gh` не вызван |
| M25 | GitHub говорит `MERGED`, а в базе `open`, отдельно `error`: вершина наша; чужая; целевая ветка другая | Код 0, `alreadyMerged: true`, запись под опросом, `PUT` нет; `headMatches: false` и `targetMatches: false` — с предупреждением |
| M26 | Чтение: `gh` упал; срок; не JSON; `errors` в ответе | `pr-read-failed`, без следа |
| M27 | `PUT` оборван: перечитали `MERGED`; перечитали `OPEN`; перечитать не удалось | Код 0; `pr-merge-unclear`; `pr-merge-unclear`. Запись под опросом во всех трёх |
| M28 | Две команды одновременно. Отдельно: PR в тот же миг вливает владелец, перечитывание ещё показывает `OPEN`, ответ `PUT` — 405; обрыв | Один `PUT`, у второй команды `pr-merge-not-ready`. Отдельно: `pr-merge-rejected`; `pr-merge-unclear`; следующий вызов после `MERGED` — код 0, `alreadyMerged: true`. Переход в `merged` один |
| M29 | Между чтением и `PUT`: ключ выключен; `ctx.signal` отменён; узел графа ушёл из `pr_open`; `pr_state` стал `closed_final` | `PUT` нет |
| M30 | `pr_state` — `error`, отдельно `closed`, PR на GitHub открыт; экземпляр «падает» сразу после `PUT`, GitHub слил | До `PUT` запись уже под опросом. Новый экземпляр без повторной команды доводит её до `merged`, задачу — до `done` |
| M31 | Итог «PR открыт» и «PR обновлён»: разрешение действует; не действует | Со второй строкой `rel.prMergeHint`; текст байт в байт прежний |
| M32 | Лишний аргумент; неизвестный флаг; ключ включён и `target.action: push`; ключ включён и провайдер `command`; те же два режима без ключа | `invalid-arguments` для первых двух, `pr-merge-unsupported` для следующих двух, `pr-merge-disabled` для последних; `gh` не вызван |
| M33 | Устаревший опрос: `prWatch` начал чтение до команды, а ответ пришёл во время неё и после её конца — `OPEN`; `CLOSED`; ошибка на последней разрешённой попытке | Строка не изменилась, строк координатору нет. Следующий такт читает заново и видит `MERGED` |
| M34 | Такт насоса, пока команда держит замок; опрос PR другой задачи в это время | Запись этой задачи пропущена, провайдер по ней не вызван; другая задача опрашивается как обычно |
| M35 | `release` этой задачи во время `pr-merge`; `pr-merge` во время `release` до вставки строки; `release` другой задачи; команда упала с исключением | `release-refused` без строки `releases`; `pr-merge-not-ready` без следа; другая задача идёт; замок снят |
| M36 | Граф `strict`: узел `release` в `running`, в `stalled`; узел `code`; после `resume` снова `pr_open`. Отдельно — `shadow` и `off` с любым узлом | `pr-merge-not-ready` без следа, GitHub не читается, для `stalled` в подсказке `resume`, а не `release`; слияние; слияние |
| G1 | Сторож при включённом ключе | `gh pr merge 1`, `gh api -X PUT repos/o/r/pulls/1/merge` и `bb orchestrator pr-merge DEMO-1 && gh pr merge 1` ловятся; `bb orchestrator pr-merge DEMO-1` и `gh pr checks 1 --watch` — нет |
| G2 | Роль координатора RU и EN | Названа `pr-merge`, собранный текст не длиннее 2500 символов |

Порядок проверок до GitHub — норма п.1, последний абзац.

## Инварианты

Проверяются тестами сами, без ручных мутаций.

| № | Инвариант | Как проверяется |
|---|---|---|
| I1 | `judgePrMerge` разрешает слияние только в наборе из нормы п.4–п.5 | Полный перебор сочетаний: состояние, форк, вершина, ветки, черновик, `mergeable`, `mergeStateStatus`, общий итог проверок, ревью, возраст публикации, включая незнакомые значения. Разрешённые сочетания выписаны в тесте явно |
| I2 | Каждый отказ до отправки — без следа | Общая проверка во всех тестах отказа |
| I3 | Запрещённых вызовов нет никогда | Подставной `cmd.run` роняет тест на `gh pr merge`, `--admin`, `--auto`, на `PUT` без `merge_method=merge` или без полного `sha`, равного `published_sha` |
| I4 | Между последним чтением PR и `PUT` нет других внешних вызовов | По журналу подставного `cmd.run` в каждом тесте со слиянием |
| I5 | Команда сама не ставит `merging`, `merged`, `done` | После каждого вызова без такта насоса `pr_state` не `merging` и не `merged`, если не был таким до вызова, и `bb tasks update` не вызван |

## Проверки этапа `spec`

Из корня репозитория:

```text
node scripts/check-docs-emails.mjs
git diff --check f2be427...HEAD
git diff --name-only f2be427...HEAD
```

В списке только этот файл, `docs/specs/orchestrator.md`, `docs/specs/orchestrator-release.md`, `docs/adr/0111-orchestrator-own-pr-merge.md` и `docs/adr/0048-coordinator-anti-bypass-and-adr-gate.md`.

## Проверки этапа `code`

Из каталога плагина: `npm run typecheck` и `npm test`, обе с кодом 0. На каждое падение `npm test` — прогон того же теста на базе, результат — в отчёте.

## Стенд

Проверяется на отдельном тестовом репозитории, с разрешения владельца и **до включения ключа в любом рабочем проекте**. Пункты 2–5 — гипотезы: документация GitHub этого не обещает. **Не подтвердилась хотя бы одна — ключ не включается нигде, и норма п.5 пересматривается.**

1. Запрос GraphQL отдаёт все поля нормы п.3 с правами обычного `gh auth login`.
2. Гипотеза: пока обязательная проверка не началась, `mergeStateStatus` — `BLOCKED`, хотя общий итог вершины — `null` или `SUCCESS`.
3. Гипотеза: то же видит администратор с правом обхода защиты ветки.
4. Гипотеза: то же при ruleset, где эта запись в списке обхода.
5. Гипотеза: обязательная проверка идёт или упала только на тестовом merge-коммите, вершина зелёная — статус не `CLEAN`.
6. Успешное слияние: `published_sha` — предок `main`, вершина `main` — merge commit, задача `done`.
7. `PUT` с чужим `sha` отклонён, код ответа виден через `--include`.

## Вне объёма

- Слияние без команды координатора, автослияние и очередь слияния GitHub.
- Squash и rebase.
- Слияние у провайдера `command`.
- Сообщение координатору, когда проверки прошли.
- Запись о том, кто создал PR, и новый канал подтверждения настроек.
- Новые правила сторожа. Слить PR в обход можно и другими средствами, например через сам bb; запрещает это навык, как и раньше.
