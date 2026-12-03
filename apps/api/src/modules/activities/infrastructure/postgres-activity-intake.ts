import type { SqlClient } from '../../../infrastructure/postgres.js';
import type { RunningActivities, RunningActivity } from '../../submissions/index.js';
import { PostgresActivityResults } from './postgres-activity-store.js';

export class PostgresActivityIntake implements RunningActivities {
  constructor(private readonly sql: SqlClient) {}

  async running(tournamentId: string, activityId: string): Promise<RunningActivity | null> {
    const activity = await new PostgresActivityResults(this.sql).hold(tournamentId, activityId);
    if (activity?.status !== 'running') return null;
    return { game: activity.type, config: activity.config };
  }

  async finishedAt(tournamentId: string, activityId: string): Promise<Date | null> {
    const activity = await new PostgresActivityResults(this.sql).hold(tournamentId, activityId);
    if (activity?.status !== 'finished') return null;
    const { rows } = await this.sql.query<{ at: Date }>(
      `SELECT at FROM activity_journal WHERE activity_id = $1 AND to_status = 'finished' ORDER BY seq DESC LIMIT 1`,
      [activityId],
    );
    return rows[0]!.at;
  }
}
