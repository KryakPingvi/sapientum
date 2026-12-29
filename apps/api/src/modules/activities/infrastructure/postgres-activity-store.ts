import type {
  ActivityBonusDto,
  ActivityStatus,
  ActivityTaskDto,
  ActivityTransitionDto,
  ActivityType,
} from '@sapientum/contracts/activities';
import type { PostgresDatabase, SqlClient } from '../../../infrastructure/postgres.js';
import type { ActivityGame, ResultsActivityDirectory } from '../../results/index.js';
import type { ReviewTask, ReviewTaskKey, ReviewTaskReader } from '../../reviews/index.js';
import { StaffError, requirePostgresStaffPermission } from '../../staff/index.js';
import type {
  ActivityContext,
  ActivityJournal,
  ActivityLock,
  ActivityRepository,
  ActivityTournamentDirectory,
  ActivityTransaction,
  TaskBank,
} from '../application/ports.js';
import type { TaskCell } from '../domain/task.js';
import { Activity } from '../domain/activity.js';
import { ActivityError } from '../domain/activity-error.js';

interface ActivityRow {
  id: string;
  tournament_id: string;
  name: string;
  type: ActivityType;
  status: ActivityStatus;
  created_at: Date;
  created_by: string;
  bonuses: ActivityBonusDto[] | null;
}

const LOCKS: Record<ActivityLock, string> = { none: '', share: ' FOR SHARE', update: ' FOR NO KEY UPDATE' };
const TASK_COLUMNS = 'code, statement, answer, version';

const bonusesJson = (bonuses: readonly ActivityBonusDto[] | null) =>
  bonuses === null ? null : JSON.stringify(bonuses);

function restore(row: ActivityRow): Activity {
  return Activity.restore({
    id: row.id,
    tournamentId: row.tournament_id,
    name: row.name,
    type: row.type,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    createdBy: row.created_by,
    bonuses: row.bonuses,
  });
}

class PostgresActivityRepository implements ActivityRepository {
  constructor(private readonly sql: SqlClient) {}

