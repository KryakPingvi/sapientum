import type { TournamentStatus } from '@sapientum/contracts/tournaments';
import type { PostgresDatabase, SqlClient } from '../../../infrastructure/postgres.js';
import { StaffError, requirePostgresStaffPermission } from '../../staff/index.js';
import type { TournamentDirectory } from '../../teams/index.js';
import type {
  TournamentActivities,
  TournamentContext,
  TournamentJournal,
  TournamentRepository,
  TournamentTransaction,
} from '../application/ports.js';
import { Tournament, type TournamentTransition } from '../domain/tournament.js';
import { TournamentError } from '../domain/tournament-error.js';

export async function readPostgresTournamentStatus(
  sql: SqlClient,
  tournamentId: string,
): Promise<TournamentStatus | null> {
  const { rows } = await sql.query<{ status: TournamentStatus }>(
    'SELECT status FROM tournaments WHERE id = $1 FOR SHARE',
    [tournamentId],
  );
  return rows[0]?.status ?? null;
}

/**
 * The only rule of public visibility: a guest never sees a draft, an organizer of this tournament does.
 * Reads the row without a lock, so public reads never delay a status change.
 */
export async function readPostgresTournamentVisible(
  sql: SqlClient,
  tournamentId: string,
  viewerId: string | null,
): Promise<boolean> {
  const { rows } = await sql.query<{ status: TournamentStatus }>('SELECT status FROM tournaments WHERE id = $1', [
    tournamentId,
  ]);
  const status = rows[0]?.status;
  if (status === undefined) return false;
  if (status !== 'draft') return true;
  if (viewerId === null) return false;
  return requirePostgresStaffPermission(sql, tournamentId, viewerId, 'tournament.manage').then(
    () => true,
    (error: unknown) => {
      if (error instanceof StaffError && error.code === 'FORBIDDEN') return false;
      throw error;
    },
  );
}

export class PostgresTournamentRegistration implements TournamentDirectory {
  constructor(private readonly sql: SqlClient) {}

  async registration(tournamentId: string): Promise<{ open: boolean; finished: boolean } | null> {
    const status = await readPostgresTournamentStatus(this.sql, tournamentId);
    return status === null ? null : { open: status === 'registration-opened', finished: status === 'finished' };
  }

  visible(tournamentId: string, viewerId: string | null): Promise<boolean> {
    return readPostgresTournamentVisible(this.sql, tournamentId, viewerId);
  }
}

interface TournamentRow {
  id: string;
  name: string;
  status: TournamentStatus;
  version: number;
  created_at: Date;
  status_changed_at: Date;
}

function restore(row: TournamentRow): Tournament {
  return Tournament.restore({
    id: row.id,
    name: row.name,
    status: row.status,
    version: row.version,
    createdAt: row.created_at.toISOString(),
    statusChangedAt: row.status_changed_at.toISOString(),
  });
}

class PostgresTournamentRepository implements TournamentRepository {
  constructor(private readonly sql: SqlClient) {}

  async insert(tournament: Tournament): Promise<void> {
    const s = tournament.snapshot();
    try {
      await this.sql.query(
        `INSERT INTO tournaments (id, name, status, version, created_at, status_changed_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [s.id, s.name, s.status, s.version, s.createdAt, s.statusChangedAt],
      );
    } catch (error) {
      if (
        (error as { code?: string }).code === '23505' &&
        (error as { constraint?: string }).constraint === 'tournaments_pkey'
      ) {
        throw new TournamentError('ALREADY_EXISTS', 'Tournament already exists.');
      }
      throw error;
    }
  }

  find(tournamentId: string): Promise<Tournament | null> {
    return this.one('SELECT * FROM tournaments WHERE id = $1', tournamentId);
  }

  findForUpdate(tournamentId: string): Promise<Tournament | null> {
    return this.one('SELECT * FROM tournaments WHERE id = $1 FOR NO KEY UPDATE', tournamentId);
  }

  async update(tournament: Tournament, expectedVersion: number): Promise<void> {
    const s = tournament.snapshot();
    const result = await this.sql.query(
      'UPDATE tournaments SET status = $1, version = $2, status_changed_at = $3 WHERE id = $4 AND version = $5',
      [s.status, s.version, s.statusChangedAt, s.id, expectedVersion],
    );
    if (result.rowCount !== 1) throw new TournamentError('VERSION_CONFLICT', 'Tournament has changed.');
  }

  private async one(text: string, tournamentId: string): Promise<Tournament | null> {
    const { rows } = await this.sql.query<TournamentRow>(text, [tournamentId]);
    return rows[0] ? restore(rows[0]) : null;
  }
}

class PostgresTournamentJournal implements TournamentJournal {
  constructor(private readonly sql: SqlClient) {}

  async append(transition: TournamentTransition): Promise<void> {
    await this.sql.query(
      `INSERT INTO tournament_transitions (tournament_id, version, from_status, to_status, actor_id, at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [transition.tournamentId, transition.version, transition.from, transition.to, transition.actorId, transition.at],
    );
  }
}

export type TournamentDependencyFactory = (sql: SqlClient) => { activities: TournamentActivities };

export class PostgresTournamentStore implements TournamentTransaction {
  constructor(
    private readonly database: PostgresDatabase,
    private readonly dependencies: TournamentDependencyFactory,
  ) {}

  run<T>(operation: (context: TournamentContext) => Promise<T>): Promise<T> {
    return this.database.transaction((sql) =>
      operation({
        tournaments: new PostgresTournamentRepository(sql),
        journal: new PostgresTournamentJournal(sql),
        ...this.dependencies(sql),
        requireOrganizer: (tournamentId, actorId) =>
          requirePostgresStaffPermission(sql, tournamentId, actorId, 'tournament.manage'),
        visible: (tournamentId, viewerId) => readPostgresTournamentVisible(sql, tournamentId, viewerId),
      }),
    );
  }
}
