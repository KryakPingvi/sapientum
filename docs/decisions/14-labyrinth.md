# 14. Лабиринт: начисление

|                   |                                        |
| ----------------- | -------------------------------------- |
| Issue             | #31                                    |
| Раздел доски      | 05 «Игра», 08 «Начисление»             |
| Код               | `packages/game-rules/src/labyrinth`    |
| Правила и примеры | [docs/game-rules.md](../game-rules.md) |

## 1. Лабиринт продолжает правила Крестиков-ноликов

**Контекст.** Правила заказчика: поле 5×5, столбцы A–E сверху, строки 1–5 вниз; каждая задача сдаётся один раз; верный ответ 1 балл плюс по 1 за каждую верно решённую соседнюю по стороне задачу; неверный 0; полностью верно решённый столбец или строка дают 10, диагонали не считаются. Клетки, бланк, приём и очки клеток совпадают с Крестиками-ноликами (ADR 13).

**Решение.** `labyrinth` берёт правила `crosses` целиком и добавляет одну операцию `extra`: 10 за каждый столбец и каждую строку, где все пять клеток верны. Общая функция `score` прибавляет `extra` к итогу и возвращает её отдельным полем, если у игры есть такая операция. Коды клеток те же `A1` … `E5`: буква здесь обозначает столбец, а не строку, это влияет только на рисунок поля.

**Обоснование.** Повтор кода клеток и соседей создал бы две копии одного правила. Прибавка за линии не принадлежит ни одной клетке, поэтому она идёт отдельным полем, а очки клеток остаются теми же, что видит таблица. Остальные игры операцию не объявляют, и их результат не меняется.

**Альтернативы.** Раздать 10 по клеткам линии: очки клетки перестали бы совпадать с правилом «1 плюс соседи», а клетка на пересечении двух линий получала бы долю дважды. Отдельная запись линий в таблице результатов: новая колонка и миграция ради числа, которое выводится из итога и очков клеток.

**Последствия.** Таблица хранит итог с прибавкой и очки клеток, страница показывает прибавку как разницу между ними. Новый тип активности добавлен в ограничения таблиц миграцией `015-labyrinth.sql`.

**Реализация.** `packages/game-rules/src/labyrinth/labyrinth.ts`, `packages/game-rules/src/index.ts`, `apps/api/migrations/015-labyrinth.sql`, страницы `scripts/phone.html`, `scripts/jury.html`, `scripts/results.html`.

**Проверка.** `labyrinth offers the crosses board: 25 cells A1 to E5, one answer blank, each cell accepted once`, `labyrinth cells score like crosses and a fully correct column or row adds 10 once`, `a labyrinth line gives nothing while one of its cells is wrong, unchecked or missing, and a wrong answer is 0`, `a fully solved labyrinth adds 10 for each of 5 columns and 5 rows to the crosses board total`. Сценарий `npm run dev:process-check` «labyrinth through intake and jury on both replicas: a closed column adds 10 only after its last cell is correct, a cell is taken once, finish gives ratings».
