import type { DeliverySummary, SettledPhotoState, UploadedPhotoDto } from '@sapientum/contracts/sheets';
import type { ClockReading } from '../domain/clock-skew.js';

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
  settle(photoId: string, outcome: SettledPhotoState, at: Date): Promise<void>;
  postpone(photoId: string, error: string): Promise<void>;
  stall(photoId: string, error: string, at: Date): Promise<void>;
}

export interface PhotoDeliveries {
  summary(limit: number): Promise<DeliverySummary>;
  resume(at: Date): Promise<number>;
}

export interface TournamentSheets {
  photoReady(sheetId: string, photoId: string, uploadedAt: Date): Promise<SettledPhotoState>;
}

export interface TournamentClocks {
  read(clock: () => Date): Promise<readonly ClockReading[]>;
}

export interface UploadClock {
  requireInSync(): void;
}

export interface IntakeTokens {
  verifyUpload(token: string, now: Date): Promise<string>;
  verifyRead(token: string, now: Date): Promise<string>;
}

export interface IntakeRuntime {
  newId(): string;
  now(): Date;
}
