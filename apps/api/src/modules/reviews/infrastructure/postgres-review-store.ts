import {
  REVIEW_TEAM_SHEETS_LIMIT,
  type CheckedReviewDto,
  type HeldReviewDto,
  type PendingReviewDto,
  type ReviewVerdict,
  type TeamSheetVerdictDto,
} from '@sapientum/contracts/reviews';
import type { PostgresDatabase, SqlClient } from '../../../infrastructure/postgres.js';
import { requirePostgresStaffPermission } from '../../staff/index.js';
import type {
  ReviewContext,
  ReviewPhotoLinks,
  ReviewScoring,
  ReviewQueue,
  ReviewRepository,
  ReviewSummaryReader,
  ReviewTaskKey,
  ReviewTaskReader,
  ReviewTransaction,
  ReviewVerdictReader,
} from '../application/ports.js';
import { ReviewError } from '../domain/review-error.js';
import { ReviewItem, requireReviewId, requireReviewSheet, type ReviewSheet } from '../domain/review-item.js';
import { requireTeamSheetsLimit, type ReviewFilter } from '../domain/review-request.js';

interface ReviewRow {
  sheet_id: string;
  tournament_id: string;
  activity_id: string;
  team_id: string;
  blank_code: string;
  task_code: string;
  photo_id: string;
  submitted_at: Date;
  reviewer_id: string | null;
  leased_at: Date | null;
  lease_expires_at: Date | null;
  verdict: ReviewVerdict | null;
  checked_at: Date | null;
}

function restore(row: ReviewRow): ReviewItem {
  return ReviewItem.restore({
    sheetId: row.sheet_id,
    tournamentId: row.tournament_id,
    activityId: row.activity_id,
    teamId: row.team_id,
    blankCode: row.blank_code,
    taskCode: row.task_code,
    photoId: row.photo_id,
    submittedAt: row.submitted_at.toISOString(),
    reviewerId: row.reviewer_id,
    leasedAt: row.leased_at?.toISOString() ?? null,
    leaseExpiresAt: row.lease_expires_at?.toISOString() ?? null,
    verdict: row.verdict,
    checkedAt: row.checked_at?.toISOString() ?? null,
  });
}

class PostgresReviewRepository implements ReviewRepository {
  constructor(private readonly sql: SqlClient) {}

  async lockReviewer(tournamentId: string, reviewerId: string): Promise<void> {
    await this.sql.query("SELECT pg_advisory_xact_lock(hashtext('reviews'), hashtext($1 || '/' || $2))", [
      tournamentId,
      reviewerId,
    ]);
  }

  async activeLease(tournamentId: string, reviewerId: string, now: string): Promise<ReviewItem | null> {
    const { rows } = await this.sql.query<ReviewRow>(
      `SELECT * FROM review_items WHERE tournament_id = $1 AND verdict IS NULL AND reviewer_id = $2
       AND lease_expires_at > $3 ORDER BY submitted_at, sheet_id LIMIT 1`,
      [tournamentId, reviewerId, now],
    );
    return rows[0] ? restore(rows[0]) : null;
  }

  async leaseNext(input: {
    tournamentId: string;
    reviewerId: string;
    filter: ReviewFilter;
    now: string;
    until: string;
  }): Promise<ReviewItem | null> {
    const { rows } = await this.sql.query<ReviewRow>(
      `WITH next AS (
         SELECT sheet_id FROM review_items r
         WHERE r.tournament_id = $1 AND r.verdict IS NULL
           AND (r.lease_expires_at IS NULL OR r.lease_expires_at <= $3)
           AND ($5::text IS NULL OR r.activity_id = $5)
           AND (cardinality($6::text[]) = 0 OR r.team_id = ANY($6))
           AND (cardinality($7::text[]) = 0 OR r.task_code = ANY($7))
           AND NOT EXISTS (SELECT 1 FROM review_revocations v WHERE v.sheet_id = r.sheet_id AND v.reviewer_id = $2)
         ORDER BY r.submitted_at, r.sheet_id
         LIMIT 1
         FOR UPDATE SKIP LOCKED
       )
       UPDATE review_items i SET reviewer_id = $2, lease_expires_at = $4,
         leased_at = CASE WHEN i.reviewer_id = $2 THEN i.leased_at ELSE $3 END
       FROM next WHERE i.sheet_id = next.sheet_id
       RETURNING i.*`,
      [
        input.tournamentId,
        input.reviewerId,
        input.now,
        input.until,
        input.filter.activityId,
        input.filter.teamIds,
        input.filter.taskCodes,
      ],
    );
    return rows[0] ? restore(rows[0]) : null;
  }

