import type { ActivityDto, PublicActivityDto } from '@sapientum/contracts/activities';
import type { PrintedBlankDto, PrintedTaskDto } from '@sapientum/contracts/printing';
import type { PlayingTeamDto } from '@sapientum/contracts/teams';

export type PrintActivity = PublicActivityDto & Pick<ActivityDto, 'bonuses'>;

export interface PrintingActivities {
  hold(tournamentId: string, activityId: string): Promise<PrintActivity | null>;
  statements(activityId: string): Promise<readonly PrintedTaskDto[]>;
}

export interface PrintContext {
  activities: PrintingActivities;
  teams(tournamentId: string, teamId: string | null): Promise<readonly PlayingTeamDto[]>;
  requireAuthor(tournamentId: string, actorId: string): Promise<void>;
  requireOrganizer(tournamentId: string, actorId: string): Promise<void>;
}

export interface PrintTransaction {
  run<T>(operation: (context: PrintContext) => Promise<T>): Promise<T>;
}

export interface PrintJob {
  readonly activity: PublicActivityDto;
  readonly cards: readonly (PrintedTaskDto | PrintedBlankDto)[];
  readonly perPage: 4 | 8;
}

export interface Printer<Output> {
  print(job: PrintJob): Output;
}
