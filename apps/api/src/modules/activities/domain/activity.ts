import {
  ACTIVITY_STATUSES,
  ACTIVITY_TYPES,
  type ActivityStatus,
  type ActivityType,
  type PublicActivityDto,
} from '@sapientum/contracts/activities';
import { ActivityError } from './activity-error.js';

export interface ActivityState extends PublicActivityDto {
  readonly tournamentId: string;
  readonly createdAt: string;
  readonly createdBy: string;
}

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index);

const TASK_CODES: Readonly<Record<ActivityType, readonly string[]>> = Object.freeze({
  bonuses: Object.freeze(range(3, 5).flatMap((cost) => range(1, 8).map((number) => `${cost}-${number}`))),
  domino: Object.freeze(range(0, 6).flatMap((high) => range(0, high).map((low) => `${high}-${low}`))),
  crosses: Object.freeze(['A', 'B', 'C', 'D', 'E'].flatMap((row) => range(1, 5).map((column) => `${row}${column}`))),
});

const TRANSITIONS: Readonly<Record<ActivityStatus, readonly ActivityStatus[]>> = Object.freeze({
  draft: ['planned'],
  planned: ['draft', 'running'],
  running: [],
});

export const STATUS_ACTOR: Readonly<Record<ActivityStatus, 'author' | 'organizer'>> = Object.freeze({
  draft: 'author',
  planned: 'author',
  running: 'organizer',
});

export function requireActivityStatus(value: unknown): ActivityStatus {
  const status = ACTIVITY_STATUSES.find((candidate) => candidate === value);
  if (!status) throw new ActivityError('INVALID_INPUT', 'Unknown activity status.');
  return status;
}

export function requireActivityId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 200 || value.includes('\0')) {
    throw new ActivityError('INVALID_INPUT', 'Identifier must be a nonempty string of at most 200 characters.');
  }
}

export function activityText(value: unknown, field: string, limit: number): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.trim().length > limit || value.includes('\0')) {
    throw new ActivityError('INVALID_INPUT', `${field} must be a nonempty string of at most ${limit} characters.`);
  }
  return value.trim();
}

export class Activity {
  private readonly state: ActivityState;

  private constructor(state: ActivityState) {
    this.state = Object.freeze({ ...state });
  }

  static create(input: {
    id: string;
    tournamentId: string;
    actorId: string;
    name: unknown;
    type: unknown;
    at: string;
  }): Activity {
    for (const id of [input.id, input.tournamentId, input.actorId]) requireActivityId(id);
    const type = ACTIVITY_TYPES.find((value) => value === input.type);
    if (!type) throw new ActivityError('INVALID_INPUT', 'type must be bonuses, domino or crosses.');
    return new Activity({
      id: input.id,
      tournamentId: input.tournamentId,
      name: activityText(input.name, 'name', 200),
      type,
      status: 'draft',
      createdAt: input.at,
      createdBy: input.actorId,
    });
  }

  static restore(state: ActivityState): Activity {
    return new Activity(state);
  }

  snapshot(): ActivityState {
    return this.state;
  }

  publicView(): PublicActivityDto {
    const { id, name, type, status } = this.state;
    return { id, name, type, status };
  }

  requireDraft(): void {
    if (this.state.status !== 'draft') {
      throw new ActivityError('NOT_DRAFT', 'Tasks can be changed only while the activity is a draft.');
    }
  }

  moveTo(to: ActivityStatus, facts: { incompleteTasks: number; tournamentStarted: boolean }): Activity {
    if (!TRANSITIONS[this.state.status].includes(to)) {
      throw new ActivityError('INVALID_TRANSITION', `Activity cannot move from ${this.state.status} to ${to}.`);
    }
    if (to === 'planned' && facts.incompleteTasks > 0) {
      throw new ActivityError('TASKS_INCOMPLETE', `${facts.incompleteTasks} tasks have no statement and answer.`);
    }
    if (to === 'running' && !facts.tournamentStarted) {
      throw new ActivityError('TOURNAMENT_NOT_STARTED', 'The tournament has not started.');
    }
    return new Activity({ ...this.state, status: to });
  }

  taskCodes(): readonly string[] {
    return TASK_CODES[this.state.type];
  }

  requireTaskCode(value: unknown): string {
    if (typeof value !== 'string') throw new ActivityError('INVALID_INPUT', 'Task code must be a string.');
    if (!this.taskCodes().includes(value)) {
      throw new ActivityError('TASK_NOT_FOUND', 'This activity type has no task with this code.');
    }
    return value;
  }
}
