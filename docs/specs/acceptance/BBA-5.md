# Приёмка BBA-5. Координатор сливает PR своей выкладки

Релиз плагина `orchestrator`. Нормативный текст — [orchestrator-release.md](../orchestrator-release.md) r11.45, §2 «Слияние своего PR» [new] (ниже — «норма»), и [orchestrator.md](../orchestrator.md) r34.99, §18.3, §18.5, §35.4 п.6, §35.5 п.3. Решение — [ADR-0111](../../adr/0111-orchestrator-own-pr-merge.md) [new]. При расхождении этого договора со спекой верна спека.

> [!WARNING]
> Код по этому договору не начинается, пока спека не прошла `spec_review`.

## Итог для владельца

Владелец ставит проекту `allowPrMerge: true` и нажимает «Принять». После этого координатор сам сливает PR своей выкладки командой `bb orchestrator pr-merge <KEY>`. Без этого всё как раньше.

## Файлы

Пути — от `plugins/bb-plugin-orchestrator/`. Этап `code` файлы `docs/**` не трогает.

| Файл | Что меняется |
|---|---|
| `src/pr-merge.ts` [new] | `runPrMerge`, `readPrForMerge`, `judgePrMerge`, константы |
| `src/release-config.ts` | Ключ `allowPrMerge`: разбор, предупреждения, `ResolvedProject` |
| `src/trust.ts` | Ключ в снимке доверия, запись при первом снимке, `prMergePermission` |
| `src/store.ts` | `requestPrCheck`, `latestExecConfirmation`; миграции нет |
| `src/release.ts` | Вторая строка итога в `finishPublished`; экспорт помощников, если нужен |
| `server.ts` | Команда `pr-merge`, справка |
| `src/i18n/ru.ts`, `src/i18n/en.ts` | Строки; хвост роли координатора |
| `skills/orchestrator-coordinator*/SKILL.md`, `skills/orchestrator-setup*/SKILL.md` | §35.5 п.3, оба языка |
| `README.md`, `README.ru.md` | Команда, ключ, «Принять», совет запретить обход защиты администраторам |
| `tests/pr-merge.test.ts` [new] | M1–M32 |
| `tests/onboarding-and-locks.test.ts`, `tests/roles.test.ts` | G1, G2 |

**Не меняются:** `detectCoordinatorBypassCommand` и правила сторожа, `prWatch`, обработка `merging`, матрица переходов, публикация в режимах `push` и `pr`, провайдеры `command` и `none`.

## Контракт

**Успех**, код 0. С `--json`:

```json
{ "ok": true, "taskKey": "DEMO-1", "releaseId": 7, "prUrl": "https://github.com/o/r/pull/1", "alreadyMerged": false, "mergeSha": "<sha>", "headMatches": true, "ignoredChecks": [] }
```

`mergeSha` и `headMatches` — `null`, если ответ взят из базы, а там их нет. `ignoredChecks` — имена непройденных необязательных проверок.

**Отказ** — `OrchestratorError`, ненулевой код выхода, текст на языке плагина и подсказка следующего шага:

| Код | Когда | Подсказка |
|---|---|---|
| `no-caller-thread`, `not-a-coordinator`, `release-disabled`, `release-config-invalid` | как у `release` | прежние |
| `pr-merge-disabled` | `allowPrMerge` не включён у проекта | PR сливает владелец; ключ включает он же |
| `pr-merge-unconfirmed` | ключ включён, но не принят или принят для другой ветки | владельцу — нажать «Принять» |
| `pr-merge-unsupported` | цель не `pr`, провайдер не `github`, проект `excluded`, `pr_url` не разбирается | — |
| `pr-merge-not-ready` | норма п.1–п.2: нет подходящей опубликованной выкладки | что именно не так |
| `pr-foreign` | другой координатор, более новая запись того же PR у другой задачи, форк, не та ветка | — |
| `pr-closed` | PR закрыт без слияния | переоткрыть или выложить заново |
| `pr-head-moved` | вершина не равна `published_sha` | повторить `release` |
| `pr-conflict` | конфликт с целевой веткой | повторить `release` |
| `pr-checks-pending` | проверки идут или ещё не начались | `gh pr checks <url> --watch`, затем повтор |
| `pr-checks-failed` | проверка упала; до 5 имён | исправить и повторить `release` |
| `pr-blocked` | черновик, ревью, `BLOCKED`, `BEHIND`, незнакомый статус | причина; при `BEHIND` — `release` |
| `pr-state-unknown` | `UNKNOWN` после 5 чтений | повторить через минуту |
| `pr-read-failed` | PR не прочитан, запроса на слияние не было | повторить |
| `pr-merge-rejected` | GitHub отказал, PR не влит | текст GitHub |
| `pr-merge-unclear` | итог запроса неизвестен | повторить, это безопасно |

