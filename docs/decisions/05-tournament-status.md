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

**Решили сами.** Запрос перехода передаёт целевой статус и версию, которую видел организатор: `{ "status": "registration-closed", "expectedVersion": 3 }`, как при смене ролей в оргкомитете. Если версия в базе другая, переход получает `VERSION_CONFLICT`. Одного целевого статуса мало: пара «регистрация открыта ↔ закрыта» образует цикл. Организатор A закрывает и снова открывает регистрацию, а запоздавший клик B с экрана, где регистрация была открыта, закрыл бы её ещё раз. По версии такой клик отклоняется. Публичный GET отдаёт версию, чтобы страница могла её отправить.

Критерий #12 про активность («активность можно запустить только в статусе `started`») закрывается в ветке статусов активности (#5): там запуск читает статус через `readPostgresTournamentStatus`.

**Реализация.** `packages/contracts/src/tournaments.ts`, `domain/tournament.ts`, `migrations/005-tournaments.sql`.

**Проверка.** `tournament goes forward through every status and returns only from closed to opened registration`, `a stale click cannot repeat a transition after the status went round the open and closed cycle`, `storage rejects stale versions, failures roll back the status and unrelated SQL errors stay intact`.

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

**Решение.** Переход читает строку турнира `FOR NO KEY UPDATE`: ключ турнира не меняется, поэтому внешние ключи соседних таблиц его не ждут. Порт модуля команд `TournamentDirectory` реализует `PostgresTournamentRegistration`, читатель статуса для других модулей `readPostgresTournamentStatus`. `FOR SHARE` на SQL-клиенте вызывающей транзакции берут только операции, которым статус нужен до коммита: подача заявки (`registration`), подтверждение команды и запуск активности. Публичные ответы (страница турнира, списки команд и активностей) проверяют турнир читателем видимости `readPostgresTournamentVisible(sql, tournamentId, viewerId)` без блокировки строки. Обновление дополнительно проверяет версию (`VERSION_CONFLICT`). Общий порядок блокировок сервиса турнира собран в [locks.md](../locks.md).

**Обоснование.** Переходы одного турнира идут по очереди, второй видит уже новый статус и отклоняется понятной ошибкой. Подачи заявок не мешают друг другу, потому что shared-блокировки совместимы. Закрытие регистрации ждёт уже допущенные подачи, а подача после закрытия получает `REGISTRATION_CLOSED`. Порядок блокировок совпадает с подтверждением команды: сначала оргкомитет, затем турнир, поэтому взаимной блокировки нет. Анонимные чтения списков не держат строку турнира: иначе под их потоком закрытие регистрации ждало бы без конца.

Подтверждать заявку можно в любом статусе, кроме `finished`: команда может приехать поздно, уже в день турнира. В `finished` подтверждение получает `TOURNAMENT_FINISHED`. Подтверждение держит строку турнира `FOR SHARE`, поэтому завершение ждёт уже допущенное подтверждение.

**Последствия.** Модуль активностей должен проверять статус через `readPostgresTournamentStatus` в той же транзакции, где запускает активность. Пока его транзакция открыта, турнир нельзя завершить. Долгие операции под этой блокировкой задержат переход.

Гарантия «переход ждёт допущенную операцию» держится только потому, что команды, активности и турниры живут в одной базе и одной транзакции сервиса турнира. Если активности или приём бланков выделят в отдельные сервисы со своими базами, общей транзакции не будет: запуск активности сможет пройти по статусу `started`, прочитанному за миг до завершения турнира. Тогда проверку придётся переносить на сторону, которая меняет статус (например, завершение турнира отклоняет или закрывает запущенные активности), или принимать короткое окно расхождения.

**Реализация.** `infrastructure/postgres-tournament-store.ts`, `index.ts`.

**Проверка.** `concurrent duplicate transitions are serialized by the tournament row lock`, `closing registration waits for an admitted team application, later applications are rejected`, `status reader for other modules holds the status until commit and reports missing tournaments`, `public team lists check the tournament without locking its row`, `organizer confirms teams until the tournament finishes, not after`. Тесты останавливают первую транзакцию и по `pg_stat_activity` проверяют, что вторая ждёт блокировку. Без `FOR SHARE` падают тесты подачи и читателя статуса. Тест списков держит строку турнира `FOR NO KEY UPDATE` и падает, если список берёт `FOR SHARE`.

