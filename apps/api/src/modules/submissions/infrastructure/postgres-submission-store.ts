import type { SheetRejectReason, SheetState } from '@sapientum/contracts/sheets';
import type { Sheet } from '@sapientum/game-rules';
import type { PostgresDatabase, SqlClient } from '../../../infrastructure/postgres.js';
import { PostgresActivityIntake } from '../../activities/index.js';
import {
  PostgresReviewQueue,
  PostgresReviewVerdicts,
  type ReviewQueue,
  type ReviewVerdictReader,
} from '../../reviews/index.js';
import { requirePostgresStaffPermission } from '../../staff/index.js';
import { postgresTeamCanPlay } from '../../teams/index.js';
import type {
  AnswerSheetRepository,
  PlayingTeams,
  RunningActivities,
  SheetHistory,
  SubmissionContext,
  SubmissionTransaction,
} from '../application/ports.js';
import { AnswerSheet } from '../domain/answer-sheet.js';
import { SubmissionError } from '../domain/submission-error.js';

interface SheetRow {
  id: string;
  tournament_id: string;
  activity_id: string;
  team_id: string;
  blank_code: string;
  task_code: string;
  requested_by: string;
  state: SheetState;
  reserved_at: Date;
  expires_at: Date;
  photo_id: string | null;
  submitted_at: Date | null;
  rejected_at: Date | null;
  reject_reason: SheetRejectReason | null;
}

function restore(row: SheetRow): AnswerSheet {
  return AnswerSheet.restore({
    id: row.id,
    tournamentId: row.tournament_id,
    activityId: row.activity_id,
    teamId: row.team_id,
    blankCode: row.blank_code,
    taskCode: row.task_code,
    requestedBy: row.requested_by,
    state: row.state,
    reservedAt: row.reserved_at.toISOString(),
    expiresAt: row.expires_at.toISOString(),
    photoId: row.photo_id,
    submittedAt: row.submitted_at?.toISOString() ?? null,
    rejectedAt: row.rejected_at?.toISOString() ?? null,
    rejectReason: row.reject_reason,
  });
}

class PostgresAnswerSheetRepository implements AnswerSheetRepository {
  constructor(private readonly sql: SqlClient) {}

  async lockTeam(tournamentId: string, activityId: string, teamId: string): Promise<void> {
    await this.sql.query("SELECT pg_advisory_xact_lock(hashtext('answer-sheets'), hashtext($1))", [
      JSON.stringify([tournamentId, activityId, teamId]),
    ]);
  }

  find(sheetId: string): Promise<AnswerSheet | null> {
    return this.one('SELECT * FROM answer_sheets WHERE id = $1', [sheetId]);
  }

  findLive(
    tournamentId: string,
    activityId: string,
    teamId: string,
    taskCode: string,
    blankCode: string,
  ): Promise<AnswerSheet | null> {
    return this.one(
      `SELECT * FROM answer_sheets WHERE tournament_id = $1 AND activity_id = $2 AND team_id = $3
       AND task_code = $4 AND blank_code = $5 AND state <> 'rejected'`,
      [tournamentId, activityId, teamId, taskCode, blankCode],
    );
  }

  async insert(sheet: AnswerSheet): Promise<void> {
    const s = sheet.snapshot();
    try {
      await this.sql.query(
        `INSERT INTO answer_sheets
          (id, tournament_id, activity_id, team_id, blank_code, task_code, requested_by, state, reserved_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          s.id,
          s.tournamentId,
          s.activityId,
          s.teamId,
          s.blankCode,
          s.taskCode,
          s.requestedBy,
          s.state,
          s.reservedAt,
          s.expiresAt,
        ],
      );
    } catch (error) {
      if (
        (error as { code?: string }).code === '23505' &&
        (error as { constraint?: string }).constraint === 'answer_sheets_live_blank'
      ) {
        throw new SubmissionError('BLANK_TAKEN', 'This blank is already reserved or submitted.');
      }
      throw error;
    }
  }

  async update(sheet: AnswerSheet): Promise<void> {
    const s = sheet.snapshot();
    const result = await this.sql.query(
      `UPDATE answer_sheets SET state = $1, photo_id = $2, submitted_at = $3, rejected_at = $4, reject_reason = $5,
         expires_at = $6
       WHERE id = $7 AND state = 'awaiting-photo'`,
      [s.state, s.photoId, s.submittedAt, s.rejectedAt, s.rejectReason, s.expiresAt, s.id],
    );
    if (result.rowCount !== 1) throw new SubmissionError('SHEET_CHANGED', 'Sheet is no longer awaiting a photo.');
  }

  async listRequestedBy(tournamentId: string, userId: string, limit: number): Promise<readonly AnswerSheet[]> {
    const { rows } = await this.sql.query<SheetRow>(
      `SELECT * FROM answer_sheets WHERE tournament_id = $1 AND requested_by = $2
       ORDER BY reserved_at DESC, id DESC LIMIT $3`,
      [tournamentId, userId, limit],
    );
    return rows.map(restore);
  }

  private async one(text: string, values: unknown[]): Promise<AnswerSheet | null> {
    const { rows } = await this.sql.query<SheetRow>(text, values);
    return rows[0] ? restore(rows[0]) : null;
  }
}

export class PostgresSheetHistory implements SheetHistory {
  constructor(
    private readonly sql: SqlClient,
    private readonly verdicts: ReviewVerdictReader,
  ) {}

  async list(tournamentId: string, activityId: string, teamId: string, limit: number): Promise<readonly Sheet[]> {
    const { rows } = await this.sql.query<{ id: string; blank_code: string; task_code: string }>(
      `SELECT id, blank_code, task_code FROM answer_sheets
       WHERE tournament_id = $1 AND activity_id = $2 AND team_id = $3 AND state <> 'rejected'
       ORDER BY reserved_at, id LIMIT $4`,
      [tournamentId, activityId, teamId, limit],
    );
    if (rows.length === 0) return [];
    const checked = await this.verdicts.forTeam({ tournamentId, activityId, teamId, limit });
    const verdicts = new Map(checked.map((item) => [item.sheetId, item.verdict]));
    return rows.map((row) => ({
      blankCode: row.blank_code,
      taskCode: row.task_code,
      verdict: verdicts.get(row.id) ?? null,
    }));
  }
}

export type SubmissionDependencyFactory = (sql: SqlClient) => {
  teams: PlayingTeams;
  activities: RunningActivities;
  history: SheetHistory;
  reviewQueue: ReviewQueue;
};

export const postgresSubmissionDependencies: SubmissionDependencyFactory = (sql) => ({
  teams: { canPlay: (tournamentId, teamId) => postgresTeamCanPlay(sql, tournamentId, teamId) },
  activities: new PostgresActivityIntake(sql),
  history: new PostgresSheetHistory(sql, new PostgresReviewVerdicts(sql)),
  reviewQueue: new PostgresReviewQueue(sql),
});

export class PostgresSubmissionStore implements SubmissionTransaction {
  constructor(
    private readonly database: PostgresDatabase,
    private readonly dependencies: SubmissionDependencyFactory = postgresSubmissionDependencies,
  ) {}

  run<T>(operation: (context: SubmissionContext) => Promise<T>): Promise<T> {
    return this.database.transaction((sql) =>
      operation({
        sheets: new PostgresAnswerSheetRepository(sql),
        ...this.dependencies(sql),
        requireRepresentative: (tournamentId, actorId) =>
          requirePostgresStaffPermission(sql, tournamentId, actorId, 'answers.submit'),
      }),
    );
  }
}
