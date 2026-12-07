import type { ActivityTaskDto } from '@sapientum/contracts/activities';
import { ActivityError } from './activity-error.js';
import { activityText } from './activity.js';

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
  first: ActivityTaskDto,
  second: ActivityTaskDto,
  versions: { first: unknown; second: unknown },
): readonly [ActivityTaskDto, ActivityTaskDto] {
  requireVersion(first, versions.first);
  requireVersion(second, versions.second);
  return [
    Object.freeze({ code: first.code, statement: second.statement, answer: second.answer, version: first.version + 1 }),
    Object.freeze({ code: second.code, statement: first.statement, answer: first.answer, version: second.version + 1 }),
  ];
}
