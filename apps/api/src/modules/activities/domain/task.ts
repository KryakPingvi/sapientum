import type { ActivityTaskDto } from '@sapientum/contracts/activities';
import { ActivityError } from './activity-error.js';
import { type Activity, activityText, requireActivityId } from './activity.js';

export interface TaskCell extends ActivityTaskDto {
  readonly bankTaskId: string | null;
}

export function importSelection(activity: Activity, items: unknown) {
  if (!Array.isArray(items) || items.length === 0 || items.length > activity.taskCodes().length) {
    throw new ActivityError('INVALID_INPUT', 'Select between one task and the number of cells in this activity.');
  }
  const cells = new Set<string>();
  const ids = new Set<string>();
  return items.map((item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new ActivityError('INVALID_INPUT', 'Each selection must be an object.');
    }
    const { code, bankTaskId, expectedVersion } = item as Record<string, unknown>;
    const cell = activity.requireTaskCode(code);
    requireActivityId(bankTaskId);
    if (cells.has(cell) || ids.has(bankTaskId)) {
      throw new ActivityError('INVALID_INPUT', 'Each cell and each bank task may be selected only once.');
    }
    cells.add(cell);
    ids.add(bankTaskId);
    return { code: cell, bankTaskId, expectedVersion };
  });
}

function requireVersion(task: ActivityTaskDto, expected: unknown): void {
  if (typeof expected !== 'number' || !Number.isSafeInteger(expected) || expected < 1) {
    throw new ActivityError('INVALID_INPUT', 'Expected version must be a positive integer.');
  }
  if (task.version !== expected) throw new ActivityError('VERSION_CONFLICT', `Task ${task.code} has changed.`);
}

export function writeTask(
  task: ActivityTaskDto,
  input: { statement: unknown; answer: unknown; expectedVersion: unknown },
): ActivityTaskDto {
  const statement = activityText(input.statement, 'statement', 4000);
  const answer = activityText(input.answer, 'answer', 1000);
  requireVersion(task, input.expectedVersion);
  return Object.freeze({ code: task.code, statement, answer, version: task.version + 1 });
}

export function swapTasks(
  first: TaskCell,
  second: TaskCell,
  versions: { first: unknown; second: unknown },
): readonly [TaskCell, TaskCell] {
  requireVersion(first, versions.first);
  requireVersion(second, versions.second);
  return [
    Object.freeze({ ...second, code: first.code, version: first.version + 1 }),
    Object.freeze({ ...first, code: second.code, version: second.version + 1 }),
  ];
}