## 5. Создание турнира вне задачи

**Контекст.** Issue: создание турнира и права уровня платформы в задачу не входят, на стенде турнир заводится заготовкой.

**Решение.** `TournamentService.createDraft({ id, name })` создаёт турнир в `draft` с версией 1. HTTP-маршрута нет. Повтор идентификатора даёт `ALREADY_EXISTS`, другие ошибки базы передаются дальше без изменений.

**Обоснование.** Тестам и стенду нужен настоящий турнир в таблице, а не заглушка. Публичное создание требует прав уровня платформы, которых ещё нет.

**Реализация.** `TournamentService.createDraft`, `PostgresTournamentRepository.insert`.

**Проверка.** `drafts validate name and identifier, transitions validate input and missing tournaments`, `storage rejects stale versions, failures roll back the status and unrelated SQL errors stay intact`.

## 6. Публичный статус и HTTP

**Контекст.** Статус турнира видят все, кто открывает страницу события. Ошибки должны совпадать с соседними модулями.

**Решение.** `GET /tournaments/:id` без сессии возвращает `PublicTournamentDto`: `id`, `name`, `status`, `version`. Черновик видит только организатор этого турнира; остальным, в том числе без сессии, `GET` черновика отвечает 404, как отсутствующий турнир. Это правило одно для всех публичных ответов о турнире: страница турнира, список команд, список и карточка активностей спрашивают один читатель `readPostgresTournamentVisible(sql, tournamentId, viewerId)`, поэтому черновик не может открыться через соседний путь. `POST /tournaments/:id/status` требует сессию и возвращает `TournamentDto`. Идентификатор с нулевым символом (`/tournaments/%00`) даёт 400 `INVALID_INPUT`: PostgreSQL не принимает такой текст, и без проверки запрос дошёл бы до 500. Коды ошибок и форма `{ code, message }` такие же, как у оргкомитета и команд; ошибки оргкомитета, кроме `FORBIDDEN`, и ошибки базы не превращаются в ответ пользователю.

**Реализация.** `http/tournament-routes.ts`, `TournamentService.getPublic`, `readPostgresTournamentVisible` в `infrastructure/postgres-tournament-store.ts`.

**Проверка.** `public HTTP status needs no session and transitions trust only the session principal`, `a draft is hidden from guests in the tournament and its team list, and shown to its organizer`, `a draft tournament and its activities are hidden from guests and shown to its organizer`, `tournament HTTP adapter maps validation and domain errors and rethrows infrastructure failures`.

## 7. Турнир не завершается, пока идёт активность

**Контекст.** Приёмка на стенде: организатор нажал «Завершить турнир», пока шли Крестики и в очереди лежали непроверенные бланки, после этого итоги турнира поменялись. Итоги складывают рейтинги завершённых активностей ([11-bonuses-results.md](11-bonuses-results.md), решение 12), поэтому активность, завершённая после турнира, меняет уже объявленный результат.

**Решение.** Переход в `finished` отклоняется с 409 `ACTIVITIES_RUNNING`, если у турнира есть активность в `running`. Модуль турниров спрашивает порт `TournamentActivities.runningCount`, его реализует `PostgresTournamentActivities` модуля активностей, стенд собирает адаптер в `scripts/stand/tournament-service.mjs`, как у соседних модулей. Счёт идёт после блокировки строки турнира `FOR NO KEY UPDATE`, порядок с запуском активности описан в [locks.md](../locks.md).

**Решили сами.** Доска и issue не говорят, что делать с идущими активностями при завершении турнира. Мы не закрываем их сами: завершение активности необратимо и отсекает бланки, снятые позже, поэтому его делает организатор явно. Непроверенные бланки завершению не мешают: вердикт после завершения тоже меняет очки, так и задумано для апелляций.

**Реализация.** `TournamentService.changeStatus`, `application/ports.ts`, `activities/infrastructure/postgres-tournament-activities.ts`.

**Проверка.** `a tournament finish waits for an admitted activity launch and is refused while the activity runs`: завершение ждёт допущенный запуск, получает `ACTIVITIES_RUNNING`, после завершения активности проходит, а запуск после него получает `TOURNAMENT_NOT_STARTED`. Без проверки числа идущих активностей тест падает.