  async lock(tournamentId: string, sheetId: string): Promise<ReviewItem | null> {
    const { rows } = await this.sql.query<ReviewRow>(
      'SELECT * FROM review_items WHERE tournament_id = $1 AND sheet_id = $2 FOR UPDATE',
      [tournamentId, sheetId],
    );
    return rows[0] ? restore(rows[0]) : null;
  }

  async save(item: ReviewItem): Promise<void> {
    const s = item.snapshot();
    const result = await this.sql.query(
      `UPDATE review_items SET reviewer_id = $1, leased_at = $2, lease_expires_at = $3, verdict = $4, checked_at = $5
       WHERE sheet_id = $6 AND verdict IS NULL`,
      [s.reviewerId, s.leasedAt, s.leaseExpiresAt, s.verdict, s.checkedAt, s.sheetId],
    );
    if (result.rowCount !== 1) throw new ReviewError('ALREADY_CHECKED', 'The sheet is already checked.');
  }

  async recordRevocation(revocation: {
    sheetId: string;
    reviewerId: string;
    revokedBy: string;
    revokedAt: string;
  }): Promise<void> {
    await this.sql.query(
      'INSERT INTO review_revocations (sheet_id, reviewer_id, revoked_by, revoked_at) VALUES ($1, $2, $3, $4)',
      [revocation.sheetId, revocation.reviewerId, revocation.revokedBy, revocation.revokedAt],
    );
  }
}

class PostgresReviewSummary implements ReviewSummaryReader {
  constructor(private readonly sql: SqlClient) {}

  async checked(tournamentId: string, limit: number, after: string | null): Promise<readonly CheckedReviewDto[]> {
    let cursor: Date | null = null;
    if (after !== null) {
      const { rows } = await this.sql.query<{ checked_at: Date }>(
        'SELECT checked_at FROM review_items WHERE tournament_id = $1 AND sheet_id = $2 AND verdict IS NOT NULL',
        [tournamentId, after],
      );
      if (!rows[0]) throw new ReviewError('INVALID_INPUT', 'after must be a sheet from the checked list.');
      cursor = rows[0].checked_at;
    }
    const { rows } = await this.sql.query<ReviewRow>(
      `SELECT * FROM review_items WHERE tournament_id = $1 AND verdict IS NOT NULL
       AND ($2::timestamptz IS NULL OR (checked_at, sheet_id) > ($2, $3))
       ORDER BY checked_at, sheet_id LIMIT $4`,
      [tournamentId, cursor, after, limit],
    );
    return rows.map((row) => ({
      sheetId: row.sheet_id,
      activityId: row.activity_id,
      teamId: row.team_id,
      blankCode: row.blank_code,
      taskCode: row.task_code,
      reviewerId: row.reviewer_id!,
      verdict: row.verdict!,
      checkedAt: row.checked_at!.toISOString(),
    }));
  }

  async held(tournamentId: string, limit: number, after: string | null): Promise<readonly HeldReviewDto[]> {
    const { rows } = await this.sql.query<ReviewRow>(
      `SELECT * FROM review_items WHERE tournament_id = $1 AND verdict IS NULL AND reviewer_id IS NOT NULL
       AND ($2::text IS NULL OR sheet_id > $2) ORDER BY sheet_id LIMIT $3`,
      [tournamentId, after, limit],
    );
    return rows.map((row) => ({
      sheetId: row.sheet_id,
      activityId: row.activity_id,
      blankCode: row.blank_code,
      taskCode: row.task_code,
      reviewerId: row.reviewer_id!,
      leasedAt: row.leased_at!.toISOString(),
      leaseExpiresAt: row.lease_expires_at!.toISOString(),
    }));
  }

  async pending(
    tournamentId: string,
    now: string,
    limit: number,
    after: string | null,
  ): Promise<readonly Omit<PendingReviewDto, 'unavailable'>[]> {
    const { rows } = await this.sql.query<{ activity_id: string; waiting: number; held: number; revoked: number }>(
      `SELECT r.activity_id, count(*)::int AS waiting,
         count(*) FILTER (WHERE r.lease_expires_at > $2)::int AS held,
         count(*) FILTER (WHERE (r.lease_expires_at IS NULL OR r.lease_expires_at <= $2)
           AND EXISTS (SELECT 1 FROM review_revocations v WHERE v.sheet_id = r.sheet_id))::int AS revoked
       FROM review_items r
       WHERE r.tournament_id = $1 AND r.verdict IS NULL AND ($3::text IS NULL OR r.activity_id > $3)
       GROUP BY r.activity_id ORDER BY r.activity_id LIMIT $4`,
      [tournamentId, now, after, limit],
    );
    return rows.map((row) => ({
      activityId: row.activity_id,
      waiting: row.waiting,
      held: row.held,
      revoked: row.revoked,
    }));
  }

