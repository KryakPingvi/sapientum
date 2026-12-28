import { MAX_TASK_COPIES, PRINT_BATCH_SHEETS } from '@sapientum/contracts/printing';
import { printedBlanks, taskCodes } from '@sapientum/game-rules';
import { teamBlanks } from '../domain/blanks.js';
import { PrintError, requirePrintId } from '../domain/print-error.js';
import { taskSets } from '../domain/sheets.js';
import type { PrintContext, Printer, PrintTransaction } from './ports.js';

interface PrintTarget {
  actorId: string;
  tournamentId: string;
  activityId: string;
}

const TASKS_PER_SHEET = 4;
const BLANKS_PER_SHEET = 8;

function setsPerBatch(setSize: number, perSheet: number): number {
  return Math.max(1, Math.floor((PRINT_BATCH_SHEETS * perSheet) / setSize));
}

function printedCopies(after: unknown, copies: number): number {
  if (after === undefined) return 0;
  const printed = typeof after === 'string' && /^[1-9]\d{0,2}$/.test(after) ? Number(after) : copies;
  if (printed >= copies) throw new PrintError('INVALID_INPUT', 'after must point at a printed batch.');
  return printed;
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

  async tasks(input: PrintTarget & { copies: unknown; after?: unknown }): Promise<Output> {
    const { actorId, tournamentId, activityId, copies } = input;
    for (const id of [actorId, tournamentId, activityId]) requirePrintId(id);
    if (typeof copies !== 'number' || !Number.isInteger(copies) || copies < 1 || copies > MAX_TASK_COPIES) {
      throw new PrintError('INVALID_INPUT', `copies must be an integer from 1 to ${MAX_TASK_COPIES}.`);
    }
    const printed = printedCopies(input.after, copies);
    const { activity, tasks } = await this.transactions.run(async (context) => {
      await context.requireAuthor(tournamentId, actorId);
      const { activity } = await printable(context, input);
      return { activity, tasks: await context.activities.statements(activity.id) };
    });
    const size = setsPerBatch(taskCodes(activity.type).length, TASKS_PER_SHEET);
    const to = Math.min(copies, printed + size);
    return this.printer.print({
      activity,
      batch: { from: printed + 1, to, total: copies, next: to < copies ? String(to) : null },
      cards: taskSets(activity.type, tasks, to - printed),
      perPage: TASKS_PER_SHEET,
    });
  }

  async blanks(input: PrintTarget & { teamId?: unknown; after?: unknown }): Promise<Output> {
    const { actorId, tournamentId, activityId, teamId, after } = input;
    for (const id of [actorId, tournamentId, activityId]) requirePrintId(id);
    if (teamId !== undefined) requirePrintId(teamId);
    if (after !== undefined) requirePrintId(after);
    const { activity, set, teams } = await this.transactions.run(async (context) => {
      await context.requireOrganizer(tournamentId, actorId);
      const { activity, config } = await printable(context, input);
      const set = printedBlanks(activity.type, config);
      const limit = setsPerBatch(set.length, BLANKS_PER_SHEET);
      const teams = await context.teams(tournamentId, { teamId: teamId ?? null, after: after ?? null, limit });
      return { activity, set, teams };
    });
    const last = teams.items.at(-1);
    if (!last) {
      if (teamId !== undefined) throw new PrintError('TEAM_NOT_ELIGIBLE', 'This team cannot play in this tournament.');
      throw new PrintError('NO_PLAYING_TEAMS', 'No teams can play in this tournament.');
    }
    const to = teams.before + teams.items.length;
    return this.printer.print({
      activity,
      batch: { from: teams.before + 1, to, total: teams.total, next: to < teams.total ? last.id : null },
      cards: teamBlanks(tournamentId, activity, set, teams.items),
      perPage: BLANKS_PER_SHEET,
    });
  }
}
