# Активность, задачи и статусы

Модуль `apps/api/src/modules/activities` реализует issue #4 и #5, раздел 04 доски: организатор заводит активность турнира, составитель вносит задачи и меняет их местами, активность проходит статусы «Черновик», «Запланирована», «Идёт». Решения и допущения описаны в [decisions/07-activities.md](decisions/07-activities.md) и [decisions/08-activity-status.md](decisions/08-activity-status.md).

## Поведение

- Активность создаёт организатор турнира (право `tournament.manage`). Он задаёт название и тип: `bonuses` (Бонусы), `domino` (Домино), `crosses` (Крестики-нолики) или `labyrinth` (Лабиринт).
- Новая активность получает статус `draft` и сразу все ячейки задач своего типа:
  - Бонусы: `3-1` … `3-8`, `4-1` … `4-8`, `5-1` … `5-8`, всего 24;
  - Домино: `0-0` … `6-6`, первое число не меньше второго, всего 28, порядок `0-0`, `6-6`, `6-5` и далее вниз до `1-0`, как в тай-брейке;
  - Крестики-нолики: `A1` … `E5`, всего 25, по строкам;
  - Лабиринт: те же `A1` … `E5`, всего 25.
- Добавить или удалить ячейку нельзя: команды для этого нет, а база отклоняет код вне набора типа и повтор кода.
- Составитель турнира (право `tasks.manage`) вносит формулировку и ответ задачи. Оба поля обязательны, краевые пробелы удаляются. Формулировка до 4000 символов, ответ до 1000, нулевой символ запрещён.
- Составитель меняет две задачи местами. Коды остаются на своих местах, формулировки и ответы переезжают. Пустую ячейку можно поменять с заполненной.
- У каждой задачи есть номер версии, на старте 1. Запись и перестановка передают ожидаемую версию каждой затронутой задачи. Если задачу успел изменить другой составитель, операция возвращает `VERSION_CONFLICT`, ничего не меняя.
- Формулировки и ответы видят только составитель и организатор этого турнира. Остальным, включая гостей без сессии, доступны название, тип и статус.

## Статусы

| Переход                | Кто         | Условие                                |
| ---------------------- | ----------- | -------------------------------------- |
| `draft` → `planned`    | составитель | у всех задач есть формулировка и ответ |
| `planned` → `draft`    | составитель | нет                                    |
| `planned` → `running`  | организатор | турнир в статусе `started`             |
| `running` → `finished` | организатор | нет                                    |

- Других переходов нет. Из `running` назад не вернуть, из `finished` переходов нет, из `draft` сразу в `running` нельзя. Запрещённый переход даёт `INVALID_TRANSITION`.
- Задачи меняются только в `draft`. Запись и перестановка в другом статусе дают `NOT_DRAFT`.
- Каждый переход записывается в журнал активности: кто, когда, из какого статуса, в какой. Неудачная попытка в журнал не попадает. Журнал читают составитель и организатор турнира.
- После `finished` бланки не принимаются, а таблица активности показывает рейтинг ([results.md](results.md)).
- У активности Бонусов есть набор бонусов: новая получает `DEFAULT_BONUSES`, составитель меняет его только в `draft` (иначе `NOT_DRAFT`), набор проверяет `isBonusSet`. По набору приём принимает коды бланков, а итоги считают очки.

## Подключение

Миграции применяются по порядку: `001-staff.sql`, `005-tournaments.sql`, `007-activities.sql`, `008-activity-status.sql`. Модуль проверяет права через `requirePostgresStaffPermission` модуля оргкомитета в той же транзакции.

Каталог турниров передаётся фабрикой, привязанной к SQL-клиенту текущей транзакции, так же как в модуле команд. Обе функции экспортирует модуль турниров:

```ts
import { randomUUID } from 'node:crypto';
import { ActivityService, PostgresActivityStore, createActivityRoutes } from './modules/activities/index.js';
import type { ActivityDependencyFactory } from './modules/activities/index.js';
import { readPostgresTournamentStatus, readPostgresTournamentVisible } from './modules/tournaments/index.js';

const dependencies: ActivityDependencyFactory = (sql) => ({
  tournaments: {
    status: (tournamentId) => readPostgresTournamentStatus(sql, tournamentId),
    visible: (tournamentId, viewerId) => readPostgresTournamentVisible(sql, tournamentId, viewerId),
  },
});
const service = new ActivityService(new PostgresActivityStore(database, dependencies), {
  newId: randomUUID,
  now: () => new Date().toISOString(),
});
const handleActivityRequest = createActivityRoutes(service);
```

