import type { PhotoState, UploadedPhotoDto } from '@sapientum/contracts/sheets';

export interface SavedPhoto extends UploadedPhotoDto {
  readonly created: boolean;
}

export interface PhotoRepository {
  findBySheet(sheetId: string): Promise<UploadedPhotoDto | null>;
  save(photo: { id: string; sheetId: string; bytes: Uint8Array; at: Date }): Promise<SavedPhoto>;
  read(photoId: string): Promise<Uint8Array | null>;
}

export interface OutboxEntry {
  readonly photoId: string;
  readonly sheetId: string;
  readonly uploadedAt: Date;
  readonly attempts: number;
}

export interface DeliveryPolicy {
  readonly batch: number;
  readonly firstRetryMs: number;
  readonly maxRetryMs: number;
  readonly jitter: number;
}

export interface PhotoOutbox {
  claim(now: Date, policy: DeliveryPolicy): Promise<readonly OutboxEntry[]>;
  settle(photoId: string, outcome: Exclude<PhotoState, 'pending'>, at: Date): Promise<void>;
  postpone(photoId: string, error: string): Promise<void>;
}

export interface TournamentSheets {
  photoReady(sheetId: string, photoId: string, uploadedAt: Date, sentAt: Date): Promise<'accepted' | 'rejected'>;
}

export interface IntakeTokens {
  verifyUpload(token: string, now: Date): Promise<string>;
  verifyRead(token: string, now: Date): Promise<string>;
}

export interface IntakeRuntime {
  newId(): string;
  now(): Date;
}
