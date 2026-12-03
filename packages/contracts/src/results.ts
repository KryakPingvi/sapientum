import type { ActivityStatus, ActivityType } from './activities.js';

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

export interface ActivityTable {
  readonly activityId: string;
  readonly type: ActivityType;
  readonly status: ActivityStatus;
  readonly taskCodes: readonly string[];
  readonly items: readonly ActivityStandingDto[];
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

export interface TournamentResults {
  readonly items: readonly TournamentStandingDto[];
}

export interface BonusBalanceDto {
  readonly bonus: string;
  readonly left: number;
  readonly total: number;
  readonly text: string;
}