  async insert(activity: Activity): Promise<void> {
    const s = activity.snapshot();
    await this.sql.query(
      `INSERT INTO activities (id, tournament_id, name, type, status, created_at, created_by, bonuses)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [s.id, s.tournamentId, s.name, s.type, s.status, s.createdAt, s.createdBy, bonusesJson(s.bonuses)],
    );
    await this.sql.query(
      `INSERT INTO activity_tasks (activity_id, activity_type, code, position, version)
       SELECT $1, $2, code, position - 1, 1 FROM unnest($3::text[]) WITH ORDINALITY AS codes (code, position)`,
      [s.id, s.type, activity.taskCodes()],
    );
  }

  async find(tournamentId: string, activityId: string, lock: ActivityLock): Promise<Activity | null> {
    const { rows } = await this.sql.query<ActivityRow>(
      `SELECT * FROM activities WHERE tournament_id = $1 AND id = $2${LOCKS[lock]}`,
      [tournamentId, activityId],
    );
    return rows[0] ? restore(rows[0]) : null;
  }

  async list(tournamentId: string, limit: number, after: string | null): Promise<readonly Activity[]> {
    const { rows } = await this.sql.query<ActivityRow>(
      `SELECT * FROM activities WHERE tournament_id = $1 AND ($2::text IS NULL OR id > $2) ORDER BY id LIMIT $3`,
      [tournamentId, after, limit],
    );
    return rows.map(restore);
  }

  async tasks(activityId: string): Promise<readonly ActivityTaskDto[]> {
    const { rows } = await this.sql.query<ActivityTaskDto>(
      `SELECT ${TASK_COLUMNS} FROM activity_tasks WHERE activity_id = $1 ORDER BY position`,
      [activityId],
    );
    return rows;
  }

  async lockTasks(activityId: string, codes: readonly string[]): Promise<readonly TaskCell[]> {
    const { rows } = await this.sql.query<TaskCell>(
      `SELECT ${TASK_COLUMNS}, bank_task_id AS "bankTaskId" FROM activity_tasks WHERE activity_id = $1 AND code = ANY($2::text[])
       ORDER BY code FOR NO KEY UPDATE`,
      [activityId, codes],
    );
    return rows;
  }

  async lockBankTasks(ids: readonly string[]): Promise<void> {
    await this.sql.query(
      `SELECT pg_advisory_xact_lock(hashtext('task-bank'), key)
       FROM (SELECT DISTINCT hashtext(id) AS key FROM unnest($1::text[]) AS ids(id)) AS keys
       ORDER BY key`,
      [ids],
    );
  }

  async usedBankTasks(ids: readonly string[]): Promise<ReadonlySet<string>> {
    const { rows } = await this.sql.query<{ bank_task_id: string }>(
      'SELECT bank_task_id FROM activity_tasks WHERE bank_task_id = ANY($1::text[])',
      [ids],
    );
    return new Set(rows.map((row) => row.bank_task_id));
  }

  async updateTasks(activityId: string, tasks: readonly TaskCell[]): Promise<void> {
    for (const task of tasks) {
      const result = await this.sql.query(
        `UPDATE activity_tasks SET statement = $1, answer = $2, version = $3, bank_task_id = $6
         WHERE activity_id = $4 AND code = $5 AND version = $3 - 1`,
        [task.statement, task.answer, task.version, activityId, task.code, task.bankTaskId],
      );
      if (result.rowCount !== 1) throw new ActivityError('VERSION_CONFLICT', `Task ${task.code} has changed.`);
    }
  }

  async updateBonuses(activity: Activity): Promise<void> {
    const s = activity.snapshot();
    await this.sql.query('UPDATE activities SET bonuses = $1 WHERE id = $2', [bonusesJson(s.bonuses), s.id]);
  }

  async countIncompleteTasks(activityId: string): Promise<number> {
    const { rows } = await this.sql.query<{ count: string }>(
      'SELECT COUNT(*) FROM activity_tasks WHERE activity_id = $1 AND (statement IS NULL OR answer IS NULL)',
      [activityId],
    );
    return Number(rows[0]!.count);
  }

  async updateStatus(activity: Activity, from: ActivityStatus): Promise<void> {
    const s = activity.snapshot();
    const result = await this.sql.query('UPDATE activities SET status = $1 WHERE id = $2 AND status = $3', [
      s.status,
      s.id,
      from,
    ]);
    if (result.rowCount !== 1) throw new ActivityError('INVALID_TRANSITION', 'Activity status has changed.');
  }
}

interface JournalRow {
  seq: string;
  from_status: ActivityStatus;
  to_status: ActivityStatus;
  actor_id: string;
  at: Date;
}

class PostgresActivityJournal implements ActivityJournal {
  constructor(private readonly sql: SqlClient) {}

  async append(activityId: string, entry: Omit<ActivityTransitionDto, 'at'>): Promise<void> {
    await this.sql.query(
      // Use the same clock as /internal/clock, after acquiring the activity lock.
      `INSERT INTO activity_journal (activity_id, actor_id, at, from_status, to_status)
       VALUES ($1, $2, clock_timestamp(), $3, $4)`,
      [activityId, entry.actorId, entry.from, entry.to],
    );
  }

  async list(activityId: string, limit: number, after: string | null) {
    const { rows } = await this.sql.query<JournalRow>(
      `SELECT seq::text, from_status, to_status, actor_id, at FROM activity_journal
       WHERE activity_id = $1 AND ($2::bigint IS NULL OR seq > $2) ORDER BY seq LIMIT $3`,
      [activityId, after, limit],
    );
    return rows.map((row) => ({
      seq: row.seq,
      from: row.from_status,
      to: row.to_status,
      actorId: row.actor_id,
      at: row.at.toISOString(),
    }));
  }
}

async function requireTaskReader(sql: SqlClient, tournamentId: string, userId: string): Promise<void> {
  try {
    await requirePostgresStaffPermission(sql, tournamentId, userId, 'tasks.manage');
  } catch (error) {
    if (!(error instanceof StaffError && error.code === 'FORBIDDEN')) throw error;
    await requirePostgresStaffPermission(sql, tournamentId, userId, 'tournament.manage');
  }
}

export type ActivityDependencyFactory = (sql: SqlClient) => {
  tournaments: ActivityTournamentDirectory;
  bank: TaskBank;
};

export class PostgresActivityStore implements ActivityTransaction {
  constructor(
    private readonly database: PostgresDatabase,
    private readonly dependencies: ActivityDependencyFactory,
  ) {}

  run<T>(operation: (context: ActivityContext) => Promise<T>): Promise<T> {
    return this.database.transaction((sql) =>
      operation({
        activities: new PostgresActivityRepository(sql),
        journal: new PostgresActivityJournal(sql),
        ...this.dependencies(sql),
        requireOrganizer: (tournamentId, actorId) =>
          requirePostgresStaffPermission(sql, tournamentId, actorId, 'tournament.manage'),
        requireAuthor: (tournamentId, actorId) =>
          requirePostgresStaffPermission(sql, tournamentId, actorId, 'tasks.manage'),
        requireTaskReader: (tournamentId, actorId) => requireTaskReader(sql, tournamentId, actorId),
      }),
    );
  }
}

export class PostgresActivityReviewTasks implements ReviewTaskReader {
  constructor(private readonly sql: SqlClient) {}

  async readTask(tournamentId: string, activityId: string, taskCode: string): Promise<ReviewTask | null> {
    const { rows } = await this.sql.query<ReviewTask>(
      `SELECT activity.name AS "activityName", activity.type AS "activityType", task.statement, task.answer
       FROM activities activity
       JOIN activity_tasks task ON task.activity_id = activity.id
       WHERE activity.tournament_id = $1 AND activity.id = $2 AND task.code = $3`,
      [tournamentId, activityId, taskCode],
    );
    return rows[0] ?? null;
  }

  async filledTasks(tournamentId: string, activityIds: readonly string[]): Promise<readonly ReviewTaskKey[]> {
    const { rows } = await this.sql.query<ReviewTaskKey>(
      `SELECT task.activity_id AS "activityId", task.code AS "taskCode"
       FROM activity_tasks task JOIN activities activity ON activity.id = task.activity_id
       WHERE activity.tournament_id = $1 AND task.activity_id = ANY($2::text[])
         AND task.statement IS NOT NULL AND task.answer IS NOT NULL`,
      [tournamentId, activityIds],
    );
    return rows;
  }
}

async function readPostgresActivityGames(sql: SqlClient, text: string, values: unknown[]): Promise<ActivityGame[]> {
  const { rows } = await sql.query<ActivityRow>(text, values);
  return rows.map((row) => {
    const activity = restore(row);
    const { id, type, status } = activity.snapshot();
    return { id, type, status, config: activity.gameConfig() };
  });
}

export class PostgresActivityResults implements ResultsActivityDirectory {
  constructor(private readonly sql: SqlClient) {}

  async find(tournamentId: string, activityId: string): Promise<ActivityGame | null> {
    const [game] = await readPostgresActivityGames(
      this.sql,
      'SELECT * FROM activities WHERE tournament_id = $1 AND id = $2',
      [tournamentId, activityId],
    );
    return game ?? null;
  }

  async hold(tournamentId: string, activityId: string): Promise<ActivityGame | null> {
    const [game] = await readPostgresActivityGames(
      this.sql,
      'SELECT * FROM activities WHERE tournament_id = $1 AND id = $2 FOR SHARE',
      [tournamentId, activityId],
    );
    return game ?? null;
  }

  list(tournamentId: string, limit: number, after: string | null): Promise<ActivityGame[]> {
    return readPostgresActivityGames(
      this.sql,
      'SELECT * FROM activities WHERE tournament_id = $1 AND ($2::text IS NULL OR id > $2) ORDER BY id LIMIT $3',
      [tournamentId, after, limit],
    );
  }
}
