import type {
  CheckedReviewDto,
  HeldReviewDto,
  PendingReviewDto,
  ReviewNextResponse,
  ReviewPage,
  ReviewRevocationDto,
} from '@sapientum/contracts/reviews';
import { ReviewError } from '../domain/review-error.js';
import { leaseUntil, requireReviewId, type ReviewItem } from '../domain/review-item.js';
import { parseReviewFilter, parseReviewPage, parseReviewVerdict, type ReviewFilter } from '../domain/review-request.js';
import type { ReviewContext, ReviewRuntime, ReviewSummaryReader, ReviewTransaction } from './ports.js';

interface FilterInput {
  actorId: string;
  tournamentId: string;
  activityId: unknown;
  teamIds: unknown;
  taskCodes: unknown;
}

interface PageInput {
  actorId: string;
  tournamentId: string;
  limit: string | null;
  after: string | null;
}

export class ReviewService {
  constructor(
    private readonly transactions: ReviewTransaction,
    private readonly runtime: ReviewRuntime,
  ) {}

  async next(input: FilterInput): Promise<ReviewNextResponse> {
    const filter = parseReviewFilter(input);
    return this.transactions.run(async (context) => {
      await this.requirePermission(context, input, 'reviews.check');
      await context.reviews.lockReviewer(input.tournamentId, input.actorId);
      return this.card(context, await this.lease(context, input, filter));
    });
  }

  async checkAndTakeNext(input: FilterInput & { sheetId: string; verdict: unknown }): Promise<ReviewNextResponse> {
    const filter = parseReviewFilter(input);
    const verdict = parseReviewVerdict(input.verdict);
    return this.transactions.run(async (context) => {
      await this.requirePermission(context, input, 'reviews.check');
      await context.reviews.lockReviewer(input.tournamentId, input.actorId);
      const current = await this.locked(context, input);
      if (!current.hasVerdict(input.actorId, verdict)) {
        const checked = current.check(input.actorId, verdict, this.runtime.now());
        await context.reviews.save(checked);
        await context.scoring.sheetChecked(checked.snapshot());
      }
      return this.card(context, await this.lease(context, input, filter));
    });
  }

  revoke(input: {
    actorId: string;
    tournamentId: string;
    sheetId: string;
    reviewerId: unknown;
  }): Promise<ReviewRevocationDto> {
    return this.transactions.run(async (context) => {
      await this.requirePermission(context, input, 'tournament.manage');
      requireReviewId(input.reviewerId);
      const reviewerId = input.reviewerId;
      await context.reviews.lockReviewer(input.tournamentId, reviewerId);
      const released = (await this.locked(context, input)).revoke(reviewerId);
      await context.reviews.save(released);
      const revocation = {
        sheetId: input.sheetId,
        reviewerId,
        revokedBy: input.actorId,
        revokedAt: this.runtime.now(),
      };
      await context.reviews.recordRevocation(revocation);
      return revocation;
    });
  }

  checked(input: PageInput): Promise<ReviewPage<CheckedReviewDto>> {
    return this.summary(input, (summary, limit, after) => summary.checked(input.tournamentId, limit, after));
  }

  held(input: PageInput): Promise<ReviewPage<HeldReviewDto>> {
    return this.summary(input, (summary, limit, after) => summary.held(input.tournamentId, limit, after));
  }

  pending(input: PageInput): Promise<ReviewPage<PendingReviewDto>> {
    const now = this.runtime.now();
    return this.summary(
      input,
      async (summary, limit, after, context) => {
        const rows = await summary.pending(input.tournamentId, now, limit, after);
        const activityIds = rows.map((row) => row.activityId);
        const filled = await context.tasks.filledTasks(input.tournamentId, activityIds);
        const counts = new Map(
          (await summary.unavailable(input.tournamentId, activityIds, filled)).map((row) => [
            row.activityId,
            row.unavailable,
          ]),
        );
        return rows.map((row) => ({ ...row, unavailable: counts.get(row.activityId) ?? 0 }));
      },
      (item) => item.activityId,
    );
  }

  private async summary<T extends { sheetId: string } | { activityId: string }>(
    input: PageInput,
    read: (
      summary: ReviewSummaryReader,
      limit: number,
      after: string | null,
      context: ReviewContext,
    ) => Promise<readonly T[]>,
    cursor: (item: T) => string = (item) => (item as { sheetId: string }).sheetId,
  ): Promise<ReviewPage<T>> {
    const { limit, after } = parseReviewPage(input);
    return this.transactions.run(async (context) => {
      await this.requirePermission(context, input, 'tournament.manage');
      const rows = await read(context.summary, limit + 1, after, context);
      const items = rows.slice(0, limit);
      return { items, nextCursor: rows.length > limit ? cursor(items[items.length - 1]!) : null };
    });
  }

  private async requirePermission(
    context: ReviewContext,
    input: { actorId: string; tournamentId: string },
    permission: 'reviews.check' | 'tournament.manage',
  ): Promise<void> {
    requireReviewId(input.tournamentId);
    requireReviewId(input.actorId);
    await context.requirePermission(input.tournamentId, input.actorId, permission);
  }

  private async locked(context: ReviewContext, input: { tournamentId: string; sheetId: string }): Promise<ReviewItem> {
    requireReviewId(input.sheetId);
    const item = await context.reviews.lock(input.tournamentId, input.sheetId);
    if (!item) throw new ReviewError('NOT_FOUND', 'Sheet is not in the review queue of this tournament.');
    return item;
  }

  private async lease(
    context: ReviewContext,
    input: { actorId: string; tournamentId: string },
    filter: ReviewFilter,
  ): Promise<ReviewItem | null> {
    const now = this.runtime.now();
    const held = await context.reviews.activeLease(input.tournamentId, input.actorId, now);
    return (
      held ??
      context.reviews.leaseNext({
        tournamentId: input.tournamentId,
        reviewerId: input.actorId,
        filter,
        now,
        until: leaseUntil(now),
      })
    );
  }

  private async card(context: ReviewContext, item: ReviewItem | null): Promise<ReviewNextResponse> {
    if (!item) return { card: null };
    const s = item.snapshot();
    const task = await context.tasks.readTask(s.tournamentId, s.activityId, s.taskCode);
    if (!task || task.statement === null || task.answer === null) {
      throw new ReviewError('TASK_UNAVAILABLE', 'The task of this sheet has no statement or answer.');
    }
    return {
      card: {
        sheetId: s.sheetId,
        activityId: s.activityId,
        activityName: task.activityName,
        activityType: task.activityType,
        blankCode: s.blankCode,
        taskCode: s.taskCode,
        statement: task.statement,
        answer: task.answer,
        photoUrl: await context.photos.issuePhotoReadLink(s.photoId),
        leaseExpiresAt: s.leaseExpiresAt!,
      },
    };
  }
}
