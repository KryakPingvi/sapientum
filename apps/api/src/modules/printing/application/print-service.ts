import { MAX_TASK_COPIES } from '@sapientum/contracts/printing';
import { teamBlanks } from '../domain/blanks.js';
import { PrintError, requirePrintId } from '../domain/print-error.js';
import { taskSets } from '../domain/sheets.js';
import type { PrintContext, Printer, PrintTransaction } from './ports.js';

interface PrintTarget {
  actorId: string;
  tournamentId: string;
  activityId: string;
}

async function printable(context: PrintContext, { tournamentId, activityId }: PrintTarget) {
  const activity = await context.activities.hold(tournamentId, activityId);
  if (!activity) throw new PrintError('NOT_FOUND', 'Activity does not exist in this tournament.');
  if (activity.status !== 'planned' && activity.status !== 'running') {
    throw new PrintError('ACTIVITY_NOT_PRINTABLE', 'Print only a planned or running activity.');
  }
  const { bonuses, ...view } = activity;
  return { activity: view, config: bonuses === null ? {} : { bonuses } };
}

export class PrintService<Output> {
  constructor(
    private readonly transactions: PrintTransaction,
    private readonly printer: Printer<Output>,
  ) {}

  async tasks(input: PrintTarget & { copies: unknown }): Promise<Output> {
    const { actorId, tournamentId, activityId, copies } = input;
    for (const id of [actorId, tournamentId, activityId]) requirePrintId(id);
    if (typeof copies !== 'number' || !Number.isInteger(copies) || copies < 1 || copies > MAX_TASK_COPIES) {
      throw new PrintError('INVALID_INPUT', `copies must be an integer from 1 to ${MAX_TASK_COPIES}.`);
    }
    const { activity, tasks } = await this.transactions.run(async (context) => {
      await context.requireAuthor(tournamentId, actorId);
      const { activity } = await printable(context, input);
      return { activity, tasks: await context.activities.statements(activity.id) };
    });
    return this.printer.print({ activity, cards: taskSets(activity.type, tasks, copies), perPage: 4 });
  }

  async blanks(input: PrintTarget & { teamId?: unknown }): Promise<Output> {
    const { actorId, tournamentId, activityId, teamId } = input;
    for (const id of [actorId, tournamentId, activityId]) requirePrintId(id);
    if (teamId !== undefined) requirePrintId(teamId);
    const { activity, config, teams } = await this.transactions.run(async (context) => {
      await context.requireOrganizer(tournamentId, actorId);
      const game = await printable(context, input);
      return { ...game, teams: await context.teams(tournamentId, teamId ?? null) };
    });
    if (teams.length === 0) {
      if (teamId !== undefined) throw new PrintError('TEAM_NOT_ELIGIBLE', 'This team cannot play in this tournament.');
      throw new PrintError('NO_PLAYING_TEAMS', 'No teams can play in this tournament.');
    }
    return this.printer.print({ activity, cards: teamBlanks(tournamentId, activity, config, teams), perPage: 8 });
  }
}
