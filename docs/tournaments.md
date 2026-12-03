# Статусы турнира

Модуль `apps/api/src/modules/tournaments` реализует issue #12, раздел 01 доски: путь турнира от черновика до завершения и переходы, которые выполняет организатор. Решения и допущения описаны в [decisions/05-tournament-status.md](decisions/05-tournament-status.md).

## Поведение

- Статусы: `draft` (черновик), `registration-opened` (регистрация), `registration-closed` (регистрация закрыта), `started` (турнир идёт), `finished` (завершён).
- Допустимые переходы:

  | Из                    | В                                   |
  | --------------------- | ----------------------------------- |
  | `draft`               | `registration-opened`               |
  | `registration-opened` | `registration-closed`               |
  | `registration-closed` | `registration-opened` или `started` |
  | `started`             | `finished`                          |
  | `finished`            | нет переходов                       |

- Назад можно вернуться только из `registration-closed` в `registration-opened`: регистрацию могли закрыть по ошибке.
- Статус меняет только действующий организатор этого турнира (право `tournament.manage`). Администратор без роли организатора, организатор другого турнира и исключённый организатор получают 403.
- Каждый переход увеличивает версию турнира на единицу и пишет строку журнала: версия, из какого статуса, в какой, кто и когда. Запись турнира и строка журнала фиксируются одной транзакцией.
- Заявку команды можно подать только в статусе `registration-opened`. Подтвердить заявку можно в любом статусе, кроме `finished`. Это обеспечивает адаптер `PostgresTournamentRegistration` для модуля команд.
- Переход передаёт версию, которую видел организатор. Если турнир с тех пор менялся, ответ `VERSION_CONFLICT`: запоздавший клик не закроет регистрацию, которую уже закрыли и снова открыли.
- Черновик виден только организатору этого турнира, остальные получают 404.
- Активность можно запустить только в статусе `started`. Модуль активностей проверяет это через `readPostgresTournamentStatus` (ветка статусов активности, #5).
- Турнир нельзя завершить, пока у него есть активность в статусе `running`: ответ 409 `ACTIVITIES_RUNNING`. Число идущих активностей модуль турниров узнаёт через порт `TournamentActivities`, его реализует `PostgresTournamentActivities` модуля активностей.
- Создания турнира через HTTP нет. `TournamentService.createDraft({ id, name })` заводит турнир в `draft` для тестов и заготовки стенда. Название: 1–200 символов после удаления краевых пробелов, без нулевого символа. Повтор идентификатора даёт `ALREADY_EXISTS`.

## Подключение

Миграции применяются по порядку: `001-staff.sql`, `002-teams.sql`, `005-tournaments.sql`, `006-team-blocks.sql`. Модулю турниров нужна миграция `005`, а для запрета завершения при идущей активности ещё `007-activities.sql` и `008-activity-status.sql`; права он проверяет через модуль оргкомитета; `006` нужна модулю команд из примера, потому что его запросы читают блокировки.

```ts
import { randomUUID } from 'node:crypto';
import { PostgresDatabase } from './infrastructure/postgres.js';
import { PostgresTournamentActivities } from './modules/activities/index.js';
import { PostgresTeamStore, TeamService } from './modules/teams/index.js';
import {
  PostgresTournamentRegistration,
  PostgresTournamentStore,
  TournamentService,
  createTournamentRoutes,
} from './modules/tournaments/index.js';

const database = new PostgresDatabase({ connectionString: process.env.DATABASE_URL });
const runtime = { newId: randomUUID, now: () => new Date().toISOString() };
const tournaments = new TournamentService(
  new PostgresTournamentStore(database, (sql) => ({ activities: new PostgresTournamentActivities(sql) })),
  runtime,
);
await tournaments.createDraft({ id: 'demo', name: 'Турнир 5 класса' });
const handleTournamentRequest = createTournamentRoutes(tournaments);

const teams = new TeamService(
  new PostgresTeamStore(database, (sql) => ({
    accounts: accountDirectory(sql),
    tournaments: new PostgresTournamentRegistration(sql),
  })),
  runtime,
);
```

`accountDirectory` в примере обозначает каталог аккаунтов. На локальном стенде модуль подключён в `scripts/stand/tournament-service.mjs`: демотурнир `demo` заводится при первом запуске и сразу открывает регистрацию, на странице проверки есть раздел «Статус турнира».

### Что модуль отдаёт другим модулям сервиса турнира

- `PostgresTournamentRegistration(sql)` реализует порт `TournamentDirectory` модуля команд. `registration(id)` возвращает `null` для отсутствующего турнира и `{ open, finished }`: `open` истинно только в `registration-opened`, `finished` только в `finished`. `visible(id, viewerId)` отвечает, виден ли турнир в публичных ответах, без блокировки строки.
- `readPostgresTournamentVisible(sql, tournamentId, viewerId)` задаёт единственное правило видимости: отсутствующий турнир не виден никому, черновик виден только организатору этого турнира, остальные статусы видны всем. Его используют страница турнира, список команд и публичные ответы об активностях.
- `readPostgresTournamentStatus(sql, tournamentId)` возвращает статус или `null`.

`registration` и `readPostgresTournamentStatus` читают строку турнира с `FOR SHARE` на переданном `sql`, поэтому статус не меняется до коммита транзакции вызывающего модуля. Переход берёт ту же строку с `FOR NO KEY UPDATE` и ждёт, пока такие транзакции завершатся. Общий порядок блокировок: [locks.md](locks.md).

## HTTP-контракт

Адаптер не запускает сервер и не разбирает JSON. Сервер передаёт `principal: { userId }` из проверенной сессии или `null`. Для GET сессия не нужна.

| Метод | Путь                      | Данные                                                      | Результат                  |
| ----- | ------------------------- | ----------------------------------------------------------- | -------------------------- |
| GET   | `/tournaments/:id`        | нет                                                         | 200, `PublicTournamentDto` |
| POST  | `/tournaments/:id/status` | `{ "status": "registration-closed", "expectedVersion": 3 }` | 200, `TournamentDto`       |

`PublicTournamentDto` содержит только `id`, `name`, `status`, `version`. `TournamentDto` дополнительно содержит `createdAt`, `statusChangedAt` и возвращается организатору после перехода. В теле POST учитываются только `status` и `expectedVersion`; `actorId` и другие поля игнорируются, организатор берётся из сессии.

Ошибки имеют форму `{ code, message }`; у ошибок маршрутизации и отсутствия сессии может быть только `code`.

| HTTP | Коды                                     | Причина                                                     |
| ---- | ---------------------------------------- | ----------------------------------------------------------- |
| 400  | `INVALID_INPUT`                          | Неизвестный статус, тело не объект, плохой ID или URL       |
| 401  | `UNAUTHENTICATED`                        | Переход без сессии                                          |
| 403  | `FORBIDDEN`                              | Нет действующей роли организатора этого турнира             |
| 404  | `NOT_FOUND`                              | Нет турнира или маршрута                                    |
| 405  | `METHOD_NOT_ALLOWED`                     | Неподдерживаемый метод известного маршрута                  |
| 409  | `INVALID_TRANSITION`, `VERSION_CONFLICT` | Переход не разрешён из текущего статуса или строка изменена |
| 409  | `ACTIVITIES_RUNNING`                     | Завершение турнира, пока идёт активность                    |

Права проверяются до чтения турнира, поэтому посторонний пользователь получает 403 и для несуществующего турнира. Непредвиденные ошибки БД передаются серверу.

## Транзакции и конкуренция

Переход выполняется в одной транзакции: блокировка оргкомитета в режиме shared и проверка права, затем `SELECT ... FOR UPDATE` строки турнира, условный `UPDATE` по версии и строка журнала. Порядок блокировок тот же, что у подтверждения команды: сначала оргкомитет, потом турнир. Подача заявки берёт только строку турнира.

Два одинаковых перехода с разных соединений выполняются по очереди. Второй читает уже новый статус и получает `INVALID_TRANSITION`. Условный `UPDATE` по версии и первичный ключ журнала `(tournament_id, version)` не дают записать два перехода с одной версии, даже если блокировку кто-то забудет. Ограничение `CHECK` журнала допускает только пары статусов из таблицы выше.

## Проверки

`apps/api/tests/tournaments.test.ts` проверяет весь путь со всеми запрещёнными переходами на каждом шаге, журнал, права, конкурентные переходы, закрытие регистрации во время подачи заявки, читателя статуса, проверку входных данных, откат и HTTP-контракт. Конкурентные тесты останавливают первую транзакцию и через `pg_stat_activity` убеждаются, что вторая ждёт блокировку.
