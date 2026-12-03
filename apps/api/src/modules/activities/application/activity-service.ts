import type {
  ActivityDto,
  ActivityJournalPage,
  ActivityTaskDto,
  PublicActivityCardDto,
  PublicActivityDto,
  PublicActivityPage,
} from '@sapientum/contracts/activities';
import { ActivityError } from '../domain/activity-error.js';
import { Activity, STATUS_ACTOR, requireActivityId, requireActivityStatus } from '../domain/activity.js';
import { swapTasks, writeTask } from '../domain/task.js';
import type { TournamentStatus } from '@sapientum/contracts/tournaments';
import type { ActivityContext, ActivityLock, ActivityRuntime, ActivityTransaction } from './ports.js';

interface ActivityTarget {
  actorId: string;
  tournamentId: string;
  activityId: string;
}

function pageLimit(value: string | null): number {
  const limit = value === null ? 50 : Number(value);
  if ((value !== null && !/^[1-9]\d{0,2}$/.test(value)) || limit > 100) {
    throw new ActivityError('INVALID_INPUT', 'limit must be an integer from 1 to 100.');
  }
  return limit;
}

export class ActivityService {
  constructor(
    private readonly transactions: ActivityTransaction,
    private readonly runtime: ActivityRuntime,
  ) {}

  create(input: { actorId: string; tournamentId: string; name: unknown; type: unknown }): Promise<ActivityDto> {
    return this.transactions.run(async (context) => {
      requireActivityId(input.tournamentId);
      requireActivityId(input.actorId);
      await context.requireOrganizer(input.tournamentId, input.actorId);
      const status = await context.tournaments.status(input.tournamentId);
      if (status === null) throw new ActivityError('TOURNAMENT_NOT_FOUND', 'Tournament does not exist.');
      if (status === 'finished') throw new ActivityError('TOURNAMENT_FINISHED', 'The tournament has finished.');
      const activity = Activity.create({ ...input, id: this.runtime.newId(), at: this.runtime.now() });
      await context.activities.insert(activity);
      return this.view(context, activity);
    });
  }

  async listPublic(input: {
    tournamentId: string;
    limit: string | null;
    after: string | null;
    viewerId: string | null;
  }): Promise<PublicActivityPage> {
    const limit = pageLimit(input.limit);
    requireActivityId(input.tournamentId);
    if (input.after !== null) requireActivityId(input.after);
    const rows = await this.transactions.run(async (context) => {
      await this.requireVisible(context, input.tournamentId, input.viewerId);
      return context.activities.list(input.tournamentId, limit + 1, input.after);
    });
    const items = rows.slice(0, limit).map((activity) => activity.publicCard());
    return { items, nextCursor: rows.length > limit ? items[items.length - 1]!.id : null };
  }

  getPublic(input: {
    tournamentId: string;
    activityId: string;
    viewerId: string | null;
  }): Promise<PublicActivityCardDto> {
    return this.transactions.run(async (context) => {
      requireActivityId(input.tournamentId);
      requireActivityId(input.activityId);
      await this.requireVisible(context, input.tournamentId, input.viewerId);
      return (await this.find(context, input.tournamentId, input.activityId, 'none')).publicCard();
    });
  }

  getWithTasks(input: ActivityTarget): Promise<ActivityDto> {
    return this.transactions.run(async (context) => {
      this.requireTarget(input);
      await context.requireTaskReader(input.tournamentId, input.actorId);
      return this.view(context, await this.find(context, input.tournamentId, input.activityId, 'none'));
    });
  }

  writeTask(
    input: ActivityTarget & { code: unknown; statement: unknown; answer: unknown; expectedVersion: unknown },
  ): Promise<ActivityTaskDto> {
    return this.transactions.run(async (context) => {
      const activity = await this.editable(context, input);
      const code = activity.requireTaskCode(input.code);
      const [task] = await context.activities.lockTasks(input.activityId, [code]);
      const written = writeTask(task!, input);
      await context.activities.updateTasks(input.activityId, [written]);
      return written;
    });
  }

  swapTasks(
    input: ActivityTarget & { first: unknown; second: unknown; firstVersion: unknown; secondVersion: unknown },
  ): Promise<readonly ActivityTaskDto[]> {
    return this.transactions.run(async (context) => {
      const activity = await this.editable(context, input);
      const first = activity.requireTaskCode(input.first);
      const second = activity.requireTaskCode(input.second);
      if (first === second) throw new ActivityError('INVALID_INPUT', 'Swap needs two different tasks.');
      const locked = await context.activities.lockTasks(input.activityId, [first, second]);
      const byCode = (code: string) => locked.find((task) => task.code === code)!;
      const swapped = swapTasks(byCode(first), byCode(second), {
        first: input.firstVersion,
        second: input.secondVersion,
      });
      await context.activities.updateTasks(input.activityId, swapped);
      return swapped;
    });
  }

