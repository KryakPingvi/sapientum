import { TEAM_FILTERS, type ActiveTeamBlockPage, type TeamDto, type PublicTeamPage } from '@sapientum/contracts/teams';
import { TeamError } from '../domain/team-error.js';
import { Team, requireTeamId } from '../domain/team.js';
import type { TeamContext, TeamRuntime, TeamTransaction } from './ports.js';

function pageLimit(value: string | null): number {
  const limit = value === null ? 50 : Number(value);
  if ((value !== null && !/^[1-9]\d{0,2}$/.test(value)) || limit > 100) {
    throw new TeamError('INVALID_INPUT', 'limit must be an integer from 1 to 100.');
  }
  return limit;
}

export class TeamService {
  constructor(
    private readonly transactions: TeamTransaction,
    private readonly runtime: TeamRuntime,
  ) {}

  submit(input: {
    actorId: string;
    tournamentId: string;
    name: unknown;
    organization: unknown;
    leaderName: unknown;
  }): Promise<TeamDto> {
    return this.transactions.run(async (context) => {
      requireTeamId(input.actorId);
      const registration = await this.registration(context, input.tournamentId);
      if (!registration.open) throw new TeamError('REGISTRATION_CLOSED', 'Registration is closed.');
      if (!(await context.accounts.exists(input.actorId)))
        throw new TeamError('USER_NOT_FOUND', 'Account does not exist.');
      const team = Team.submit({ ...input, leaderId: input.actorId, id: this.runtime.newId(), at: this.runtime.now() });
      await context.teams.insert(team);
      return team.snapshot();
    });
  }

  confirm(input: { actorId: string; tournamentId: string; teamId: string }): Promise<TeamDto> {
    return this.transactions.run(async (context) => {
      requireTeamId(input.tournamentId);
      requireTeamId(input.actorId);
      await context.requireOrganizer(input.tournamentId, input.actorId);
      if ((await this.registration(context, input.tournamentId)).finished) {
        throw new TeamError('TOURNAMENT_FINISHED', 'The tournament has finished.');
      }
      requireTeamId(input.teamId);
      const before = await context.teams.findById(input.tournamentId, input.teamId);
      if (!before) throw new TeamError('NOT_FOUND', 'Team does not exist in this tournament.');
      const team = before.confirm(input.actorId, this.runtime.now());
      await context.teams.confirm(team);
      return team.snapshot();
    });
  }

  block(input: { actorId: string; tournamentId: string; teamId: string; reason: unknown }): Promise<TeamDto> {
    return this.transactions.run(async (context) => {
      const before = await this.lockForOrganizer(context, input);
      const { team, block } = before.block({
        id: this.runtime.newId(),
        reason: input.reason,
        actorId: input.actorId,
        at: this.runtime.now(),
      });
      await context.teams.insertBlock(team, block);
      return team.snapshot();
    });
  }

  unblock(input: { actorId: string; tournamentId: string; teamId: string }): Promise<TeamDto> {
    return this.transactions.run(async (context) => {
      const before = await this.lockForOrganizer(context, input);
      const { team, release } = before.unblock(input.actorId, this.runtime.now());
      await context.teams.closeBlock(team, release);
      return team.snapshot();
    });
  }

  async listPublic(input: {
    tournamentId: string;
    status: string;
    limit: string | null;
    after: string | null;
    viewerId: string | null;
  }): Promise<PublicTeamPage> {
    const limit = pageLimit(input.limit);
    if (input.after !== null) requireTeamId(input.after);
    const rows = await this.list(input, limit + 1, input.after);
    const items = rows.slice(0, limit).map(({ id, name, organization, status, block }) => ({
      id,
      name,
      organization,
      status,
      blocked: block !== null,
    }));
    return { items, nextCursor: rows.length > limit ? items[items.length - 1]!.id : null };
  }

  activeBlocks(input: {
    actorId: string;
    tournamentId: string;
    limit: string | null;
    after: string | null;
  }): Promise<ActiveTeamBlockPage> {
    return this.transactions.run(async (context) => {
      requireTeamId(input.tournamentId);
      requireTeamId(input.actorId);
      await context.requireOrganizer(input.tournamentId, input.actorId);
      const limit = pageLimit(input.limit);
      if (input.after !== null) requireTeamId(input.after);
      const rows = await context.teams.activeBlocks(input.tournamentId, limit + 1, input.after);
      const items = rows.slice(0, limit);
      return { items, nextCursor: rows.length > limit ? items[limit - 1]!.teamId : null };
    });
  }

  /** Internal snapshots, bounded to 100 by default. Never expose directly through public HTTP. */
  list(
    input: { tournamentId: string; status: string; viewerId?: string | null },
    limit = 100,
    after: string | null = null,
  ): Promise<readonly TeamDto[]> {
    return this.transactions.run(async (context) => {
      const status = TEAM_FILTERS.find((value) => value === input.status);
      if (!status) {
        throw new TeamError('INVALID_INPUT', 'Unknown team status.');
      }
      requireTeamId(input.tournamentId);
      if (!(await context.tournaments.visible(input.tournamentId, input.viewerId ?? null))) {
        throw new TeamError('TOURNAMENT_NOT_FOUND', 'Tournament does not exist.');
      }
      return (await context.teams.list(input.tournamentId, status, limit, after)).map((team) => team.snapshot());
    });
  }

  private async lockForOrganizer(
    context: TeamContext,
    input: { actorId: string; tournamentId: string; teamId: string },
  ) {
    requireTeamId(input.tournamentId);
    requireTeamId(input.actorId);
    await context.requireOrganizer(input.tournamentId, input.actorId);
    requireTeamId(input.teamId);
    const team = await context.teams.findForUpdate(input.tournamentId, input.teamId);
    if (!team) throw new TeamError('NOT_FOUND', 'Team does not exist in this tournament.');
    return team;
  }

  private async registration(context: TeamContext, tournamentId: string) {
    requireTeamId(tournamentId);
    const state = await context.tournaments.registration(tournamentId);
    if (!state) throw new TeamError('TOURNAMENT_NOT_FOUND', 'Tournament does not exist.');
    return state;
  }
}
