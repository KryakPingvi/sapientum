import type { CheckedReviewDto, StalledReviewDto, TeamSheetVerdictDto } from '@sapientum/contracts/reviews';
import type { ReviewItem, ReviewSheet } from '../domain/review-item.js';
import type { ReviewFilter } from '../domain/review-request.js';

export interface ReviewQueue {
  enqueue(sheet: ReviewSheet): Promise<void>;
}

export interface ReviewVerdictReader {
  forTeam(input: { tournamentId: string; activityId: string; teamId: string }): Promise<readonly TeamSheetVerdictDto[]>;
}

export interface ReviewRepository {
  lockReviewer(tournamentId: string, reviewerId: string): Promise<void>;
  activeLease(tournamentId: string, reviewerId: string, now: string): Promise<ReviewItem | null>;
  leaseNext(input: {
    tournamentId: string;
    reviewerId: string;
    filter: ReviewFilter;
    now: string;
    until: string;
  }): Promise<ReviewItem | null>;
  lock(tournamentId: string, sheetId: string): Promise<ReviewItem | null>;
  saveVerdict(item: ReviewItem): Promise<void>;
  revoke(item: ReviewItem, revocation: { reviewerId: string; revokedBy: string; revokedAt: string }): Promise<void>;
  checked(tournamentId: string, limit: number, after: string | null): Promise<readonly CheckedReviewDto[]>;
  stalled(tournamentId: string, now: string, limit: number, after: string | null): Promise<readonly StalledReviewDto[]>;
}

export interface ReviewContext {
  reviews: ReviewRepository;
  requirePermission(
    tournamentId: string,
    actorId: string,
    permission: 'reviews.check' | 'tournament.manage',
  ): Promise<void>;
}

export interface ReviewTransaction {
  run<T>(operation: (context: ReviewContext) => Promise<T>): Promise<T>;
}

export interface ReviewTaskReader {
  readTask(activityId: string, taskCode: string): Promise<{ statement: string; answer: string }>;
}

export interface ReviewPhotoLinks {
  issuePhotoReadLink(photoId: string): Promise<string>;
}

export interface ReviewRuntime {
  now(): string;
}
