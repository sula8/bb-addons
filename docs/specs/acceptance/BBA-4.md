# Приёмка BBA-4. Гонка за ветку распознаётся и в формулировке git 2.53

Релиз плагина `orchestrator`. Нормативный текст — [orchestrator.md](../orchestrator.md) r34.97, §5.6 п. 10 [new], и [orchestrator-release.md](../orchestrator-release.md) r11.44, §2 «Повтор публикации после обрыва». При расхождении этого договора со спекой верна спека. ADR не нужен: архитектура и контракты прежние.

> [!WARNING]
> Код по этому договору не начинается, пока спека не прошла `spec_review`.

## Дефект

1. **Тесты.** S2 и S3 в `release-publish-retry.test.ts` ждут у проигравшей отправки `cannot lock ref`. git 2.53 пишет другое, поэтому на 7a5866d проходят 26 тестов из 28. Сама публикация работает: она сверяется с удалённой веткой, а не с текстом.
2. **Плагин.** `fetchTargetBranch` повторяет `git fetch` по выражению `/cannot lock ref|lock ref|another process/i`. На git 2.53 оно гонку не узнаёт, и повтора нет. Поэтому `merge --mark-merged` отказывает с `git-failed`, выкладка в режиме `merged-upstream` на шаге 7 — с `release-refused`, а `reconcileUpstreamPass` пропускает проект до следующего прохода.

**Решение: `src/upstream.ts` нужно менять.**

## Проверено до кода

01.01.2027, `git version 2.53.0` (Ubuntu 26.04), временный каталог, чистые настройки git, `LC_ALL=C`. Порядок процессов задавали хуки, а не задержки. SHA и пути заменены.

**`git push`.** Две отправки одного коммита стоят в `pre-receive`. При обоих порядках первая завершается с кодом 0, вторая — с кодом 1:

```text
To <tmp>/remote.git
 ! [remote rejected] <head> -> main (incorrect old value provided)
error: failed to push some refs to '<tmp>/remote.git'
```

**`git fetch origin main`, ветка сдвинулась.** Оба процесса прочли старое значение `origin/main` и стоят в `uploadpack.packObjectsHook`. Победитель — код 0, проигравший — код 1, повторный `git fetch` — код 0. Текст один и тот же, получили оба одинаковый коммит или разные:

```text
From <tmp>/remote
 * branch            main       -> FETCH_HEAD
   <base>..<head>  main       -> origin/main
error: fetching ref refs/remotes/origin/main failed: incorrect old value provided
```

**`git fetch origin main`, замок занят.** Первый процесс стоит в `reference-transaction` и держит `refs/remotes/origin/main.lock`. Второй — код 1:

```text
error: fetching ref refs/remotes/origin/main failed: reference already exists
```

Первые два случая (отправка в порядке «первой проходит старая» и `fetch` с одним коммитом) повторены ещё по 20 раз: текст каждый раз тот же.

**Похожие отказы, которые гонкой со сдвигом ветки не являются:**

| Случай | Код | Текст |
|---|---|---|
| `push`, замок ветки занят | 1 | `! [remote rejected] main -> main (reference already exists)` |
| `push`, отказал хук | 1 | `! [remote rejected] main -> main (pre-receive hook declined)` |
| `push`, не fast-forward | 1 | `! [rejected]        main -> main (non-fast-forward)` |
| `fetch`, ветки нет | 128 | `fatal: couldn't find remote ref nope` |
| `fetch`, конфликт имён | 1 | `error: some local refs could not be updated; try running` … |

**Не проверено.** git 2.43 на этой машине нет. Его формулировка взята из r11.40 и [PLUG-609](PLUG-609.md), где её получили опытом.

## Файлы

Этап `code` меняет ровно три файла, `docs/**` не трогает. Исключение: уточнения строк 11 и 91 этого договора внесены коммитом кода b1377a4 по замечаниям `spec_review` и подтверждены этой редакцией. Пути — от `plugins/bb-plugin-orchestrator/`.

| Файл | Что меняется |
|---|---|
| `src/upstream.ts` | Выражение в `fetchTargetBranch` и комментарий к функции |
| `tests/release-publish-retry.test.ts` | `isLostRefRace` [new], проверки в S2 и S3, отрицательная проверка в `assertPublished` |
| `tests/upstream.test.ts` | F1–F5 |

**Не меняются:** `src/release.ts`, `src/merge.ts`, `src/watchdog.ts`, число повторов, сроки, аргументы `git fetch`, другие плагины.

## Контракт

**`fetchTargetBranch`.** К прежним вариантам добавляется один:

```ts
/cannot lock ref|lock ref|another process|fetching ref \S+ failed: (?:incorrect old value provided|reference already exists)/i
```

Префикс `fetching ref … failed:` обязателен: он привязывает оба текста к отказу записи ссылки в `git fetch`.

**`isLostRefRace(stderr, repo)`** [new] — помощник в тестовом файле. Возвращает `true` только для двух формулировок сдвига ветки `main`:

