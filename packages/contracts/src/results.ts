import type { ActivityStatus, ActivityType } from './activities.js';

export const RESULTS_PAGE_LIMITS = { default: 50, max: 100 } as const;

export interface ResultTaskDto {
  readonly taskCode: string;
  readonly points: number;
}

export interface ActivityStandingDto {
  readonly place: number;
  readonly teamId: string;
  readonly name: string;
  readonly organization: string;
  readonly points: number;
  readonly rating: number | null;
  readonly tasks: readonly ResultTaskDto[];
}

export interface ActivityTablePage {
  readonly activityId: string;
  readonly type: ActivityType;
  readonly status: ActivityStatus;
  readonly taskCodes: readonly string[];
  readonly items: readonly ActivityStandingDto[];
  readonly nextCursor: string | null;
}

export interface ActivityRatingDto {
  readonly activityId: string;
  readonly rating: number;
}

export interface TournamentStandingDto {
  readonly place: number;
  readonly teamId: string;
  readonly name: string;
  readonly organization: string;
  readonly rating: number;
  readonly activities: readonly ActivityRatingDto[];
}

export interface TournamentResultsPage {
  readonly items: readonly TournamentStandingDto[];
  readonly nextCursor: string | null;
}

export interface BonusBalanceDto {
  readonly bonus: string;
  readonly left: number;
  readonly total: number;
  readonly text: string;
}
