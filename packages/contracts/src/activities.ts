export const ACTIVITY_TYPES = ['bonuses', 'domino', 'crosses', 'labyrinth'] as const;
export type ActivityType = (typeof ACTIVITY_TYPES)[number];
export const ACTIVITY_STATUSES = ['draft', 'planned', 'running', 'finished'] as const;
export type ActivityStatus = (typeof ACTIVITY_STATUSES)[number];

export interface PublicActivityDto {
  readonly id: string;
  readonly name: string;
  readonly type: ActivityType;
  readonly status: ActivityStatus;
}

export interface PublicActivityCardDto extends PublicActivityDto {
  readonly blankCodes: readonly string[];
  readonly taskCodes: readonly string[];
}

export interface PublicActivityPage {
  readonly items: readonly PublicActivityCardDto[];
  readonly nextCursor: string | null;
}

export interface ActivityTaskDto {
  readonly code: string;
  readonly statement: string | null;
  readonly answer: string | null;
  readonly version: number;
}

export interface ActivityBonusDto {
  readonly operation: 'add' | 'multiply';
  readonly value: number;
  readonly count: number;
}

export interface ActivityDto extends PublicActivityDto {
  readonly tournamentId: string;
  readonly createdAt: string;
  readonly createdBy: string;
  readonly bonuses: readonly ActivityBonusDto[] | null;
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

export interface BankTaskDto {
  readonly id: string;
  readonly statement: string;
  readonly answer: string;
}

export interface AvailableBankTasksDto {
  readonly items: readonly BankTaskDto[];
}

export interface ImportTasksRequest {
  items: readonly { code: string; bankTaskId: string; expectedVersion: number }[];
}

export interface ActivityTasksExportDto {
  readonly activityId: string;
  readonly name: string;
  readonly type: ActivityType;
  readonly tasks: readonly Pick<ActivityTaskDto, 'code' | 'statement' | 'answer'>[];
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

export interface SetActivityBonusesRequest {
  bonuses: readonly ActivityBonusDto[];
}
