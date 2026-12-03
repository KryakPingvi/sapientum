import type {
  CheckedReviewDto,
  HeldReviewDto,
  PendingReviewDto,
  TeamSheetVerdictDto,
} from '@sapientum/contracts/reviews';
import type { ReviewItem, ReviewSheet } from '../domain/review-item.js';
import type { ReviewFilter } from '../domain/review-request.js';

export interface ReviewQueue {
  enqueue(sheet: ReviewSheet): Promise<void>;
}

export interface ReviewVerdictReader {
  forTeam(input: {
    tournamentId: string;
    activityId: string;
    teamId: string;
    limit?: number;
  }): Promise<readonly TeamSheetVerdictDto[]>;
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
  save(item: ReviewItem): Promise<void>;
  recordRevocation(revocation: {
    sheetId: string;
    reviewerId: string;
    revokedBy: string;
    revokedAt: string;
  }): Promise<void>;
}

export interface ReviewSummaryReader {
  checked(tournamentId: string, limit: number, after: string | null): Promise<readonly CheckedReviewDto[]>;
  held(tournamentId: string, limit: number, after: string | null): Promise<readonly HeldReviewDto[]>;
  pending(
    tournamentId: string,
    now: string,
    limit: number,
    after: string | null,
  ): Promise<readonly Omit<PendingReviewDto, 'unavailable'>[]>;
  unavailable(
    tournamentId: string,
    activityIds: readonly string[],
    filled: readonly ReviewTaskKey[],
  ): Promise<readonly { activityId: string; unavailable: number }[]>;
}

export interface ReviewTask {
  activityName: string;
  activityType: string;
  statement: string | null;
  answer: string | null;
}

export interface ReviewTaskKey {
  activityId: string;
  taskCode: string;
}

export interface ReviewTaskReader {
  readTask(tournamentId: string, activityId: string, taskCode: string): Promise<ReviewTask | null>;
  filledTasks(tournamentId: string, activityIds: readonly string[]): Promise<readonly ReviewTaskKey[]>;
}

export interface ReviewPhotoLinks {
  issuePhotoReadLink(photoId: string): Promise<string>;
}

export interface ReviewScoring {
  sheetChecked(sheet: { tournamentId: string; activityId: string; teamId: string }): Promise<void>;
}

export interface ReviewContext {
  reviews: ReviewRepository;
  summary: ReviewSummaryReader;
  tasks: ReviewTaskReader;
  photos: ReviewPhotoLinks;
  scoring: ReviewScoring;
  requirePermission(
    tournamentId: string,
    actorId: string,
    permission: 'reviews.check' | 'tournament.manage',
  ): Promise<void>;
}

export interface ReviewTransaction {
  run<T>(operation: (context: ReviewContext) => Promise<T>): Promise<T>;
}

export interface ReviewRuntime {
  now(): string;
}
