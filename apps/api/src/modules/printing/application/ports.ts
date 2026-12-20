import type { PublicActivityDto } from '@sapientum/contracts/activities';
import type { PrintedTaskDto } from '@sapientum/contracts/printing';

export interface PrintingActivities {
  hold(tournamentId: string, activityId: string): Promise<PublicActivityDto | null>;
  statements(activityId: string): Promise<readonly PrintedTaskDto[]>;
}

export interface PrintContext {
  activities: PrintingActivities;
  requireAuthor(tournamentId: string, actorId: string): Promise<void>;
}

export interface PrintTransaction {
  run<T>(operation: (context: PrintContext) => Promise<T>): Promise<T>;
}

export interface PrintJob {
  readonly activity: PublicActivityDto;
  readonly cards: readonly PrintedTaskDto[];
  readonly perPage: 4;
}

export interface Printer<Output> {
  print(job: PrintJob): Output;
}