  setBonuses(input: ActivityTarget & { bonuses: unknown }): Promise<ActivityDto> {
    return this.transactions.run(async (context) => {
      this.requireTarget(input);
      await context.requireAuthor(input.tournamentId, input.actorId);
      const activity = await this.find(context, input.tournamentId, input.activityId, 'update');
      const changed = activity.withBonuses(input.bonuses);
      await context.activities.updateBonuses(changed);
      return this.view(context, changed);
    });
  }

  changeStatus(input: ActivityTarget & { status: unknown }): Promise<PublicActivityDto> {
    return this.transactions.run(async (context) => {
      this.requireTarget(input);
      const to = requireActivityStatus(input.status);
      if (STATUS_ACTOR[to] === 'organizer') await context.requireOrganizer(input.tournamentId, input.actorId);
      else await context.requireAuthor(input.tournamentId, input.actorId);
      const tournamentStarted =
        to === 'running' && (await this.tournamentStatus(context, input.tournamentId)) === 'started';
      const before = await this.find(context, input.tournamentId, input.activityId, 'update');
      const incompleteTasks = to === 'planned' ? await context.activities.countIncompleteTasks(input.activityId) : 0;
      const after = before.moveTo(to, { incompleteTasks, tournamentStarted });
      const from = before.snapshot().status;
      await context.activities.updateStatus(after, from);
      await context.journal.append(input.activityId, { from, to, actorId: input.actorId, at: this.runtime.now() });
      return after.publicView();
    });
  }

  journal(input: ActivityTarget & { limit: string | null; after: string | null }): Promise<ActivityJournalPage> {
    return this.transactions.run(async (context) => {
      this.requireTarget(input);
      const limit = pageLimit(input.limit);
      if (input.after !== null && !/^\d{1,18}$/.test(input.after)) {
        throw new ActivityError('INVALID_INPUT', 'after must be a journal position.');
      }
      await context.requireTaskReader(input.tournamentId, input.actorId);
      await this.find(context, input.tournamentId, input.activityId, 'none');
      const rows = await context.journal.list(input.activityId, limit + 1, input.after);
      const items = rows.slice(0, limit).map(({ from, to, actorId, at }) => ({ from, to, actorId, at }));
      return { items, nextCursor: rows.length > limit ? rows[limit - 1]!.seq : null };
    });
  }

  private async editable(context: ActivityContext, input: ActivityTarget): Promise<Activity> {
    this.requireTarget(input);
    await context.requireAuthor(input.tournamentId, input.actorId);
    const activity = await this.find(context, input.tournamentId, input.activityId, 'share');
    activity.requireDraft();
    return activity;
  }

  private requireTarget(input: ActivityTarget): void {
    requireActivityId(input.tournamentId);
    requireActivityId(input.actorId);
    requireActivityId(input.activityId);
  }

  private async find(
    context: ActivityContext,
    tournamentId: string,
    activityId: string,
    lock: ActivityLock,
  ): Promise<Activity> {
    requireActivityId(tournamentId);
    requireActivityId(activityId);
    const activity = await context.activities.find(tournamentId, activityId, lock);
    if (!activity) throw new ActivityError('NOT_FOUND', 'Activity does not exist in this tournament.');
    return activity;
  }

  private async requireVisible(context: ActivityContext, tournamentId: string, viewerId: string | null) {
    if (viewerId !== null) requireActivityId(viewerId);
    if (!(await context.tournaments.visible(tournamentId, viewerId))) {
      throw new ActivityError('TOURNAMENT_NOT_FOUND', 'Tournament does not exist.');
    }
  }

  private async tournamentStatus(context: ActivityContext, tournamentId: string): Promise<TournamentStatus> {
    const status = await context.tournaments.status(tournamentId);
    if (status === null) throw new ActivityError('TOURNAMENT_NOT_FOUND', 'Tournament does not exist.');
    return status;
  }

  private async view(context: ActivityContext, activity: Activity): Promise<ActivityDto> {
    return { ...activity.snapshot(), tasks: await context.activities.tasks(activity.snapshot().id) };
  }
}
