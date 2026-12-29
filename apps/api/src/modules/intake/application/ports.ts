import type { DeliverySummary, SettledPhotoState, UploadedPhotoDto } from '@sapientum/contracts/sheets';
import type { ClockReading } from '../domain/clock-skew.js';

export interface SavedPhoto extends UploadedPhotoDto {
  readonly created: boolean;
}

export interface PhotoRepository {
  /** Return the existing photo or register an upload until save, cancellation or expiry. */
  beginUpload(id: string, sheetId: string): Promise<UploadedPhotoDto | null>;
  cancelUpload(id: string): Promise<void>;
  findBySheet(sheetId: string): Promise<UploadedPhotoDto | null>;
  save(photo: { id: string; sheetId: string; bytes: Uint8Array; at: Date; earliestAt: Date }): Promise<SavedPhoto>;
  read(photoId: string): Promise<Uint8Array | null>;
}

export interface ReadyPhoto {
  readonly photoId: string;
  readonly sheetId: string;
  readonly uploadedAt: Date;
  readonly earliestUploadedAt: Date | null;
}

export interface OutboxClaim {
  readonly photoId: string;
  readonly claimId: string;
}

export interface OutboxEntry extends ReadyPhoto, OutboxClaim {
  readonly attempts: number;
}

export interface DeliveryPolicy {
  readonly batch: number;
  readonly firstRetryMs: number;
  readonly maxRetryMs: number;
  readonly jitter: number;
  readonly settleMs: number;
}

export interface PhotoOutbox {
  claim(limit: number, leaseMs: number): Promise<readonly OutboxEntry[]>;
  settle(claim: OutboxClaim, outcome: SettledPhotoState): Promise<boolean>;
  postpone(claim: OutboxClaim, error: string, pauseMs: number): Promise<boolean>;
  stall(claim: OutboxClaim, error: string): Promise<boolean>;
}

export interface PhotoDeliveries {
  summary(limit: number): Promise<DeliverySummary>;
  resume(): Promise<number>;
}

export interface TournamentSheets {
  readonly budgetMs: number;
  photoReady(photo: ReadyPhoto): Promise<SettledPhotoState>;
}

export interface TournamentClocks {
  read(clock: () => Date): Promise<readonly ClockReading[]>;
}

export interface UploadClock {
  earliest(at: Date): Date;
}

export interface IntakeTokens {
  verifyUpload(token: string, now: Date): Promise<string>;
  verifyRead(token: string, now: Date): Promise<string>;
}

export interface IntakeRuntime {
  newId(): string;
  now(): Date;
}
