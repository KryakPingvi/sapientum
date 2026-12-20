import type { ActivityType } from '@sapientum/contracts/activities';
import type { PrintedTaskDto } from '@sapientum/contracts/printing';
import { taskCodes } from '@sapientum/game-rules';
import { PrintError } from './print-error.js';

export function taskSets(type: ActivityType, tasks: readonly PrintedTaskDto[], copies: number): PrintedTaskDto[] {
  const statements = new Map(tasks.map((task) => [task.code, task.statement]));
  const set = taskCodes(type).map((code) => {
    const statement = statements.get(code);
    if (!statement) throw new PrintError('TASKS_INCOMPLETE', 'Task set is incomplete.');
    return { code, statement };
  });
  return Array.from({ length: copies }, () => set).flat();
}

export function cutSheets<Card>(cards: readonly Card[], perPage: number): (Card | null)[][] {
  const pageCount = Math.ceil(cards.length / perPage);
  return Array.from({ length: pageCount }, (_, page) =>
    Array.from({ length: perPage }, (_, slot) => cards[slot * pageCount + page] ?? null),
  );
}
