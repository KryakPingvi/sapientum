import type { SqlClient } from '../../../infrastructure/postgres.js';
import type { TournamentActivities } from '../../tournaments/index.js';

export class PostgresTournamentActivities implements TournamentActivities {
  constructor(private readonly sql: SqlClient) {}

  async runningCount(tournamentId: string): Promise<number> {
    const { rows } = await this.sql.query<{ running: number }>(
      `SELECT count(*)::int AS running FROM activities WHERE tournament_id = $1 AND status = 'running'`,
      [tournamentId],
    );
    return rows[0]!.running;
  }
}
