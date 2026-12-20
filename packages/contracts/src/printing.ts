import type { PublicActivityDto } from './activities.js';

export const MAX_TASK_COPIES = 200;

export interface PrintTasksRequest {
  copies: number;
}

export interface PrintedTaskDto {
  readonly code: string;
  readonly statement: string;
}

export interface PrintDocument<Card = PrintedTaskDto> {
  readonly activity: PublicActivityDto;
  readonly pages: readonly (readonly (Card | null)[])[];
}
