import type { PostgresDatabase } from '../../../infrastructure/postgres.js';
import { PostgresPrintActivities } from '../../activities/index.js';
import { requirePostgresStaffPermission } from '../../staff/index.js';
import { readPostgresPrintTeams } from '../../teams/index.js';
import type { PrintContext, PrintTransaction } from '../application/ports.js';

export class PostgresPrintStore implements PrintTransaction {
  constructor(private readonly database: PostgresDatabase) {}

  run<T>(operation: (context: PrintContext) => Promise<T>): Promise<T> {
    return this.database.transaction((sql) =>
      operation({
        activities: new PostgresPrintActivities(sql),
        teams: (tournamentId, selection) => readPostgresPrintTeams(sql, tournamentId, selection),
        requireOrganizer: (tournamentId, actorId) =>
          requirePostgresStaffPermission(sql, tournamentId, actorId, 'tournament.manage'),
        requireAuthor: (tournamentId, actorId) =>
          requirePostgresStaffPermission(sql, tournamentId, actorId, 'tasks.manage'),
      }),
    );
  }
}