`ActivityTournamentDirectory.status(tournamentId)` возвращает статус турнира (тип `TournamentStatus` из `@sapientum/contracts/tournaments`) или `null` и держит строку турнира `FOR SHARE` до коммита. Создание активности требует существующего и не завершённого турнира. `visible(tournamentId, viewerId)` отвечает публичным путям без блокировки строки: черновик турнира видит только его организатор, остальным список и карточка отвечают 404 `TOURNAMENT_NOT_FOUND`. Тесты используют те же функции и настоящую таблицу `tournaments`. Перевод в `running` требует `started`.

### Порядок блокировок

Все операции берут блокировки в одном порядке: оргкомитет → турнир → активность → задачи. Это часть общего порядка сервиса турнира, см. [locks.md](locks.md). Это разделяемая блокировка оргкомитета турнира, строка турнира `FOR SHARE` (создание активности и перевод в `running`), строка активности, строки задач в порядке кода `FOR NO KEY UPDATE`. Публичный список и карточка читают турнир без блокировки, через `visible`. Правка задач держит строку активности `FOR SHARE`, смена статуса `FOR NO KEY UPDATE`, поэтому смена статуса ждёт начатые правки, а правка, пришедшая позже, видит новый статус.

Смена статуса турнира (`TournamentService.changeStatus`) идёт по тому же порядку: разделяемая блокировка оргкомитета, затем строка турнира `FOR NO KEY UPDATE`. Активности она только считает без блокировки: завершение турнира отклоняется с `ACTIVITIES_RUNNING`, пока идёт хотя бы одна. Поэтому запуск активности и смена статуса турнира могут встретиться только на строке турнира, и обратного порядка (турнир держит активность и ждёт турнир) нет. Кто первым взял строку турнира, тот и проходит первым: завершение турнира ждёт уже допущенный запуск и после его коммита получает `ACTIVITIES_RUNNING`, а запуск, пришедший во время завершения, дожидается его коммита и получает `TOURNAMENT_NOT_STARTED`. Это проверяет тест `a tournament finish waits for an admitted activity launch and is refused while the activity runs`. Если смена статуса турнира когда-нибудь начнёт менять активности (например, завершать их вместе с турниром), она должна брать строки активностей после строки турнира.

## HTTP-контракт

Адаптер не поднимает сервер и не разбирает JSON. Сервер передаёт `principal: { userId }` из проверенной сессии или `null`. Поля `actorId`, `createdBy` и подобные в теле запроса игнорируются.

| Метод | Путь                                         | Кто                                          | Данные                                                                       | Результат                     |
| ----- | -------------------------------------------- | -------------------------------------------- | ---------------------------------------------------------------------------- | ----------------------------- |
| GET   | `/tournaments/:id/activities`                | все, черновик турнира только его организатор | `?limit=1..100`, по умолчанию 50; `?after=<id>`                              | 200, `PublicActivityPage`     |
| GET   | `/tournaments/:id/activities/:activityId`    | все, черновик турнира только его организатор |                                                                              | 200, `PublicActivityCardDto`  |
| POST  | `/tournaments/:id/activities`                | организатор                                  | `{ "name": "Бонусы", "type": "bonuses" }`                                    | 201, `ActivityDto`            |
| GET   | `/tournaments/:id/activities/:a/tasks`       | составитель, организатор                     |                                                                              | 200, `ActivityDto` с задачами |
| PUT   | `/tournaments/:id/activities/:a/tasks/:code` | составитель                                  | `{ "statement": "…", "answer": "…", "expectedVersion": 1 }`                  | 200, `ActivityTaskDto`        |
| POST  | `/tournaments/:id/activities/:a/swap`        | составитель                                  | `{ "first": "3-1", "second": "5-8", "firstVersion": 1, "secondVersion": 1 }` | 200, две `ActivityTaskDto`    |
| PUT   | `/tournaments/:id/activities/:a/bonuses`     | составитель                                  | `{ "bonuses": [{ "operation": "add", "value": 2, "count": 6 }] }`            | 200, `ActivityDto`            |
| POST  | `/tournaments/:id/activities/:a/status`      | по таблице статусов                          | `{ "status": "planned" }`                                                    | 200, `PublicActivityDto`      |
| GET   | `/tournaments/:id/activities/:a/journal`     | составитель, организатор                     | `?limit=1..100`, по умолчанию 50; `?after=<nextCursor>`                      | 200, `ActivityJournalPage`    |

Типы лежат в `packages/contracts/src/activities.ts` (`@sapientum/contracts/activities`).

Ошибки: 400 `INVALID_INPUT`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 404 `NOT_FOUND`, `TOURNAMENT_NOT_FOUND`, `TASK_NOT_FOUND`; 405 `METHOD_NOT_ALLOWED`; 409 `TOURNAMENT_FINISHED`, `VERSION_CONFLICT`, `NOT_DRAFT`, `INVALID_TRANSITION`, `TASKS_INCOMPLETE`, `TOURNAMENT_NOT_STARTED`. Ошибки базы и других модулей, кроме отказа в праве, не превращаются в ответ и уходят серверу.
