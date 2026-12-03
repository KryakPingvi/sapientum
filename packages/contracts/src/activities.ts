export const ACTIVITY_TYPES = ['bonuses', 'domino', 'crosses'] as const;
export type ActivityType = (typeof ACTIVITY_TYPES)[number];
export const ACTIVITY_STATUSES = ['draft', 'planned', 'running'] as const;
export type ActivityStatus = (typeof ACTIVITY_STATUSES)[number];

export interface PublicActivityDto {
  readonly id: string;
  readonly name: string;
  readonly type: ActivityType;
  readonly status: ActivityStatus;
}

export interface PublicActivityPage {
  readonly items: readonly PublicActivityDto[];
  readonly nextCursor: string | null;
}

export interface ActivityTaskDto {
  readonly code: string;
  readonly statement: string | null;
  readonly answer: string | null;
  readonly version: number;
}

export interface ActivityDto extends PublicActivityDto {
  readonly tournamentId: string;
  readonly createdAt: string;
  readonly createdBy: string;
  readonly tasks: readonly ActivityTaskDto[];
}

export interface CreateActivityRequest {
  name: string;
  type: ActivityType;
}

export interface WriteTaskRequest {
  statement: string;
  answer: string;
  expectedVersion: number;
}

export interface SwapTasksRequest {
  first: string;
  second: string;
  firstVersion: number;
  secondVersion: number;
}

export interface ActivityTransitionDto {
  readonly from: ActivityStatus;
  readonly to: ActivityStatus;
  readonly actorId: string;
  readonly at: string;
}

export interface ActivityJournalPage {
  readonly items: readonly ActivityTransitionDto[];
  readonly nextCursor: string | null;
}

export interface ChangeActivityStatusRequest {
  status: ActivityStatus;
}
