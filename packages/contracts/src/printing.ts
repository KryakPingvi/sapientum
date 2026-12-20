import type { PublicActivityDto } from './activities.js';

export const MAX_TASK_COPIES = 200;

export interface PrintTasksRequest {
  copies: number;
}

export interface PrintedTaskDto {
  readonly code: string;
  readonly statement: string;
}

export interface PrintBlanksRequest {
  teamId?: string;
}

export interface PrintedBlankDto {
  readonly teamId: string;
  readonly teamName: string;
  readonly number: number;
  readonly blankCode: string;
  readonly taskCode: string | null;
  readonly qr: string;
}

export interface PrintDocument<Card = PrintedTaskDto | PrintedBlankDto> {
  readonly activity: PublicActivityDto;
  readonly pages: readonly (readonly (Card | null)[])[];
}
