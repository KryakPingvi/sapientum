export const SHEET_STATES = ['awaiting-photo', 'submitted', 'rejected'] as const;
export type SheetState = (typeof SHEET_STATES)[number];
export const SHEET_REJECT_REASONS = [
  'reservation-expired',
  'team-not-eligible',
  'upload-outside-reservation',
  'activity-finished',
  'photo-conflict',
] as const;
export type SheetRejectReason = (typeof SHEET_REJECT_REASONS)[number];
export const PHOTO_STATES = ['pending', 'stalled', 'accepted', 'rejected'] as const;
export type PhotoState = (typeof PHOTO_STATES)[number];
export type SettledPhotoState = Extract<PhotoState, 'accepted' | 'rejected'>;

export const MAX_SHEET_PHOTO_BYTES = 3 * 1024 * 1024;
export const SHEET_TOKEN_AUDIENCE = 'sapientum-intake';
export const UPLOAD_TICKET_TYPE = 'sheet-upload+jwt';
export const PHOTO_LINK_TYPE = 'sheet-photo+jwt';

export interface UploadTicketRequest {
  teamId: string;
  blankCode: string;
  taskCode: string;
}

export interface RepresentativeSheetDto {
  readonly id: string;
  readonly activityId: string;
  readonly teamId: string;
  readonly blankCode: string;
  readonly taskCode: string;
  readonly state: SheetState;
  readonly reservedAt: string;
  readonly expiresAt: string;
  readonly submittedAt: string | null;
  readonly rejectReason: SheetRejectReason | null;
}

export interface UploadTicketResponse {
  readonly sheet: RepresentativeSheetDto;
  readonly ticket: string;
}

export interface RepresentativeSheetList {
  readonly items: readonly RepresentativeSheetDto[];
}

export interface PhotoReadyRequest {
  photoId: string;
  /** Server time at successful PUT registration, before reading the JPEG. Matching retries keep the earliest time pair. */
  uploadedAt: string;
  earliestUploadedAt?: string;
  sentAt?: string;
}

export interface PhotoReadyResponse {
  readonly sheetId: string;
  readonly state: 'submitted';
}

export const PHOTO_REFUSAL_CODES = ['SHEET_REJECTED', 'PHOTO_CONFLICT'] as const;
export type PhotoRefusalCode = (typeof PHOTO_REFUSAL_CODES)[number];

export interface UploadedPhotoDto {
  readonly photoId: string;
  readonly sheetId: string;
  readonly state: PhotoState;
}

export interface StalledDeliveryDto {
  readonly photoId: string;
  readonly sheetId: string;
  readonly uploadedAt: string;
  readonly stalledAt: string;
  readonly error: string;
}

export interface DeliverySummary {
  readonly waiting: number;
  readonly stalled: number;
  readonly items: readonly StalledDeliveryDto[];
}

export interface TournamentClockResponse {
  readonly now: string;
}