- git 2.43: `cannot lock ref 'refs/heads/main': is at <repo.head> but expected <repo.base>` — оба SHA полные и именно эти;
- git 2.53: строка `! [remote rejected] <repo.head> -> main (incorrect old value provided)`.

## Критерии: отправка

Число тестов в файле остаётся 28, по 20 повторов в S1–S3.

| № | Условие | Ожидание |
|---|---|---|
| S2 | Первой проходит старая отправка | У отправки насоса код 1 и `isLostRefRace` — `true`; дальше прежние проверки |
| S3 | Первой проходит отправка насоса | То же у старой отправки |
| R1 | В S2 до цикла — образцы строк | `true`: обе формулировки. `false`: три отказа `push` из таблицы выше; `cannot lock ref … Unable to create '….lock': File exists`; формулировка 2.43 с чужим SHA; формулировка 2.53 для другой ветки; формулировка 2.53 с чужим SHA; формулировка 2.53 с правильным `repo.head`, но другой причиной отказа; пустая строка |
| R2 | `assertPublished` | В сообщениях и комментариях нет ни `cannot lock ref`, ни `incorrect old value provided` |

Строка S2 в договоре PLUG-609 («с `cannot lock ref`») читается с этим уточнением.

## Критерии: `fetch`

F1–F3 идут на настоящем git через `fetchTargetBranch`. Обёртка считает вызовы и запоминает результаты. Настройки git изолированы (`GIT_CONFIG_GLOBAL` на временный файл, `GIT_CONFIG_NOSYSTEM=1`).

| № | Условие | Ожидание |
|---|---|---|
| F1 | Ветка сдвинулась внутри окна | Вызовов 2, коды 1 и 0. Первый вывод содержит `incorrect old value provided` или `cannot lock ref`. `origin/main` на новом коммите |
| F2 | `main.lock` есть при первом вызове и удалён перед вторым | Вызовов 2, коды 1 и 0. Возвращён результат второго вызова |
| F3 | `main.lock` остаётся | Вызовов ровно 2, возвращён результат второго вызова, как в F2 |
| F4 | Подставной `git`: три прежние формулировки и две новые, по одной | Каждая даёт 2 вызова |
| F5 | Подставной `git`: нет ветки; конфликт имён; `reference already exists` без префикса; `fetching ref <ссылка> failed: refname conflict`; код 0 с текстом гонки | Каждый случай — 1 вызов, результат без изменений |

**Как получить окно в F1.** `uploadpack.packObjectsHook` во временном глобальном файле настроек указывает на сценарий. При первом вызове тот сам выполняет `git fetch origin main` в той же копии, затем `exec "$@"`. К этому моменту внешний `fetch` уже прочёл старое значение. Перед вложенным `fetch` снимаются переменные из `git rev-parse --local-env-vars` и ставится `GIT_CONFIG_GLOBAL` без хука. Второго процесса и ожиданий в тесте нет. Черновик F1 и F2 прогнан на 7a5866d: в обоих один вызов и код 1, то есть на старом коде тесты красные.

## Мутации

Для каждой в отчёте — вывод упавшего теста; после проверки мутация убрана.

1. Прежнее выражение в `fetchTargetBranch` — падают F1, F2, F3, F4.
2. Повтор при любом ненулевом коде — F5.
3. Из нового варианта убран префикс `fetching ref … failed:` — F5.
4. `isLostRefRace` принимает любой `remote rejected`, ветка 2.43 сохранена — R1: падает отрицательный образец, он проверяется в начале S2.
5. `isLostRefRace` без формулировки 2.43 — R1; без формулировки 2.53 — R1, а на git 2.53 и S3.

## Проверки этапа `spec`

Из корня репозитория после локального коммита:

```text
node scripts/check-docs-emails.mjs
git diff --check 7a5866d...d58ee6b
git diff --name-only 7a5866d...d58ee6b
```

В списке только этот файл, `docs/specs/orchestrator.md` и `docs/specs/orchestrator-release.md`.

## Проверки этапа `code`

Из каталога плагина, на системном git 2.53:

```sh
node --experimental-strip-types --import ./tests/register-hooks.ts --test tests/release-publish-retry.test.ts tests/upstream.test.ts
npm run typecheck
npm test
```

Все команды завершаются с кодом 0. В `release-publish-retry.test.ts` проходят 28 тестов из 28. На каждое падение `npm test` — прогон того же теста на базе, результат — в отчёте.

## Стенд

Запрос `false_failed` из PLUG-609 на git 2.53 ничего не найдёт. Условие по тексту в нём заменяется на:

```sql
AND (error LIKE '%cannot lock ref%' OR error LIKE '%incorrect old value provided%')
```

## Вне объёма

- **Ветки отслеживания ещё нет.** Если два `git fetch` создают её одновременно, git 2.53 обоим возвращает код 0, и остаться может более старый коммит. По тексту это не распознать; следующий `git fetch` исправит.
- **Брошенный `.lock`.** После одного повтора отказ уходит наверх, как раньше. Замок плагин не удаляет.
- **Переведённые сообщения git.** Распознаются только английские, как и раньше.
