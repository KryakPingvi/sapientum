import type { ActivityStatus, ActivityTaskDto, ActivityTransitionDto } from '@sapientum/contracts/activities';
import type { TournamentStatus } from '@sapientum/contracts/tournaments';
import type { Activity } from '../domain/activity.js';

export type ActivityLock = 'none' | 'share' | 'update';

export interface ActivityRepository {
  insert(activity: Activity): Promise<void>;
  find(tournamentId: string, activityId: string, lock: ActivityLock): Promise<Activity | null>;
  list(tournamentId: string, limit: number, after: string | null): Promise<readonly Activity[]>;
  tasks(activityId: string): Promise<readonly ActivityTaskDto[]>;
  lockTasks(activityId: string, codes: readonly string[]): Promise<readonly ActivityTaskDto[]>;
  updateTasks(activityId: string, tasks: readonly ActivityTaskDto[]): Promise<void>;
  updateBonuses(activity: Activity): Promise<void>;
  countIncompleteTasks(activityId: string): Promise<number>;
  updateStatus(activity: Activity, from: ActivityStatus): Promise<void>;
}

export interface ActivityJournal {
  append(activityId: string, entry: ActivityTransitionDto): Promise<void>;
  list(
    activityId: string,
    limit: number,
    after: string | null,
  ): Promise<readonly (ActivityTransitionDto & { seq: string })[]>;
}

export interface ActivityTournamentDirectory {
  /** Holds a shared lock on the tournament row until commit. */
  status(tournamentId: string): Promise<TournamentStatus | null>;
  /** Public visibility: false for a missing tournament and for a draft unless the viewer organizes it. Takes no lock. */
  visible(tournamentId: string, viewerId: string | null): Promise<boolean>;
}

export interface ActivityContext {
  activities: ActivityRepository;
  journal: ActivityJournal;
  tournaments: ActivityTournamentDirectory;
  requireOrganizer(tournamentId: string, actorId: string): Promise<void>;
  requireAuthor(tournamentId: string, actorId: string): Promise<void>;
  requireTaskReader(tournamentId: string, actorId: string): Promise<void>;
}

export interface ActivityTransaction {
  run<T>(operation: (context: ActivityContext) => Promise<T>): Promise<T>;
}

export interface ActivityRuntime {
  newId(): string;
  now(): string;
}