Весь текст от `gh` проходит `maskCommandOutput`.

## Критерии

Тесты работают на подставном `cmd.run`, который записывает все вызовы, с управляемыми часами и паузами; в сеть и на GitHub они не ходят. **«Без следа»** означает: вызова с `PUT` нет, строка `releases` до и после совпадает целиком, `bb tasks update` не вызван.

| № | Условие | Ожидание |
|---|---|---|
| M1 | Ключа нет; ключ `false`; ключ только в `defaults` | `pr-merge-disabled`, без следа, `gh` не вызван. Для `defaults` — ещё предупреждение `rc.prMergeIgnored` |
| M2 | Ключ включён, запись `pending`; записи нет вовсе | `pr-merge-unconfirmed`, без следа |
| M3 | Принято; затем сменён `target.branch` проекта, отдельно — `defaults.target.branch`, который проект наследует | Оба раза `pr-merge-unconfirmed`, даже если снимок доверия ещё не обновлён |
| M4 | Ключ включён при самом первом снимке; `checks` там же | Запись `pending` есть только для `allowPrMerge` |
| M5 | Принято → выключено → снова включено, снимок обновлялся каждый раз | `pr-merge-unconfirmed` до нового «Принять» |
| M6 | Все условия выполнены | Ровно один `PUT` с `merge_method=merge` и полным `published_sha`. Нет `--admin`, `--auto`, `gh pr merge`. Код 0 |
| M7 | После M6 — такт насоса, `gh pr view` отвечает `MERGED` | Опрос идёт сразу, не через 5 минут. `pr_state` — `merged`, задача `done`, одна строка «PR влит», одно событие `pr.merged`, задача графа `release/done`. Сравнивается с прогоном, где PR слил владелец: итог тот же |
| M8 | Более новая выкладка задачи в `auditing`, `publishing`, `rejected`, `failed` | `pr-merge-not-ready`, без следа |
| M9 | Вызвал другой координатор; отдельно — преемник по `coordinatorLineage` | `pr-foreign`, без следа; преемнику разрешено |
| M10 | Тот же `pr_url` есть в более новой записи другой задачи | `pr-foreign`, без следа |
| M11 | PR из форка; другая `headRefName`; другая `baseRefName` | `pr-foreign`, без следа |
| M12 | `headRefOid` другой; отдельно — последний коммит в проверках другой | `pr-head-moved`, без следа |
| M13 | `PUT` отвечает 409, перечитали: PR открыт, вершина другая. Отдельно: 405, вершина наша | `pr-head-moved`; `pr-merge-rejected`. Строка `releases` не изменилась |
| M14 | `CONFLICTING`; `DIRTY` | `pr-conflict`, без следа, даже если проверок нет |
| M15 | Обязательная проверка идёт; упала; обе сразу | `pending`; `failed`; `failed`. Без следа |
| M16 | Обязательная прошла, необязательная упала, статус `UNSTABLE` | Слияние; имя — в `ignoredChecks` |
| M17 | Обязательных нет: одна проверка упала; одна идёт; все прошли | `pr-checks-failed`; `pr-checks-pending`; слияние |
| M18 | Проверок нет: 119 999 мс после публикации; 120 000 мс | `pr-checks-pending`; слияние |
| M19 | Старый прогон упал, новый той же проверки прошёл; то же имя, но другой workflow упал | Слияние; `pr-checks-failed` |
| M20 | Незнакомое заключение проверки | `pr-checks-failed` |
| M21 | Все видимые проверки прошли, но статус `BLOCKED`; `BEHIND`; незнакомый; черновик; `REVIEW_REQUIRED` и `CHANGES_REQUESTED` при `CLEAN` | `pr-blocked`, без следа |
| M22 | `UNKNOWN` дважды, затем `CLEAN` | 3 чтения, 2 паузы по 3 с, слияние |
| M23 | `UNKNOWN` всегда; `UNKNOWN`, а на втором чтении вершина сдвинулась | 5 чтений и `pr-state-unknown`; `pr-head-moved` после второго. Без следа |
| M24 | `pr_state` — `merging`, `merged` | Код 0, `alreadyMerged: true`, `gh` не вызван |
| M25 | GitHub говорит `MERGED`, а в базе `open`: вершина наша; чужая | Код 0, `alreadyMerged: true`, опрос запрошен, `PUT` нет; во втором случае `headMatches: false` и предупреждение |
| M26 | Чтение: `gh` упал; срок; не JSON; `errors` в ответе; 11 страниц проверок | `pr-read-failed`, без следа, `pr_error_count` прежний |
| M27 | `PUT` оборван: перечитали `MERGED`; перечитали `OPEN`; перечитать не удалось | Код 0; `pr-merge-unclear`; `pr-merge-unclear`. В двух последних строка `releases` прежняя |
| M28 | Две команды одновременно | Обе с кодом 0, у второй `PUT` отклонён и перечитан `MERGED`; один переход в `merged` |
| M29 | Между чтением и `PUT`: началась новая выкладка; ключ выключен; `ctx.signal` отменён | `PUT` нет |
| M30 | `pr_state = 'error'`, слияние прошло | `open`, счётчик 0, следующий такт доводит до `merged` |
| M31 | Итог «PR открыт» и «PR обновлён»: разрешение действует; не действует | Со второй строкой `rel.prMergeHint`; текст байт в байт прежний |
| M32 | Лишний аргумент; неизвестный флаг; `target.action: push`; провайдер `command` | `invalid-arguments` для первых двух, `pr-merge-unsupported` для остальных; `gh` не вызван |
| G1 | Сторож при включённом ключе | `gh pr merge 1`, `gh api -X PUT repos/o/r/pulls/1/merge` и `bb orchestrator pr-merge DEMO-1 && gh pr merge 1` ловятся; `bb orchestrator pr-merge DEMO-1` и `gh pr checks 1 --watch` — нет |
| G2 | Роль координатора RU и EN | Названа `pr-merge`, собранный текст не длиннее 2500 символов |

