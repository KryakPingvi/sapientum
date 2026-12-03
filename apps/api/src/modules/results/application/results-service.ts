import type { ActivityTable, BonusBalanceDto, TournamentResults } from '@sapientum/contracts/results';
import { bonusBalance, taskCodes } from '@sapientum/game-rules';
import { ResultsError, requireResultsId } from '../domain/results-error.js';
import { activityStandings, tournamentStandings, type PlayingTeam } from '../domain/standings.js';
import type { ActivityGame, ResultsContext, ResultsTransaction } from './ports.js';

const TEAM_BATCH = 500;
const ACTIVITY_BATCH = 100;

export class ResultsService {
  constructor(
    private readonly transactions: ResultsTransaction,
    private readonly clock: { now(): string } = { now: () => new Date().toISOString() },
  ) {}

  async activityTable(input: {
    tournamentId: string;
    activityId: string;
    viewerId: string | null;
  }): Promise<ActivityTable> {
    requireResultsId(input.tournamentId);
    requireResultsId(input.activityId);
    return this.transactions.run(async (context) => {
      await this.requireVisible(context, input.tournamentId, input.viewerId);
      const activity = await this.activity(context, input.tournamentId, input.activityId);
      const teams = await this.playingTeams(context, input.tournamentId);
      const scores = await context.scores.forActivities(
        [activity.id],
        teams.map((team) => team.id),
      );
      const standings = activityStandings(teams, { ...activity, finished: activity.status === 'finished', scores });
      return {
        activityId: activity.id,
        type: activity.type,
        status: activity.status,
        taskCodes: taskCodes(activity.type),
        items: standings,
      };
    });
  }

  async tournamentResults(input: { tournamentId: string; viewerId: string | null }): Promise<TournamentResults> {
    requireResultsId(input.tournamentId);
    return this.transactions.run(async (context) => {
      await this.requireVisible(context, input.tournamentId, input.viewerId);
      const finished = (await this.activities(context, input.tournamentId)).filter(
        (activity) => activity.status === 'finished',
      );
      const teams = await this.playingTeams(context, input.tournamentId);
      const scores = await context.scores.forActivities(
        finished.map((activity) => activity.id),
        teams.map((team) => team.id),
      );
      const scored = finished.map((activity) => ({
        ...activity,
        finished: true,
        scores: scores.filter((score) => score.activityId === activity.id),
      }));
      return { items: tournamentStandings(teams, scored) };
    });
  }

  async bonusBalance(input: { actorId: string; tournamentId: string; sheetId: string }): Promise<BonusBalanceDto[]> {
    for (const id of [input.actorId, input.tournamentId, input.sheetId]) requireResultsId(id);
    return this.transactions.run(async (context) => {
      await context.requireJury(input.tournamentId, input.actorId);
      const lease = await context.sheets.lease(input.tournamentId, input.sheetId);
      if (!lease) throw new ResultsError('NOT_FOUND', 'Sheet does not exist in this tournament.');
      const held =
        lease.reviewerId === input.actorId &&
        lease.leaseExpiresAt !== null &&
        Date.parse(lease.leaseExpiresAt) > Date.parse(this.clock.now());
      if (!held) throw new ResultsError('LEASE_NOT_HELD', 'Only the juror checking this sheet sees the bonus balance.');
      const activity = await this.activity(context, input.tournamentId, lease.activityId);
      if (activity.type !== 'bonuses') throw new ResultsError('INVALID_INPUT', 'Only bonuses activities have bonuses.');
      const team = { tournamentId: input.tournamentId, activityId: lease.activityId, teamId: lease.teamId };
      const sheets = await context.sheets.reserved(team);
      return bonusBalance(activity.config, sheets).map((balance) => ({
        ...balance,
        text: `${balance.left} из ${balance.total}`,
      }));
    });
  }

  private async requireVisible(context: ResultsContext, tournamentId: string, viewerId: string | null): Promise<void> {
    if (!(await context.visible(tournamentId, viewerId))) {
      throw new ResultsError('NOT_FOUND', 'Tournament does not exist.');
    }
  }

  private async activity(context: ResultsContext, tournamentId: string, activityId: string): Promise<ActivityGame> {
    const activity = await context.activities.find(tournamentId, activityId);
    if (!activity) throw new ResultsError('NOT_FOUND', 'Activity does not exist in this tournament.');
    return activity;
  }

  private async playingTeams(context: ResultsContext, tournamentId: string): Promise<PlayingTeam[]> {
    return this.all((after) => context.teams.playing(tournamentId, TEAM_BATCH, after), TEAM_BATCH);
  }

  private async activities(context: ResultsContext, tournamentId: string): Promise<ActivityGame[]> {
    return this.all((after) => context.activities.list(tournamentId, ACTIVITY_BATCH, after), ACTIVITY_BATCH);
  }

  private async all<T extends { id: string }>(
    read: (after: string | null) => Promise<readonly T[]>,
    batch: number,
  ): Promise<T[]> {
    const rows: T[] = [];
    let next: readonly T[];
    do {
      next = await read(rows.length === 0 ? null : rows[rows.length - 1]!.id);
      rows.push(...next);
    } while (next.length === batch);
    return rows;
  }
}
