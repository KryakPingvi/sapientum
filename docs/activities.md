# Активность, задачи и статусы

Модуль `apps/api/src/modules/activities` реализует issue #4 и #5, раздел 04 доски: организатор заводит активность турнира, составитель вносит задачи и меняет их местами, активность проходит статусы «Черновик», «Запланирована», «Идёт». Решения и допущения описаны в [decisions/07-activities.md](decisions/07-activities.md) и [decisions/08-activity-status.md](decisions/08-activity-status.md).

## Поведение

- Активность создаёт организатор турнира (право `tournament.manage`). Он задаёт название и тип: `bonuses` (Бонусы), `domino` (Домино) или `crosses` (Крестики-нолики). Лабиринт не поддерживается.
- Новая активность получает статус `draft` и сразу все ячейки задач своего типа:
  - Бонусы: `3-1` … `3-8`, `4-1` … `4-8`, `5-1` … `5-8`, всего 24;
  - Домино: `0-0` … `6-6`, первое число не меньше второго, всего 28, порядок `0-0`, `1-0`, `1-1`, `2-0` и далее до `6-6`;
  - Крестики-нолики: `A1` … `E5`, всего 25, по строкам.
- Добавить или удалить ячейку нельзя: команды для этого нет, а база отклоняет код вне набора типа и повтор кода.
- Составитель турнира (право `tasks.manage`) вносит формулировку и ответ задачи. Оба поля обязательны, краевые пробелы удаляются. Формулировка до 4000 символов, ответ до 1000, нулевой символ запрещён.
- Составитель меняет две задачи местами. Коды остаются на своих местах, формулировки и ответы переезжают. Пустую ячейку можно поменять с заполненной.
- У каждой задачи есть номер версии, на старте 1. Запись и перестановка передают ожидаемую версию каждой затронутой задачи. Если задачу успел изменить другой составитель, операция возвращает `VERSION_CONFLICT`, ничего не меняя.
- Формулировки и ответы видят только составитель и организатор этого турнира. Остальным, включая гостей без сессии, доступны название, тип и статус.

## Статусы

| Переход               | Кто         | Условие                                |
| --------------------- | ----------- | -------------------------------------- |
| `draft` → `planned`   | составитель | у всех задач есть формулировка и ответ |
| `planned` → `draft`   | составитель | нет                                    |
| `planned` → `running` | организатор | турнир в статусе `started`             |

- Других переходов нет. Из `running` назад не вернуть, из `draft` сразу в `running` нельзя. Запрещённый переход даёт `INVALID_TRANSITION`.
- Задачи меняются только в `draft`. Запись и перестановка в другом статусе дают `NOT_DRAFT`.
- Каждый переход записывается в журнал активности: кто, когда, из какого статуса, в какой. Неудачная попытка в журнал не попадает. Журнал читают составитель и организатор турнира.
- Статус `finished` («Завершена») относится к разделу 10 доски и будет добавлен в #15.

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

### Для других модулей сервиса турнира

Модуль экспортирует две функции, которые работают на SQL-клиенте транзакции вызывающего:

- `readPostgresActivityState(sql, tournamentId, activityId)` возвращает `{ type, status }` или `null`. Строка активности остаётся под `FOR SHARE` до коммита: пока приём бланка проверяет статус `running` и записывает бланк, статус активности не сменится.
- `readPostgresActivityTask(sql, tournamentId, activityId, code)` возвращает `{ statement, answer }` или `null`, если такой задачи в активности этого турнира нет. Права вызывающий проверяет сам: жюри получает формулировку и ответ при проверке бланка.

### Порядок блокировок

Все операции берут блокировки в одном порядке: оргкомитет → турнир → активность → задачи. Это часть общего порядка сервиса турнира, см. [locks.md](locks.md). Это разделяемая блокировка оргкомитета турнира, строка турнира (создание активности, публичный список и перевод в `running`), строка активности, строки задач в порядке кода. Правка задач держит строку активности `FOR SHARE`, смена статуса `FOR UPDATE`, поэтому смена статуса ждёт начатые правки, а правка, пришедшая позже, видит новый статус.

Смена статуса турнира (`TournamentService.changeStatus`) идёт по тому же порядку: разделяемая блокировка оргкомитета, затем строка турнира `FOR NO KEY UPDATE`. Активности и задачи она не трогает. Поэтому запуск активности и смена статуса турнира могут встретиться только на строке турнира, и обратного порядка (турнир держит активность и ждёт турнир) нет. Кто первым взял строку турнира, тот и проходит первым: завершение турнира ждёт уже допущенный запуск, а запуск, пришедший во время завершения, дожидается его коммита и получает `TOURNAMENT_NOT_STARTED`. Это проверяет тест `activity launch and tournament status change wait for each other on the tournament row`. Если смена статуса турнира когда-нибудь начнёт менять активности (например, завершать их вместе с турниром), она должна брать строки активностей после строки турнира.

## HTTP-контракт

Адаптер не поднимает сервер и не разбирает JSON. Сервер передаёт `principal: { userId }` из проверенной сессии или `null`. Поля `actorId`, `createdBy` и подобные в теле запроса игнорируются.

| Метод | Путь                                         | Кто                                          | Данные                                                                       | Результат                     |
| ----- | -------------------------------------------- | -------------------------------------------- | ---------------------------------------------------------------------------- | ----------------------------- |
| GET   | `/tournaments/:id/activities`                | все, черновик турнира только его организатор | `?limit=1..100`, по умолчанию 50; `?after=<id>`                              | 200, `PublicActivityPage`     |
| GET   | `/tournaments/:id/activities/:activityId`    | все, черновик турнира только его организатор |                                                                              | 200, `PublicActivityDto`      |
| POST  | `/tournaments/:id/activities`                | организатор                                  | `{ "name": "Бонусы", "type": "bonuses" }`                                    | 201, `ActivityDto`            |
| GET   | `/tournaments/:id/activities/:a/tasks`       | составитель, организатор                     |                                                                              | 200, `ActivityDto` с задачами |
| PUT   | `/tournaments/:id/activities/:a/tasks/:code` | составитель                                  | `{ "statement": "…", "answer": "…", "expectedVersion": 1 }`                  | 200, `ActivityTaskDto`        |
| POST  | `/tournaments/:id/activities/:a/swap`        | составитель                                  | `{ "first": "3-1", "second": "5-8", "firstVersion": 1, "secondVersion": 1 }` | 200, две `ActivityTaskDto`    |
| POST  | `/tournaments/:id/activities/:a/status`      | по таблице статусов                          | `{ "status": "planned" }`                                                    | 200, `PublicActivityDto`      |
| GET   | `/tournaments/:id/activities/:a/journal`     | составитель, организатор                     | `?limit=1..100`, по умолчанию 50; `?after=<nextCursor>`                      | 200, `ActivityJournalPage`    |

Типы лежат в `packages/contracts/src/activities.ts` (`@sapientum/contracts/activities`).

Ошибки: 400 `INVALID_INPUT`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 404 `NOT_FOUND`, `TOURNAMENT_NOT_FOUND`, `TASK_NOT_FOUND`; 405 `METHOD_NOT_ALLOWED`; 409 `TOURNAMENT_FINISHED`, `VERSION_CONFLICT`, `NOT_DRAFT`, `INVALID_TRANSITION`, `TASKS_INCOMPLETE`, `TOURNAMENT_NOT_STARTED`. Ошибки базы и других модулей, кроме отказа в праве, не превращаются в ответ и уходят серверу.
