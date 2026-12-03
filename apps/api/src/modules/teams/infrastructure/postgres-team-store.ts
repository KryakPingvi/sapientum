import type {
  ActiveTeamBlockDto,
  TeamBlockDto,
  TeamBlockReason,
  TeamFilter,
  TeamStatus,
} from '@sapientum/contracts/teams';
import type { PostgresDatabase, SqlClient } from '../../../infrastructure/postgres.js';
import { requirePostgresStaffPermission } from '../../staff/index.js';
import type {
  TeamAccountDirectory,
  TeamContext,
  TeamRepository,
  TeamTransaction,
  TournamentDirectory,
} from '../application/ports.js';
import { Team, type TeamBlockRelease } from '../domain/team.js';
import { TeamError } from '../domain/team-error.js';

interface TeamRow {
  id: string;
  tournament_id: string;
  leader_id: string;
  name: string;
  organization: string;
  leader_name: string;
  status: TeamStatus;
  submitted_at: Date;
  confirmed_at: Date | null;
  confirmed_by: string | null;
  block_id: string | null;
  block_reason: TeamBlockReason;
  blocked_at: Date;
  blocked_by: string;
}

const SELECT_TEAMS = `SELECT t.*, b.id AS block_id, b.reason AS block_reason, b.blocked_at, b.blocked_by
  FROM teams t LEFT JOIN team_blocks b ON b.team_id = t.id AND b.unblocked_at IS NULL`;

function restore(row: TeamRow): Team {
  return Team.restore({
    id: row.id,
    tournamentId: row.tournament_id,
    leaderId: row.leader_id,
    name: row.name,
    organization: row.organization,
    leaderName: row.leader_name,
    status: row.status,
    submittedAt: row.submitted_at.toISOString(),
    confirmedAt: row.confirmed_at?.toISOString() ?? null,
    confirmedBy: row.confirmed_by,
    block: row.block_id
      ? {
          id: row.block_id,
          reason: row.block_reason,
          blockedAt: row.blocked_at.toISOString(),
          blockedBy: row.blocked_by,
        }
      : null,
  });
}

class PostgresTeamRepository implements TeamRepository {
  constructor(private readonly sql: SqlClient) {}

  async insert(team: Team): Promise<void> {
    const s = team.snapshot();
    try {
      await this.sql.query(
        `INSERT INTO teams (id, tournament_id, leader_id, name, organization, leader_name, status, submitted_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [s.id, s.tournamentId, s.leaderId, s.name, s.organization, s.leaderName, s.status, s.submittedAt],
      );
    } catch (error) {
      if (
        (error as { code?: string }).code === '23505' &&
        (error as { constraint?: string }).constraint === 'teams_tournament_name'
      ) {
        throw new TeamError('DUPLICATE_NAME', 'Team name is already taken in this tournament.');
      }
      throw error;
    }
  }

  async findById(tournamentId: string, teamId: string): Promise<Team | null> {
    const { rows } = await this.sql.query<TeamRow>(`${SELECT_TEAMS} WHERE t.tournament_id = $1 AND t.id = $2`, [
      tournamentId,
      teamId,
    ]);
    return rows[0] ? restore(rows[0]) : null;
  }

  async findForUpdate(tournamentId: string, teamId: string): Promise<Team | null> {
    const locked = await this.sql.query('SELECT id FROM teams WHERE tournament_id = $1 AND id = $2 FOR NO KEY UPDATE', [
      tournamentId,
      teamId,
    ]);
    return locked.rowCount === 1 ? this.findById(tournamentId, teamId) : null;
  }

  async confirm(team: Team): Promise<void> {
    const s = team.snapshot();
    const result = await this.sql.query(
      `UPDATE teams SET status = 'confirmed', confirmed_at = $1, confirmed_by = $2
       WHERE tournament_id = $3 AND id = $4 AND status = 'pending'`,
      [s.confirmedAt, s.confirmedBy, s.tournamentId, s.id],
    );
    if (result.rowCount !== 1) throw new TeamError('ALREADY_CONFIRMED', 'Team is no longer pending.');
  }

  async insertBlock(team: Team, block: TeamBlockDto): Promise<void> {
    await this.sql.query(
      'INSERT INTO team_blocks (id, team_id, reason, blocked_at, blocked_by) VALUES ($1, $2, $3, $4, $5)',
      [block.id, team.snapshot().id, block.reason, block.blockedAt, block.blockedBy],
    );
  }

  async closeBlock(team: Team, release: TeamBlockRelease): Promise<void> {
    const result = await this.sql.query(
      `UPDATE team_blocks SET unblocked_at = $1, unblocked_by = $2
       WHERE id = $3 AND team_id = $4 AND unblocked_at IS NULL`,
      [release.unblockedAt, release.unblockedBy, release.blockId, team.snapshot().id],
    );
    if (result.rowCount !== 1) throw new TeamError('NOT_BLOCKED', 'Team is no longer blocked.');
  }

  async list(tournamentId: string, status: TeamFilter, limit: number, after: string | null): Promise<readonly Team[]> {
    const { rows } = await this.sql.query<TeamRow>(
      `${SELECT_TEAMS} WHERE t.tournament_id = $1 AND ($2 = 'all' OR t.status = $2)
       AND ($3::text IS NULL OR t.id > $3) ORDER BY t.id LIMIT $4`,
      [tournamentId, status, after, limit],
    );
    return rows.map(restore);
  }

  async activeBlocks(
    tournamentId: string,
    limit: number,
    after: string | null,
  ): Promise<readonly ActiveTeamBlockDto[]> {
    const { rows } = await this.sql.query<{
      team_id: string;
      team_name: string;
      reason: TeamBlockReason;
      blocked_at: Date;
      blocked_by: string;
    }>(
      `SELECT t.id AS team_id, t.name AS team_name, b.reason, b.blocked_at, b.blocked_by
       FROM team_blocks b JOIN teams t ON t.id = b.team_id
       WHERE t.tournament_id = $1 AND b.unblocked_at IS NULL AND ($2::text IS NULL OR t.id > $2)
       ORDER BY t.id LIMIT $3`,
      [tournamentId, after, limit],
    );
    return rows.map((row) => ({
      teamId: row.team_id,
      teamName: row.team_name,
      reason: row.reason,
      blockedAt: row.blocked_at.toISOString(),
      blockedBy: row.blocked_by,
    }));
  }
}

/** Bind future account/tournament adapters to this SQL client to keep their checks in the same transaction. */
export type TeamDependencyFactory = (sql: SqlClient) => {
  accounts: TeamAccountDirectory;
  tournaments: TournamentDirectory;
};

export class PostgresTeamStore implements TeamTransaction {
  constructor(
    private readonly database: PostgresDatabase,
    private readonly dependencies: TeamDependencyFactory,
  ) {}

  run<T>(operation: (context: TeamContext) => Promise<T>): Promise<T> {
    return this.database.transaction((sql) =>
      operation({
        teams: new PostgresTeamRepository(sql),
        ...this.dependencies(sql),
        requireOrganizer: (tournamentId, actorId) =>
          requirePostgresStaffPermission(sql, tournamentId, actorId, 'tournament.manage'),
      }),
    );
  }
}
