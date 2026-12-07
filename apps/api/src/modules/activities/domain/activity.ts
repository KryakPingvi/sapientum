import {
  ACTIVITY_STATUSES,
  ACTIVITY_TYPES,
  type ActivityStatus,
  type ActivityBonusDto,
  type PublicActivityCardDto,
  type PublicActivityDto,
} from '@sapientum/contracts/activities';
import { DEFAULT_BONUSES, blankCodes, isBonusSet, taskCodes, type GameConfig } from '@sapientum/game-rules';
import { ActivityError } from './activity-error.js';

export interface ActivityState extends PublicActivityDto {
  readonly tournamentId: string;
  readonly createdAt: string;
  readonly createdBy: string;
  readonly bonuses: readonly ActivityBonusDto[] | null;
}

const TRANSITIONS: Readonly<Record<ActivityStatus, readonly ActivityStatus[]>> = Object.freeze({
  draft: ['planned'],
  planned: ['draft', 'running'],
  running: ['finished'],
  finished: [],
});

export const STATUS_ACTOR: Readonly<Record<ActivityStatus, 'author' | 'organizer'>> = Object.freeze({
  draft: 'author',
  planned: 'author',
  running: 'organizer',
  finished: 'organizer',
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
    if (!type) throw new ActivityError('INVALID_INPUT', 'type must be bonuses, domino, crosses or labyrinth.');
    return new Activity({
      id: input.id,
      tournamentId: input.tournamentId,
      name: activityText(input.name, 'name', 200),
      type,
      status: 'draft',
      createdAt: input.at,
      createdBy: input.actorId,
      bonuses: type === 'bonuses' ? DEFAULT_BONUSES : null,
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

  publicCard(): PublicActivityCardDto {
    return {
      ...this.publicView(),
      blankCodes: blankCodes(this.state.type, this.gameConfig()),
      taskCodes: this.taskCodes(),
    };
  }

  requireDraft(): void {
    if (this.state.status !== 'draft') {
      throw new ActivityError('NOT_DRAFT', 'Tasks and bonuses change only while the activity is a draft.');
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

  withBonuses(value: unknown): Activity {
    this.requireDraft();
    if (this.state.type !== 'bonuses') {
      throw new ActivityError('INVALID_INPUT', 'Only a bonuses activity has a bonus set.');
    }
    if (!isBonusSet(value)) {
      throw new ActivityError('INVALID_INPUT', 'Bonus set must list distinct kinds with small positive numbers.');
    }
    const bonuses = value.map(({ operation, value: amount, count }) => ({ operation, value: amount, count }));
    return new Activity({ ...this.state, bonuses });
  }

  gameConfig(): GameConfig {
    return this.state.bonuses === null ? {} : { bonuses: this.state.bonuses };
  }

  taskCodes(): readonly string[] {
    return taskCodes(this.state.type);
  }

  requireTaskCode(value: unknown): string {
    if (typeof value !== 'string') throw new ActivityError('INVALID_INPUT', 'Task code must be a string.');
    if (!this.taskCodes().includes(value)) {
      throw new ActivityError('TASK_NOT_FOUND', 'This activity type has no task with this code.');
    }
    return value;
  }
}
