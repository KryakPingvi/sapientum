# 08. Статусы активности

|                                        |                                                   |
| -------------------------------------- | ------------------------------------------------- |
| Issue                                  | #5                                                |
| Раздел доски                           | 04 «Подготовка активности», 10 «Итоги активности» |
| Код                                    | `apps/api/src/modules/activities`                 |
| Подключение, поведение и HTTP-контракт | [docs/activities.md](../activities.md)            |

## 1. Таблица переходов и кто их делает

**Контекст.** Доска: «Статусы: Черновик → Запланирована → Идёт → Завершена» и команда организатора «Перевести активность в „Идёт“». Кто ставит «Запланирована», на доске не показано. «Завершена» относится к разделу 10.

**Решение.** Статусы `draft`, `planned`, `running`. Разрешённые переходы заданы таблицей в домене: `draft → planned`, `planned → draft`, `planned → running`. Право определяется целевым статусом: в `draft` и `planned` переводит составитель (`tasks.manage`), в `running` организатор (`tournament.manage`). Остальные переходы, включая повтор текущего статуса, дают `INVALID_TRANSITION`.

**Решили сами.** В «Запланирована» переводит составитель, когда задачи готовы, и он же возвращает активность в «Черновик», если нашёл ошибку.

**Обоснование.** У каждого целевого статуса ровно одна роль, поэтому право проверяется до чтения активности, в общем порядке блокировок. Таблица переходов и таблица ролей типизированы как `Record` по всем статусам: при добавлении `finished` в контракт компилятор потребует указать для него переходы и роль, а существующие переходы не меняются.

**Последствия.** Для `finished` (#15) достаточно добавить значение в `ACTIVITY_STATUSES`, строки в две таблицы домена и миграцию, которая заменит ограничение `activities_status`. Миграция 008 уже заменяет его так же: `DROP CONSTRAINT IF EXISTS` и `ADD CONSTRAINT`. Повторить 008 после появления `finished` нельзя: на первой завершённой активности `ADD CONSTRAINT … ('draft', 'planned', 'running')` упадёт, и сервис турнира не стартует. Поэтому стенд выполняет каждую миграцию один раз: под той же advisory-блокировкой `stand-migrations` он записывает имя выполненной миграции в таблицу `stand_migrations` и при следующем старте её пропускает, как обычные инструменты миграций (`scripts/stand/database.mjs`, тест `a second start does not run an applied migration again`).

**Реализация.** `domain/activity.ts` (`TRANSITIONS`, `STATUS_ACTOR`, `Activity.moveTo`), `ActivityService.changeStatus`, `008-activity-status.sql`, `packages/contracts/src/activities.ts`.

**Проверка.** `author plans a draft activity only when every task has a statement and answer`, `organizer starts only a planned activity and only while the tournament is started`, `a running activity cannot go back and its tasks stay frozen`.

## 2. Условия переходов

**Контекст.** Issue: в «Запланирована» только когда у всех задач есть формулировка и ответ; в «Идёт» только запланированную и только когда турнир идёт.

**Решение.** Перевод в `planned` считает задачи без формулировки или ответа под блокировкой строки активности; ненулевое число даёт `TASKS_INCOMPLETE`. Перевод в `running` спрашивает статус турнира через порт `ActivityTournamentDirectory`; всё, кроме `started`, даёт `TOURNAMENT_NOT_STARTED`, отсутствие турнира `TOURNAMENT_NOT_FOUND`. Статус турнира читается только для перевода в `running`.

**Обоснование.** Модуль активностей не читает таблицу турниров сам: статусом владеет модуль турниров. Порт подключается фабрикой на SQL-клиенте транзакции, как `TeamDependencyFactory`, и настоящий читатель держит строку турнира `FOR SHARE` до коммита. Турнир не сменит статус между проверкой и записью.

**Реализация.** `Activity.moveTo`, `ActivityService.changeStatus`, `PostgresActivityRepository.countIncompleteTasks`, `application/ports.ts`.

**Проверка.** `author plans a draft activity only when every task has a statement and answer`, `organizer starts only a planned activity and only while the tournament is started`.

## 3. Задачи заморожены вне черновика

**Контекст.** Issue: задачи меняются только в «Черновике», чтобы напечатанное не разошлось с тем, что проверяет жюри.

**Решение.** Запись и перестановка читают строку активности `FOR SHARE` и требуют `draft`, иначе `NOT_DRAFT`. Смена статуса читает ту же строку `FOR UPDATE`. Возврат в `draft` снова открывает правку.

**Обоснование.** Разделяемая блокировка не мешает двум составителям править разные задачи одновременно, но смена статуса ждёт уже начатые правки, а правка, начатая после, видит новый статус. Без блокировки правка могла бы проверить `draft`, а записать уже после перевода в `planned`.

**Реализация.** `Activity.requireDraft`, `ActivityService.writeTask`, `ActivityService.swapTasks`, `ActivityService.changeStatus`.

**Проверка.** `tasks are frozen outside draft and editable again after the author returns the activity to draft`, `an edit waits for planning that holds the activity and then finds the tasks frozen`. Второй тест держит транзакцию перевода в `planned` открытой, по `pg_stat_activity` убеждается, что правка ждёт строку активности, и только потом отпускает перевод. Если правка читает активность без `FOR SHARE`, тест падает; без проверки `requireDraft` падают оба теста.

## 4. Журнал переходов

**Контекст.** Issue: каждый переход попадает в журнал активности.

**Решение.** Таблица `activity_journal`: порядковый номер, активность, кто, когда, из какого статуса, в какой. Запись идёт в той же транзакции, что и смена статуса, поэтому откат перехода откатывает и запись журнала. `UPDATE` статуса содержит условие на прежний статус, и хранилище отклоняет устаревший переход. Журнал читают составитель и организатор турнира, постранично: `limit` 1–100, курсор `after` по порядковому номеру.

**Обоснование.** Переходы `draft ↔ planned` могут повторяться сколько угодно, поэтому журнал не отдаётся целиком. Порядковый номер, а не время, задаёт однозначный порядок записей.

**Реализация.** `008-activity-status.sql`, `PostgresActivityJournal`, `PostgresActivityRepository.updateStatus`, `ActivityService.journal`.

**Проверка.** `every status transition is journaled with actor, time and both statuses`, `storage rejects a status change from a stale status`, `HTTP adapter changes status and reads the journal for the session principal`.

## 5. Чтение для приёма бланков и проверки

**Контекст.** Следующие модули того же сервиса принимают бланки только в `running` и показывают жюри формулировку и эталонный ответ.

**Решение.** Модуль экспортирует `readPostgresActivityState(sql, tournamentId, activityId)` с `FOR SHARE` до коммита вызывающей транзакции и `readPostgresActivityTask(sql, tournamentId, activityId, code)`. Обе функции ищут активность только внутри указанного турнира. Права проверяет вызывающий модуль.

**Обоснование.** Это тот же приём, что `requirePostgresStaffPermission`: проверка выполняется в транзакции потребителя, и статус активности не меняется, пока бланк записывается. Для будущего перевода в `finished` это значит, что завершение дождётся бланков, принятых до него.

**Реализация.** `infrastructure/postgres-activity-store.ts`, `activities/index.ts`.

**Проверка.** `other modules read activity state with a share lock and task content by code`. Тест держит транзакцию читателя открытой и убеждается, что смена статуса из другого соединения ждёт её.
