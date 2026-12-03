import type { ActivityStatus, ActivityType } from '@sapientum/contracts/activities';
import { DEFAULT_BONUSES } from '@sapientum/game-rules';
import type { SqlClient } from '../../../infrastructure/postgres.js';
import type { RunningActivities, RunningActivity } from '../../submissions/index.js';

export class PostgresActivityIntake implements RunningActivities {
  constructor(private readonly sql: SqlClient) {}

  async running(tournamentId: string, activityId: string): Promise<RunningActivity | null> {
    const { rows } = await this.sql.query<{ type: ActivityType; status: ActivityStatus }>(
      'SELECT type, status FROM activities WHERE tournament_id = $1 AND id = $2 FOR SHARE',
      [tournamentId, activityId],
    );
    const activity = rows[0];
    if (activity?.status !== 'running') return null;
    return { game: activity.type, config: activity.type === 'bonuses' ? { bonuses: DEFAULT_BONUSES } : {} };
  }
}
