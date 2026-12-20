# Архитектурные решения

Журнал решений по задачам проекта: что выбрано, почему и какие тесты это закрепляют. Поведение модулей и HTTP-контракты описаны в `docs/<модуль>.md`.

Каждой задаче из issues соответствует один файл. Он входит в тот же PR, что и код задачи.

| Файл                                               | Issue                                          | PR  | Код                                                               |
| -------------------------------------------------- | ---------------------------------------------- | --- | ----------------------------------------------------------------- |
| [01-staff.md](01-staff.md)                         | #1 Оргкомитет и права                          | #9  | `apps/api/src/modules/staff`                                      |
| [02-teams.md](02-teams.md)                         | #2 Заявка и подтверждение команды              | #10 | `apps/api/src/modules/teams`                                      |
| [04-sessions.md](04-sessions.md)                   | #18 Вход, сессии устройств и отдельные сервисы | #11 | `apps/api/src/modules/auth`                                       |
| [05-tournament-status.md](05-tournament-status.md) | #12 Статусы турнира                            |     | `apps/api/src/modules/tournaments`                                |
| [06-team-blocking.md](06-team-blocking.md)         | #3 Блокировка и дисквалификация команды        |     | `apps/api/src/modules/teams`                                      |
| [07-activities.md](07-activities.md)               | #4 Активность и её задачи                      |     | `apps/api/src/modules/activities`                                 |
| [08-activity-status.md](08-activity-status.md)     | #5 Статусы активности                          |     | `apps/api/src/modules/activities`                                 |
| [09-sheet-intake.md](09-sheet-intake.md)           | #13 Приём бланка                               |     | `apps/api/src/modules/submissions`, `apps/api/src/modules/intake` |
| [10-review-queue.md](10-review-queue.md)           | #14 Проверка бланков жюри                      |     | `apps/api/src/modules/reviews`                                    |
| [11-bonuses-results.md](11-bonuses-results.md)     | #15 Начисление и итоги: Бонусы                 |     | `packages/game-rules`, `apps/api/src/modules/results`             |
| [12-domino.md](12-domino.md)                       | #16 Начисление: Домино                         |     | `packages/game-rules/src/domino`                                  |
| [13-crosses.md](13-crosses.md)                     | #17 Начисление: Крестики-нолики                |     | `packages/game-rules/src/crosses`                                 |
| [14-labyrinth.md](14-labyrinth.md)                 | #31 Начисление: Лабиринт                       |     | `packages/game-rules/src/labyrinth`                               |
| [15-task-bank.md](15-task-bank.md)                 | #6 Банк задач и JSON                           |     | `apps/api/src/modules/activities`                                 |
| [16-print-tasks.md](16-print-tasks.md)             | #7 Печать заданий                              |     | `apps/api/src/modules/printing`                                   |
| [17-print-blanks.md](17-print-blanks.md)           | #8 Печать бланков                              |     | `apps/api/src/modules/printing`                                   |
| [18-tournament-ui.md](18-tournament-ui.md)         | Рабочие места турнира                          |     | `scripts/ui`, `scripts/stand`                                     |

## Формат записи

Границы владельцев данных, транзакций и масштабирования после ревью #10: [03-service-boundaries.md](03-service-boundaries.md).

Решения в файле пронумерованы и состоят из одинаковых частей:

- **Контекст**: требования и ограничения, из которых выросло решение.
- **Решение**: что сделано.
- **Обоснование**: почему выбран этот вариант.
- **Альтернативы**: рассмотренные варианты и их недостатки, если они были.
- **Последствия**: что решение меняет для других частей системы, если это не очевидно.
- **Реализация**: файлы с кодом.
- **Проверка**: тесты, которые падают при нарушении решения. Тесты лежат в `apps/api/tests`, названия приведены дословно. Для решений о локальном стенде допустимы именованные сценарии `scripts/process-check.mjs` (`npm run dev:process-check`), тоже дословно.

Пометка **«Решили сами»** отмечает решения, для которых в требованиях нет ответа. На доске такие места отмечены так же.

## Источники требований

- Доска ивент-шторминга `sapientum.drawio` в корне репозитория. Раздел доски указан в начале каждого файла.
- Демонстрация платформы sapientum.ru заказчиком и ответы на вопросы (сентябрь 2026).
- Положение о турнире и страницы sapientum.ru: правила игр, списки команд.

## Словарь

| На доске и на сайте         | В коде           |
| --------------------------- | ---------------- |
| Турнир (на сайте «событие») | `tournament`     |
| Оргкомитет                  | `staff`          |
| Участник оргкомитета        | `StaffMember`    |
| Жюри                        | `jury`           |
| Представитель               | `representative` |
| Составитель                 | `author`         |
| Администратор               | `administrator`  |
| Организатор                 | `organizer`      |
| Исключён из оргкомитета     | `excluded`       |