Порядок проверок до GitHub — норма п.1, последний абзац.

## Мутации

Для каждой в отчёте — вывод упавшего теста; после проверки мутация убрана.

1. Разрешение без записи `kept` — M2.
2. Хеш разрешения без целевой ветки — M3.
3. Из `PUT` убрано поле `sha` — M6.
4. Сверка `headRefOid` пропущена — M12.
5. `UNKNOWN` считается сливаемым — M23.
6. `BLOCKED` пропускается, если проверки зелёные, — M21.
7. При отсутствии обязательных проверок список не читается — M17.
8. После неудачного `PUT` PR не перечитывается — M27, M28.
9. Команда сама ставит `merged` и `done` — M7.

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

Проверяется на отдельном тестовом репозитории после выкладки, с разрешения владельца. До этого ответы GitHub взяты из схемы и опытом не подтверждены.

1. Запрос GraphQL отдаёт все поля нормы п.3 с правами обычного `gh auth login`.
2. Ветка с обязательной проверкой, учётная запись администратора без запрета обхода: пока проверка не началась, `mergeStateStatus` — `BLOCKED` и команда отказывает. **Если GitHub отвечает `CLEAN`, ключ не включается нигде, и норма п.5 пересматривается.**
3. То же с ruleset, где эта запись в списке обхода.
4. Успешное слияние: `published_sha` — предок `main`, вершина `main` — merge commit, задача `done`.
5. `PUT` с чужим `sha` отклонён.

## Вне объёма

- Слияние без команды координатора, автослияние и очередь слияния GitHub.
- Squash и rebase.
- Слияние у провайдера `command`.
- Сообщение координатору, когда проверки прошли.
- Новые правила сторожа. Слить PR в обход можно и другими средствами, например через сам bb; запрещает это навык, как и раньше.
