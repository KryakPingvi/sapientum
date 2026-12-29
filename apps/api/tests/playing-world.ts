import { readFileSync } from 'node:fs';
import type { ActivityStatus, ActivityType } from '@sapientum/contracts/activities';
import type { TournamentStatus } from '@sapientum/contracts/tournaments';
import type { Verdict } from '@sapientum/game-rules';
import type { PostgresDatabase } from '../src/infrastructure/postgres.js';
import { PostgresActivityIntake } from '../src/modules/activities/index.js';
import { PostgresReviewQueue, PostgresReviewVerdicts } from '../src/modules/reviews/index.js';
import { PostgresSheetHistory, type SubmissionDependencyFactory } from '../src/modules/submissions/index.js';
import { postgresTeamCanPlay } from '../src/modules/teams/index.js';
import { readPostgresTournamentStatus } from '../src/modules/tournaments/index.js';

export const sheetMigrations = [
  '001-staff.sql',
  '002-teams.sql',
  '005-tournaments.sql',
  '006-team-blocks.sql',
  '007-activities.sql',
  '008-activity-status.sql',
  '009-answer-sheets.sql',
  '011-review-queue.sql',
  '012-activity-finish-bonuses.sql',
  '015-labyrinth.sql',
  '014-sheet-activity-finished.sql',
  '016-sheet-photo-conflict.sql',
  '022-reservation-order.sql',
].map((name) => readFileSync(new URL(`../../migrations/${name}`, import.meta.url), 'utf8'));

export const playingDependencies: SubmissionDependencyFactory = (sql) => ({
  tournaments: { status: (tournamentId) => readPostgresTournamentStatus(sql, tournamentId) },
  teams: { canPlay: (tournamentId, teamId) => postgresTeamCanPlay(sql, tournamentId, teamId) },
  activities: new PostgresActivityIntake(sql),
  history: new PostgresSheetHistory(sql, new PostgresReviewVerdicts(sql)),
  reviewQueue: new PostgresReviewQueue(sql),
});

export async function seedPlay(
  database: PostgresDatabase,
  tournamentId: string,
  input: {
    activities: Record<string, [ActivityType, ActivityStatus]>;
    teams: Record<string, 'pending' | 'confirmed'>;
    status?: TournamentStatus;
  },
): Promise<void> {
  await database.transaction(async (sql) => {
    await sql.query(
      `INSERT INTO tournaments (id, name, status, version, created_at, status_changed_at)
       VALUES ($1, $1, $2, 1, now(), now())`,
      [tournamentId, input.status ?? 'started'],
    );
    for (const [id, [type, status]] of Object.entries(input.activities)) {
      await sql.query(
        `INSERT INTO activities (id, tournament_id, name, type, status, created_at, created_by)
         VALUES ($1, $2, $1, $3, $4, now(), 'author')`,
        [id, tournamentId, type, status],
      );
    }
    for (const [id, status] of Object.entries(input.teams)) {
      const confirmed = status === 'confirmed';
      await sql.query(
        `INSERT INTO teams (id, tournament_id, leader_id, name, organization, leader_name, status, submitted_at,
           confirmed_at, confirmed_by)
         VALUES ($1, $2, 'leader-' || $1, $1, 'School', 'Leader', $3, now(),
           CASE WHEN $4 THEN now() END, CASE WHEN $4 THEN 'admin' END)`,
        [id, tournamentId, status, confirmed],
      );
    }
  });
}

export async function blockTeam(database: PostgresDatabase, teamId: string): Promise<void> {
  await database.transaction((sql) =>
    sql.query(
      `INSERT INTO team_blocks (id, team_id, reason, blocked_at, blocked_by)
       VALUES ('block-' || $1, $1, 'violation', now(), 'admin')`,
      [teamId],
    ),
  );
}

export async function finishActivity(database: PostgresDatabase, activityId: string, at: Date): Promise<void> {
  await database.transaction(async (sql) => {
    await sql.query("UPDATE activities SET status = 'finished' WHERE id = $1", [activityId]);
    await sql.query(
      `INSERT INTO activity_journal (activity_id, actor_id, at, from_status, to_status)
       VALUES ($1, 'admin', $2, 'running', 'finished')`,
      [activityId, at],
    );
  });
}

export async function checkSheet(database: PostgresDatabase, sheetId: string, verdict: Verdict): Promise<void> {
  await database.transaction((sql) =>
    sql.query("UPDATE review_items SET reviewer_id = 'jury', verdict = $2, checked_at = now() WHERE sheet_id = $1", [
      sheetId,
      verdict,
    ]),
  );
}

export interface QueuedSheet {
  sheetId: string;
  tournamentId: string;
  activityId: string;
  teamId: string;
  blankCode: string;
  taskCode: string;
  photoId: string;
  submittedAt: string;
}

export async function reviewItems(database: PostgresDatabase): Promise<QueuedSheet[]> {
  const { rows } = await database.transaction((sql) =>
    sql.query<{
      sheet_id: string;
      tournament_id: string;
      activity_id: string;
      team_id: string;
      blank_code: string;
      task_code: string;
      photo_id: string;
      submitted_at: Date;
    }>('SELECT * FROM review_items ORDER BY submitted_at, sheet_id'),
  );
  return rows.map((row) => ({
    sheetId: row.sheet_id,
    tournamentId: row.tournament_id,
    activityId: row.activity_id,
    teamId: row.team_id,
    blankCode: row.blank_code,
    taskCode: row.task_code,
    photoId: row.photo_id,
    submittedAt: row.submitted_at.toISOString(),
  }));
}