  async unavailable(
    tournamentId: string,
    activityIds: readonly string[],
    filled: readonly ReviewTaskKey[],
  ): Promise<readonly { activityId: string; unavailable: number }[]> {
    const { rows } = await this.sql.query<{ activityId: string; unavailable: number }>(
      `SELECT r.activity_id AS "activityId", count(*)::int AS unavailable FROM review_items r
       WHERE r.tournament_id = $1 AND r.verdict IS NULL AND r.activity_id = ANY($2::text[])
         AND NOT EXISTS (
           SELECT 1 FROM unnest($3::text[], $4::text[]) AS f(activity_id, task_code)
           WHERE f.activity_id = r.activity_id AND f.task_code = r.task_code)
       GROUP BY r.activity_id`,
      [tournamentId, activityIds, filled.map((task) => task.activityId), filled.map((task) => task.taskCode)],
    );
    return rows;
  }
}

export class PostgresReviewQueue implements ReviewQueue {
  constructor(private readonly sql: SqlClient) {}

  async enqueue(sheet: ReviewSheet): Promise<void> {
    const s = requireReviewSheet(sheet);
    await this.sql.query(
      `INSERT INTO review_items (sheet_id, tournament_id, activity_id, team_id, blank_code, task_code, photo_id, submitted_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (sheet_id) DO NOTHING`,
      [s.sheetId, s.tournamentId, s.activityId, s.teamId, s.blankCode, s.taskCode, s.photoId, s.submittedAt],
    );
  }
}

export class PostgresReviewVerdicts implements ReviewVerdictReader {
  constructor(private readonly sql: SqlClient) {}

  async forTeam(input: {
    tournamentId: string;
    activityId: string;
    teamId: string;
    limit?: number;
  }): Promise<readonly TeamSheetVerdictDto[]> {
    for (const id of [input.tournamentId, input.activityId, input.teamId]) requireReviewId(id);
    const limit = requireTeamSheetsLimit(input.limit ?? REVIEW_TEAM_SHEETS_LIMIT);
    const { rows } = await this.sql.query<ReviewRow>(
      `SELECT sheet_id, blank_code, task_code, verdict FROM review_items
       WHERE tournament_id = $1 AND activity_id = $2 AND team_id = $3 ORDER BY submitted_at, sheet_id LIMIT $4`,
      [input.tournamentId, input.activityId, input.teamId, limit],
    );
    return rows.map((row) => ({
      sheetId: row.sheet_id,
      blankCode: row.blank_code,
      taskCode: row.task_code,
      verdict: row.verdict,
    }));
  }

  async lease(
    tournamentId: string,
    sheetId: string,
  ): Promise<{ activityId: string; teamId: string; reviewerId: string | null; leaseExpiresAt: string | null } | null> {
    const { rows } = await this.sql.query<ReviewRow>(
      'SELECT activity_id, team_id, reviewer_id, lease_expires_at FROM review_items WHERE tournament_id = $1 AND sheet_id = $2',
      [tournamentId, sheetId],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      activityId: row.activity_id,
      teamId: row.team_id,
      reviewerId: row.reviewer_id,
      leaseExpiresAt: row.lease_expires_at?.toISOString() ?? null,
    };
  }
}

export type ReviewDependencyFactory = (sql: SqlClient) => {
  tasks: ReviewTaskReader;
  photos: ReviewPhotoLinks;
  scoring: ReviewScoring;
};

export class PostgresReviewStore implements ReviewTransaction {
  constructor(
    private readonly database: PostgresDatabase,
    private readonly dependencies: ReviewDependencyFactory,
  ) {}

  run<T>(operation: (context: ReviewContext) => Promise<T>): Promise<T> {
    return this.database.transaction((sql) =>
      operation({
        reviews: new PostgresReviewRepository(sql),
        summary: new PostgresReviewSummary(sql),
        ...this.dependencies(sql),
        requirePermission: (tournamentId, actorId, permission) =>
          requirePostgresStaffPermission(sql, tournamentId, actorId, permission),
      }),
    );
  }
}
