import type {
  CheckedReviewDto,
  ReviewCardDto,
  ReviewNextResponse,
  ReviewPage,
  ReviewRevocationDto,
  StalledReviewDto,
} from '@sapientum/contracts/reviews';
import { ReviewError } from '../domain/review-error.js';
import { leaseUntil, requireReviewId, type ReviewItem } from '../domain/review-item.js';
import { parseReviewFilter, parseReviewPage, parseReviewVerdict, type ReviewFilter } from '../domain/review-request.js';
import type { ReviewContext, ReviewPhotoLinks, ReviewRuntime, ReviewTaskReader, ReviewTransaction } from './ports.js';

interface FilterInput {
  actorId: string;
  tournamentId: string;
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
    private readonly tasks: ReviewTaskReader,
    private readonly photos: ReviewPhotoLinks,
    private readonly runtime: ReviewRuntime,
  ) {}

  async next(input: FilterInput): Promise<ReviewNextResponse> {
    const filter = parseReviewFilter(input);
    const item = await this.transactions.run(async (context) => {
      await this.requirePermission(context, input, 'reviews.check');
      return this.lease(context, input, filter);
    });
    return this.card(item);
  }

  async verdict(input: FilterInput & { sheetId: string; verdict: unknown }): Promise<ReviewNextResponse> {
    const filter = parseReviewFilter(input);
    const verdict = parseReviewVerdict(input.verdict);
    const item = await this.transactions.run(async (context) => {
      await this.requirePermission(context, input, 'reviews.check');
      const current = await this.locked(context, input);
      await context.reviews.saveVerdict(current.check(input.actorId, verdict, this.runtime.now()));
      return this.lease(context, input, filter);
    });
    return this.card(item);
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
      const released = (await this.locked(context, input)).revoke(reviewerId);
      const revocation = { reviewerId, revokedBy: input.actorId, revokedAt: this.runtime.now() };
      await context.reviews.revoke(released, revocation);
      return { sheetId: input.sheetId, ...revocation };
    });
  }

  checked(input: PageInput): Promise<ReviewPage<CheckedReviewDto>> {
    return this.summary(input, (context, limit, after) => context.reviews.checked(input.tournamentId, limit, after));
  }

  stalled(input: PageInput): Promise<ReviewPage<StalledReviewDto>> {
    return this.summary(input, (context, limit, after) =>
      context.reviews.stalled(input.tournamentId, this.runtime.now(), limit, after),
    );
  }

  private async summary<T extends { sheetId: string }>(
    input: PageInput,
    read: (context: ReviewContext, limit: number, after: string | null) => Promise<readonly T[]>,
  ): Promise<ReviewPage<T>> {
    const { limit, after } = parseReviewPage(input);
    return this.transactions.run(async (context) => {
      await this.requirePermission(context, input, 'tournament.manage');
      const rows = await read(context, limit + 1, after);
      const items = rows.slice(0, limit);
      return { items, nextCursor: rows.length > limit ? items[items.length - 1]!.sheetId : null };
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
    await context.reviews.lockReviewer(input.tournamentId, input.actorId);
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

  private async card(item: ReviewItem | null): Promise<ReviewNextResponse> {
    if (!item) return { card: null };
    const s = item.snapshot();
    const [task, photoUrl] = await Promise.all([
      this.tasks.readTask(s.activityId, s.taskCode),
      this.photos.issuePhotoReadLink(s.photoId),
    ]);
    const card: ReviewCardDto = {
      sheetId: s.sheetId,
      blankCode: s.blankCode,
      taskCode: s.taskCode,
      statement: task.statement,
      answer: task.answer,
      photoUrl,
      leaseExpiresAt: s.leaseExpiresAt!,
    };
    return { card };
  }
}
