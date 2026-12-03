# 05. Статусы турнира

|                                        |                                          |
| -------------------------------------- | ---------------------------------------- |
| Issue                                  | #12                                      |
| Раздел доски                           | 01 «Создание турнира»                    |
| Код                                    | `apps/api/src/modules/tournaments`       |
| Подключение, поведение и HTTP-контракт | [docs/tournaments.md](../tournaments.md) |

## 1. Таблица допустимых переходов в домене и в базе

**Контекст.** Доска задаёт путь «Черновик → Регистрация → Регистрация закрыта → Турнир идёт → Завершён». Issue разрешает назад только переход из «Регистрация закрыта» в «Регистрация».

**Решение.** Статусы перечислены в контракте `TOURNAMENT_STATUSES`. Допустимые переходы заданы одной таблицей `NEXT_STATUSES` в `domain/tournament.ts`, операция `Tournament.moveTo` проверяет переход и возвращает новый снимок турнира вместе с записью журнала. Ограничение `CHECK` таблицы `tournament_transitions` повторяет те же пять пар.

**Обоснование.** Правило живёт рядом с изменением турнира, сценарий его не дублирует. Ограничение базы ловит запись перехода в обход домена.

**Решили сами.** Запрос перехода задаёт целевой статус (`{ "status": "registration-closed" }`), а не номер версии. Из любого статуса разрешён не больше чем один переход в каждый целевой статус, и повтор того же перехода всегда запрещён. Поэтому повторное нажатие или запрос с устаревшего экрана получает `INVALID_TRANSITION`, а не меняет турнир второй раз. Версия не нужна клиенту, и публичный GET её не отдаёт.

**Реализация.** `packages/contracts/src/tournaments.ts`, `domain/tournament.ts`, `migrations/005-tournaments.sql`.

**Проверка.** `tournament goes forward through every status and returns only from closed to opened registration`, `storage rejects stale versions, failures roll back the status and unrelated SQL errors stay intact`.

## 2. Журнал переходов

**Контекст.** Issue: журнал турнира хранит, кто, когда и в какой статус перевёл.

**Решение.** Каждый переход увеличивает версию турнира и добавляет строку `tournament_transitions`: версия после перехода, исходный и новый статус, `actor_id`, время. Первичный ключ `(tournament_id, version)`. Обновление турнира и запись журнала идут в одной транзакции.

**Обоснование.** По журналу восстанавливается вся история, включая возвраты к регистрации. Первичный ключ по версии не даёт записать два перехода из одного состояния.

**Решили сами.** Создание черновика в журнал не пишется: в этой задаче у него нет автора, время создания хранится в `created_at`. Журнал пока только пишется; экрана с ним нет ни на доске, ни в issue.

**Реализация.** `TournamentService.changeStatus`, `PostgresTournamentJournal`, `005-tournaments.sql`.

**Проверка.** `tournament goes forward through every status and returns only from closed to opened registration`, `transition records who and when, and the stored version follows the journal`.

## 3. Переводит только организатор этого турнира

**Контекст.** Критерий приёмки issue. Права турнира ведёт модуль оргкомитета.

**Решение.** Сценарий сначала вызывает `requirePostgresStaffPermission(sql, tournamentId, actorId, 'tournament.manage')` на SQL-клиенте своей транзакции, затем читает турнир. Организатор берётся из `principal` проверенной сессии.

**Обоснование.** Так же устроено подтверждение команды. Исключение организатора ждёт уже допущенный переход, а после исключения новые переходы запрещены. Таблица соответствия ролей правам остаётся в модуле оргкомитета.

**Реализация.** `infrastructure/postgres-tournament-store.ts`, `http/tournament-routes.ts`.

**Проверка.** `only an active organizer of this tournament changes its status`, `public HTTP status needs no session and transitions trust only the session principal`.

## 4. Блокировка строки турнира

**Контекст.** Два организатора могут нажать одну кнопку одновременно. Регистрацию могут закрыть, пока руководитель отправляет заявку. Турнир могут завершить, пока активность запускается.

**Решение.** Переход читает строку турнира `FOR UPDATE`. Порт модуля команд `TournamentDirectory` реализует `PostgresTournamentRegistration`, читатель статуса для других модулей `readPostgresTournamentStatus`; оба читают строку `FOR SHARE` на SQL-клиенте вызывающей транзакции. Обновление дополнительно проверяет версию (`VERSION_CONFLICT`).

**Обоснование.** Переходы одного турнира идут по очереди, второй видит уже новый статус и отклоняется понятной ошибкой. Подачи заявок не мешают друг другу, потому что shared-блокировки совместимы. Закрытие регистрации ждёт уже допущенные подачи, а подача после закрытия получает `REGISTRATION_CLOSED`. Порядок блокировок совпадает с подтверждением команды: сначала оргкомитет, затем турнир, поэтому взаимной блокировки нет.

**Последствия.** Модуль активностей должен проверять статус через `readPostgresTournamentStatus` в той же транзакции, где запускает активность. Пока его транзакция открыта, турнир нельзя завершить. Долгие операции под этой блокировкой задержат переход.

**Реализация.** `infrastructure/postgres-tournament-store.ts`, `index.ts`.

**Проверка.** `concurrent duplicate transitions are serialized by the tournament row lock`, `closing registration waits for an admitted team application, later applications are rejected`, `status reader for other modules holds the status until commit and reports missing tournaments`. Тесты останавливают первую транзакцию и по `pg_stat_activity` проверяют, что вторая ждёт блокировку. Без `FOR UPDATE` первый тест падает (второй переход получает `VERSION_CONFLICT`), без `FOR SHARE` падают два других.

## 5. Создание турнира вне задачи

**Контекст.** Issue: создание турнира и права уровня платформы в задачу не входят, на стенде турнир заводится заготовкой.

**Решение.** `TournamentService.createDraft({ id, name })` создаёт турнир в `draft` с версией 1. HTTP-маршрута нет. Повтор идентификатора даёт `ALREADY_EXISTS`, другие ошибки базы передаются дальше без изменений.

**Обоснование.** Тестам и стенду нужен настоящий турнир в таблице, а не заглушка. Публичное создание требует прав уровня платформы, которых ещё нет.

**Реализация.** `TournamentService.createDraft`, `PostgresTournamentRepository.insert`.

**Проверка.** `drafts validate name and identifier, transitions validate input and missing tournaments`, `storage rejects stale versions, failures roll back the status and unrelated SQL errors stay intact`.

## 6. Публичный статус и HTTP

**Контекст.** Статус турнира видят все, кто открывает страницу события. Ошибки должны совпадать с соседними модулями.

**Решение.** `GET /tournaments/:id` без сессии возвращает `PublicTournamentDto`: `id`, `name`, `status`. `POST /tournaments/:id/status` требует сессию и возвращает `TournamentDto`. Коды ошибок и форма `{ code, message }` такие же, как у оргкомитета и команд; ошибки оргкомитета, кроме `FORBIDDEN`, и ошибки базы не превращаются в ответ пользователю.

**Реализация.** `http/tournament-routes.ts`, `TournamentService.getPublic`.

**Проверка.** `public HTTP status needs no session and transitions trust only the session principal`, `tournament HTTP adapter maps validation and domain errors and rethrows infrastructure failures`.
