import type { PublicActivityDto } from './activities.js';

export const MAX_TASK_COPIES = 200;
export const PRINT_BATCH_SHEETS = 50;

export interface PrintTasksRequest {
  copies: number;
  after?: string;
}

export interface PrintedTaskDto {
  readonly code: string;
  readonly statement: string;
}

export interface PrintBlanksRequest {
  teamId?: string;
  after?: string;
}

export interface PrintedBlankDto {
  readonly teamId: string;
  readonly teamName: string;
  readonly number: number;
  readonly blankCode: string;
  readonly taskCode: string | null;
  readonly qr: string;
}

export interface PrintBatchDto {
  readonly from: number;
  readonly to: number;
  readonly total: number;
  readonly next: string | null;
}

export interface PrintDocument<Card = PrintedTaskDto | PrintedBlankDto> {
  readonly activity: PublicActivityDto;
  readonly batch: PrintBatchDto;
  readonly pages: readonly (readonly (Card | null)[])[];
}
