import type { PublicActivityDto } from '@sapientum/contracts/activities';
import type { PrintedTaskDto } from '@sapientum/contracts/printing';
import type { SqlClient } from '../../../infrastructure/postgres.js';
import type { PrintingActivities } from '../../printing/index.js';

export class PostgresPrintActivities implements PrintingActivities {
  constructor(private readonly sql: SqlClient) {}

  async hold(tournamentId: string, activityId: string): Promise<PublicActivityDto | null> {
    const { rows } = await this.sql.query<PublicActivityDto>(
      'SELECT id, name, type, status FROM activities WHERE tournament_id = $1 AND id = $2 FOR SHARE',
      [tournamentId, activityId],
    );
    return rows[0] ?? null;
  }

  async statements(activityId: string): Promise<readonly PrintedTaskDto[]> {
    const { rows } = await this.sql.query<PrintedTaskDto>(
      'SELECT code, statement FROM activity_tasks WHERE activity_id = $1 AND statement IS NOT NULL',
      [activityId],
    );
    return rows;
  }
}
