import type { RepresentativeSheetDto, SheetRejectReason, SheetState } from '@sapientum/contracts/sheets';
import { SubmissionError } from './submission-error.js';

export const RESERVATION_MS = 10 * 60 * 1000;

export interface AnswerSheetSnapshot {
  readonly id: string;
  readonly tournamentId: string;
  readonly activityId: string;
  readonly teamId: string;
  readonly blankCode: string;
  readonly taskCode: string;
  readonly requestedBy: string;
  readonly state: SheetState;
  readonly reservedAt: string;
  readonly expiresAt: string;
  readonly photoId: string | null;
  readonly submittedAt: string | null;
  readonly rejectedAt: string | null;
  readonly rejectReason: SheetRejectReason | null;
}

export function requireSheetId(value: unknown, field = 'id'): asserts value is string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 200) {
    throw new SubmissionError('INVALID_INPUT', `${field} must be a nonempty string of at most 200 characters.`);
  }
}

export function requireInstant(value: unknown, field: string): Date {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) {
    throw new SubmissionError('INVALID_INPUT', `${field} must be an ISO 8601 UTC timestamp.`);
  }
  const instant = new Date(value);
  if (Number.isNaN(instant.getTime())) {
    throw new SubmissionError('INVALID_INPUT', `${field} must be an ISO 8601 UTC timestamp.`);
  }
  return instant;
}

function sheetCode(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.trim().length > 40 || /\p{Cc}/u.test(value)) {
    throw new SubmissionError('INVALID_INPUT', `${field} must be a nonempty string of at most 40 characters.`);
  }
  return value.trim();
}

export class AnswerSheet {
  private readonly state: AnswerSheetSnapshot;

  private constructor(state: AnswerSheetSnapshot) {
    this.state = Object.freeze({ ...state });
  }

  static reserve(input: {
    id: string;
    tournamentId: string;
    activityId: unknown;
    teamId: unknown;
    blankCode: unknown;
    taskCode: unknown;
    requestedBy: string;
    at: Date;
  }): AnswerSheet {
    requireSheetId(input.id);
    requireSheetId(input.tournamentId, 'tournamentId');
    requireSheetId(input.activityId, 'activityId');
    requireSheetId(input.teamId, 'teamId');
    requireSheetId(input.requestedBy, 'requestedBy');
    return new AnswerSheet({
      id: input.id,
      tournamentId: input.tournamentId,
      activityId: input.activityId,
      teamId: input.teamId,
      blankCode: sheetCode(input.blankCode, 'blankCode'),
      taskCode: sheetCode(input.taskCode, 'taskCode'),
      requestedBy: input.requestedBy,
      state: 'awaiting-photo',
      reservedAt: input.at.toISOString(),
      expiresAt: new Date(input.at.getTime() + RESERVATION_MS).toISOString(),
      photoId: null,
      submittedAt: null,
      rejectedAt: null,
      rejectReason: null,
    });
  }

  static restore(snapshot: AnswerSheetSnapshot): AnswerSheet {
    return new AnswerSheet(snapshot);
  }

  snapshot(): AnswerSheetSnapshot {
    return this.state;
  }

  representativeView(): RepresentativeSheetDto {
    const s = this.state;
    return {
      id: s.id,
      activityId: s.activityId,
      teamId: s.teamId,
      blankCode: s.blankCode,
      taskCode: s.taskCode,
      state: s.state,
      reservedAt: s.reservedAt,
      expiresAt: s.expiresAt,
      submittedAt: s.submittedAt,
      rejectReason: s.rejectReason,
    };
  }

  isExpired(now: Date): boolean {
    return this.state.state === 'awaiting-photo' && now.getTime() >= Date.parse(this.state.expiresAt);
  }

  heldBy(actorId: string, now: Date): AnswerSheet | null {
    if (this.state.state !== 'awaiting-photo' || this.state.requestedBy !== actorId) return null;
    if (!this.isExpired(now)) return this;
    return new AnswerSheet({ ...this.state, expiresAt: new Date(now.getTime() + RESERVATION_MS).toISOString() });
  }

  release(at: Date): AnswerSheet {
    if (!this.isExpired(at)) throw new SubmissionError('BLANK_TAKEN', 'This blank is already reserved or submitted.');
    return this.reject('reservation-expired', at, null);
  }

  releasedWithTimelyPhoto(uploadedAt: Date): boolean {
    const s = this.state;
    return (
      s.state === 'rejected' &&
      s.rejectReason === 'reservation-expired' &&
      uploadedAt.getTime() < Date.parse(s.expiresAt)
    );
  }

  reopen(): AnswerSheet {
    return new AnswerSheet({ ...this.state, state: 'awaiting-photo', rejectedAt: null, rejectReason: null });
  }

  conflict(at: Date, photoId: string | null): AnswerSheet {
    return this.reject('photo-conflict', at, photoId);
  }

  receivePhoto(photo: {
    photoId: string;
    uploadedAt: Date;
    earliestUploadedAt: Date;
    decidedAt: Date;
    teamCanPlay: boolean;
    activityFinishedAt: Date | null;
  }): {
    sheet: AnswerSheet;
    changed: boolean;
  } {
    const { photoId, uploadedAt, decidedAt } = photo;
    requireSheetId(photoId, 'photoId');
    if (this.state.state === 'submitted') {
      if (this.state.photoId !== photoId) {
        throw new SubmissionError('PHOTO_CONFLICT', 'Another photo is already attached to this sheet.');
      }
      return { sheet: this, changed: false };
    }
    if (this.state.state === 'rejected') return { sheet: this, changed: false };
    if (uploadedAt.getTime() >= Date.parse(this.state.expiresAt)) {
      return { sheet: this.reject('upload-outside-reservation', decidedAt, photoId), changed: true };
    }
    const finishedAt = photo.activityFinishedAt;
    if (finishedAt !== null && photo.earliestUploadedAt.getTime() >= finishedAt.getTime()) {
      return { sheet: this.reject('activity-finished', decidedAt, photoId), changed: true };
    }
    if (!photo.teamCanPlay) return { sheet: this.reject('team-not-eligible', decidedAt, photoId), changed: true };
    const submittedAt = new Date(Math.max(uploadedAt.getTime(), Date.parse(this.state.reservedAt))).toISOString();
    return { sheet: new AnswerSheet({ ...this.state, state: 'submitted', photoId, submittedAt }), changed: true };
  }

  private reject(reason: SheetRejectReason, at: Date, photoId: string | null): AnswerSheet {
    return new AnswerSheet({
      ...this.state,
      state: 'rejected',
      photoId,
      rejectedAt: at.toISOString(),
      rejectReason: reason,
    });
  }
}
