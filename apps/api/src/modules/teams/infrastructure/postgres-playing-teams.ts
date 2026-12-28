import type { PlayingTeamDto, TeamStatus } from '@sapientum/contracts/teams';
import type { SqlClient } from '../../../infrastructure/postgres.js';
import type { PrintTeams, PrintTeamSelection } from '../../printing/index.js';
import { TeamError } from '../domain/team-error.js';

export async function postgresTeamCanPlay(sql: SqlClient, tournamentId: string, teamId: string): Promise<boolean> {
  const team = await sql.query<{ status: TeamStatus }>(
    'SELECT status FROM teams WHERE tournament_id = $1 AND id = $2 FOR SHARE',
    [tournamentId, teamId],
  );
  if (team.rows[0]?.status !== 'confirmed') return false;
  const blocks = await sql.query('SELECT 1 FROM team_blocks WHERE team_id = $1 AND unblocked_at IS NULL', [teamId]);
  return blocks.rowCount === 0;
}

const PLAYING_TEAMS = `SELECT t.id, t.name, t.organization FROM teams t
     WHERE t.tournament_id = $1 AND t.status = 'confirmed'
     AND NOT EXISTS (SELECT 1 FROM team_blocks b WHERE b.team_id = t.id AND b.unblocked_at IS NULL)`;

export async function readPostgresPrintTeams(
  sql: SqlClient,
  tournamentId: string,
  { teamId, after, limit }: PrintTeamSelection,
): Promise<PrintTeams> {
  const { rows } = await sql.query<PlayingTeamDto & { place: number; total: number }>(
    `SELECT * FROM (
       SELECT p.*, (row_number() OVER (ORDER BY p.id))::int AS place, (count(*) OVER ())::int AS total
       FROM (${PLAYING_TEAMS} AND ($2::text IS NULL OR t.id = $2)) p
     ) numbered WHERE $3::text IS NULL OR id > $3 ORDER BY id LIMIT $4`,
    [tournamentId, teamId, after, limit],
  );
  return {
    items: rows.map(({ id, name, organization }) => ({ id, name, organization })),
    before: rows.length === 0 ? 0 : rows[0]!.place - 1,
    total: rows.length === 0 ? 0 : rows[0]!.total,
  };
}

export async function listPostgresPlayingTeams(
  sql: SqlClient,
  tournamentId: string,
  limit: number,
  after: string | null,
): Promise<readonly PlayingTeamDto[]> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
    throw new TeamError('INVALID_INPUT', 'limit must be an integer from 1 to 1000.');
  }
  const { rows } = await sql.query<PlayingTeamDto>(
    `${PLAYING_TEAMS} AND ($2::text IS NULL OR t.id > $2) ORDER BY t.id LIMIT $3`,
    [tournamentId, after, limit],
  );
  return rows;
}
