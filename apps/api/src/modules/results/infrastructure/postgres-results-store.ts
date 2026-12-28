import type { Score, TaskScore } from '@sapientum/game-rules';
import type { PostgresDatabase, SqlClient } from '../../../infrastructure/postgres.js';
import { PostgresActivityResults } from '../../activities/index.js';
import { PostgresReviewVerdicts } from '../../reviews/index.js';
import { requirePostgresStaffPermission } from '../../staff/index.js';
import { MAX_TEAM_SHEETS, PostgresSheetHistory } from '../../submissions/index.js';
import { listPostgresPlayingTeams } from '../../teams/index.js';
import { readPostgresTournamentVisible } from '../../tournaments/index.js';
import type { ResultsContext, ResultsTransaction, ResultsVersions, ScoreRepository } from '../application/ports.js';
import { TeamScoring } from '../application/team-scoring.js';
import type { StoredScore } from '../domain/standings.js';

interface ScoreRow {
  activity_id: string;
  team_id: string;
  points: number;
  tasks: TaskScore[];
}

class PostgresScoreRepository implements ScoreRepository {
  constructor(private readonly sql: SqlClient) {}

  async lock(input: { tournamentId: string; activityId: string; teamId: string }): Promise<void> {
    await this.sql.query(
      `INSERT INTO team_scores (activity_id, team_id, tournament_id, points, tasks) VALUES ($1, $2, $3, 0, '[]')
       ON CONFLICT (activity_id, team_id) DO NOTHING`,
      [input.activityId, input.teamId, input.tournamentId],
    );
    await this.sql.query('SELECT 1 FROM team_scores WHERE activity_id = $1 AND team_id = $2 FOR UPDATE', [
      input.activityId,
      input.teamId,
    ]);
  }

  async save(input: { activityId: string; teamId: string }, score: Score): Promise<void> {
    await this.sql.query('UPDATE team_scores SET points = $1, tasks = $2 WHERE activity_id = $3 AND team_id = $4', [
      score.total,
      JSON.stringify(score.tasks),
      input.activityId,
      input.teamId,
    ]);
  }

  async forActivities(activityIds: readonly string[], teamIds: readonly string[]): Promise<readonly StoredScore[]> {
    const { rows } = await this.sql.query<ScoreRow>(
      'SELECT * FROM team_scores WHERE activity_id = ANY($1::text[]) AND team_id = ANY($2::text[])',
      [activityIds, teamIds],
    );
    return rows.map((row) => ({
      activityId: row.activity_id,
      teamId: row.team_id,
      points: row.points,
      tasks: row.tasks,
    }));
  }
}

async function readResultsVersion(sql: SqlClient, tournamentId: string): Promise<number> {
  const { rows } = await sql.query<{ version: number }>(
    'SELECT version FROM results_versions WHERE tournament_id = $1',
    [tournamentId],
  );
  return rows[0]?.version ?? 0;
}

function postgresResultsContext(sql: SqlClient): ResultsContext {
  const verdicts = new PostgresReviewVerdicts(sql);
  return {
    scores: new PostgresScoreRepository(sql),
    activities: new PostgresActivityResults(sql),
    teams: { playing: (tournamentId, limit, after) => listPostgresPlayingTeams(sql, tournamentId, limit, after) },
    sheets: {
      forTeam: (input) => verdicts.forTeam(input),
      lease: (tournamentId, sheetId) => verdicts.lease(tournamentId, sheetId),
      reserved: ({ tournamentId, activityId, teamId }) =>
        new PostgresSheetHistory(sql, verdicts).list(tournamentId, activityId, teamId, MAX_TEAM_SHEETS),
    },
    version: (tournamentId) => readResultsVersion(sql, tournamentId),
    requireJury: (tournamentId, actorId) => requirePostgresStaffPermission(sql, tournamentId, actorId, 'reviews.check'),
  };
}

export function postgresTeamScoring(sql: SqlClient): TeamScoring {
  return new TeamScoring(postgresResultsContext(sql));
}

export class PostgresResultsStore implements ResultsTransaction, ResultsVersions {
  constructor(private readonly database: PostgresDatabase) {}

  visibleVersion(tournamentId: string, viewerId: string | null): Promise<number | null> {
    return this.database.read(async (sql) =>
      (await readPostgresTournamentVisible(sql, tournamentId, viewerId)) ? readResultsVersion(sql, tournamentId) : null,
    );
  }

  run<T>(operation: (context: ResultsContext) => Promise<T>): Promise<T> {
    return this.database.transaction(async (sql) => {
      await sql.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
      return operation(postgresResultsContext(sql));
    });
  }
}
