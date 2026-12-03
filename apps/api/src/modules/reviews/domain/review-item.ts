import { REVIEW_LEASE_MINUTES, type ReviewVerdict } from '@sapientum/contracts/reviews';
import { ReviewError } from './review-error.js';

export function requireReviewId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 200) {
    throw new ReviewError('INVALID_INPUT', 'Identifier must be a nonempty string of at most 200 characters.');
  }
}

export function leaseUntil(now: string): string {
  return new Date(Date.parse(now) + REVIEW_LEASE_MINUTES * 60_000).toISOString();
}

export interface ReviewSheet {
  sheetId: string;
  tournamentId: string;
  activityId: string;
  teamId: string;
  blankCode: string;
  taskCode: string;
  photoId: string;
  submittedAt: string;
}

export function requireReviewSheet(sheet: ReviewSheet): ReviewSheet {
  const { sheetId, tournamentId, activityId, teamId, blankCode, taskCode, photoId, submittedAt } = sheet;
  for (const id of [sheetId, tournamentId, activityId, teamId, blankCode, taskCode, photoId]) requireReviewId(id);
  if (typeof submittedAt !== 'string' || Number.isNaN(Date.parse(submittedAt))) {
    throw new ReviewError('INVALID_INPUT', 'submittedAt must be a date.');
  }
  return {
    sheetId,
    tournamentId,
    activityId,
    teamId,
    blankCode,
    taskCode,
    photoId,
    submittedAt: new Date(submittedAt).toISOString(),
  };
}

export interface ReviewItemState extends ReviewSheet {
  reviewerId: string | null;
  leasedAt: string | null;
  leaseExpiresAt: string | null;
  verdict: ReviewVerdict | null;
  checkedAt: string | null;
}

export class ReviewItem {
  private readonly state: ReviewItemState;

  private constructor(state: ReviewItemState) {
    this.state = Object.freeze({ ...state });
  }

  static restore(state: ReviewItemState): ReviewItem {
    return new ReviewItem(state);
  }

  snapshot(): ReviewItemState {
    return this.state;
  }

  hasVerdict(reviewerId: string, verdict: ReviewVerdict): boolean {
    return this.state.verdict === verdict && this.state.reviewerId === reviewerId;
  }

  check(reviewerId: string, verdict: ReviewVerdict, now: string): ReviewItem {
    this.requirePending();
    if (this.state.reviewerId !== reviewerId || this.state.leaseExpiresAt === null) {
      throw new ReviewError('LEASE_NOT_HELD', 'This sheet is not leased to you.');
    }
    if (Date.parse(this.state.leaseExpiresAt) <= Date.parse(now)) {
      throw new ReviewError('LEASE_EXPIRED', 'Your lease on this sheet has expired.');
    }
    return new ReviewItem({ ...this.state, verdict, checkedAt: now, leasedAt: null, leaseExpiresAt: null });
  }

  revoke(reviewerId: string): ReviewItem {
    this.requirePending();
    if (this.state.reviewerId !== reviewerId) {
      throw new ReviewError('HOLDER_CHANGED', 'The sheet is not held by this reviewer.');
    }
    return new ReviewItem({ ...this.state, reviewerId: null, leasedAt: null, leaseExpiresAt: null });
  }

  private requirePending(): void {
    if (this.state.verdict !== null) throw new ReviewError('ALREADY_CHECKED', 'The sheet is already checked.');
  }
}
