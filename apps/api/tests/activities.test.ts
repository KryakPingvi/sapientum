import type { SqlClient } from '../src/infrastructure/postgres.js';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import type { ActivityTaskDto } from '@sapientum/contracts/activities';
import { DEFAULT_BONUSES } from '@sapientum/game-rules';
import { AppointFirstAdministrator, PostgresStaffStore, StaffError, StaffService } from '../src/modules/staff/index.js';
import {
  ActivityError,
  ActivityService,
  PostgresActivityStore,
  PostgresTournamentActivities,
  createActivityRoutes,
  demoTaskBank,
  type ActivityDependencyFactory,
  type ActivityTransaction,
} from '../src/modules/activities/index.js';
import type { TournamentStatus } from '@sapientum/contracts/tournaments';
import {
  PostgresTournamentStore,
  TournamentError,
  TournamentService,
  readPostgresTournamentStatus,
  readPostgresTournamentVisible,
} from '../src/modules/tournaments/index.js';
import { Activity } from '../src/modules/activities/domain/activity.js';
import type { PostgresDatabase } from '../src/infrastructure/postgres.js';
import { gate, testSchema, waitsForLock } from './database.js';

const migrations = [
  '001-staff.sql',
  '005-tournaments.sql',
  '007-activities.sql',
  '008-activity-status.sql',
  '012-activity-finish-bonuses.sql',
  '015-labyrinth.sql',
  '017-task-bank.sql',
].map((name) => readFileSync(new URL(`../../migrations/${name}`, import.meta.url), 'utf8'));
const tournamentActivities = (sql: SqlClient) => ({ activities: new PostgresTournamentActivities(sql) });
const runtime = { newId: randomUUID, now: () => new Date().toISOString() };
const people = ['admin', 'organizer', 'author', 'second-author', 'jury', 'representative', 'outsider'];
const accounts = { exists: async (id: string) => people.includes(id) };
const isError = (code: ActivityError['code']) => (error: unknown) =>
  error instanceof ActivityError && error.code === code;
const forbidden = (error: unknown) => error instanceof StaffError && error.code === 'FORBIDDEN';
const T1 = `activities-t1-${randomUUID()}`;
const T2 = `activities-t2-${randomUUID()}`;
const MISSING = `activities-missing-${randomUUID()}`;
const content = { statement: 'Сколько будет 2 + 2?', answer: '4' };

async function fixture(t: TestContext) {
  const { database, open } = await testSchema(t, ...migrations);
  const tournaments = {
    set: (id: string, status: TournamentStatus) =>
      database.transaction((sql) =>
        sql.query(
          `INSERT INTO tournaments (id, name, status, version, created_at, status_changed_at)
           VALUES ($1, 'Турнир', $2, 1, now(), now()) ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status`,
          [id, status],
        ),
      ),
    delete: (id: string) => database.transaction((sql) => sql.query('DELETE FROM tournaments WHERE id = $1', [id])),
  };
  await tournaments.set(T1, 'registration-opened');
  await tournaments.set(T2, 'registration-opened');
  const dependencies: ActivityDependencyFactory = (sql) => ({
    bank: demoTaskBank,
    tournaments: {
      status: (id) => readPostgresTournamentStatus(sql, id),
      visible: (id, viewerId) => readPostgresTournamentVisible(sql, id, viewerId),
    },
  });
  const store = new PostgresActivityStore(database, dependencies);
  const service = new ActivityService(store, runtime);
  const staff = new StaffService(new PostgresStaffStore(database), accounts, runtime);
  const bootstrap = new AppointFirstAdministrator(new PostgresStaffStore(database), accounts, runtime);
  const prepare = async (tournamentId: string) => {
    await tournaments.set(tournamentId, 'registration-opened');
    await bootstrap.execute({ tournamentId, userId: 'admin', actorId: 'owner' });
    await staff.add({ actorId: 'admin', tournamentId, userId: 'organizer', roles: ['organizer'] });
    await staff.add({ actorId: 'admin', tournamentId, userId: 'author', roles: ['author'] });
    await staff.add({ actorId: 'admin', tournamentId, userId: 'second-author', roles: ['author'] });
    await staff.add({ actorId: 'admin', tournamentId, userId: 'jury', roles: ['jury'] });
    await staff.add({ actorId: 'admin', tournamentId, userId: 'representative', roles: ['representative'] });
  };
  await prepare(T1);
  for (const tournamentId of [T2, MISSING]) {
    await bootstrap.execute({ tournamentId, userId: 'admin', actorId: 'owner' });
    await staff.add({ actorId: 'admin', tournamentId, userId: 'organizer', roles: ['organizer'] });
  }
  await staff.add({ actorId: 'admin', tournamentId: T2, userId: 'outsider', roles: ['author'] });
  const create = (type = 'bonuses', tournamentId = T1) =>
    service.create({ actorId: 'organizer', tournamentId, name: 'Бонусы', type });
  const other = () => new ActivityService(new PostgresActivityStore(open(), dependencies), runtime);
  return { database, open, tournaments, dependencies, store, service, staff, prepare, create, other };
}

function paused(transaction: ActivityTransaction, method: 'lockTasks' | 'countIncompleteTasks') {
  let signalLocked!: () => void;
  const locked = new Promise<void>((resolve) => {
    signalLocked = resolve;
  });
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const wrapped: ActivityTransaction = {
    run: (operation) =>
      transaction.run((context) =>
        operation({
          ...context,
          activities: Object.assign(Object.create(context.activities), {
            [method]: async (...values: unknown[]) => {
              const original = context.activities[method] as (...args: unknown[]) => Promise<unknown>;
              const result = await original.apply(context.activities, values);
              signalLocked();
              await released;
              return result;
            },
          }),
        }),
      ),
  };
  return { service: new ActivityService(wrapped, runtime), locked, release };
}

async function waitForLock(database: PostgresDatabase, query: string) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const waiting = await database.transaction(async (sql) => {
      const { rows } = await sql.query<{ waiting: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
         AND wait_event_type = 'Lock' AND query LIKE $1) AS waiting`,
        [query],
      );
      return rows[0]!.waiting;
    });
    if (waiting) return true;
    await delay(10);
  }
  return false;
}

const codes = (tasks: readonly ActivityTaskDto[]) => tasks.map((task) => task.code);

test('organizer creates an activity with exactly the task codes of its type', async (t) => {
  const { create, other } = await fixture(t);
  const bonuses = await create('bonuses');
  assert.equal(bonuses.status, 'draft');
  assert.equal(bonuses.createdBy, 'organizer');
  assert.equal(bonuses.tasks.length, 24);
  assert.deepEqual(codes(bonuses.tasks).slice(0, 9), ['3-1', '3-2', '3-3', '3-4', '3-5', '3-6', '3-7', '3-8', '4-1']);
  assert.equal(codes(bonuses.tasks).at(-1), '5-8');
  assert.ok(bonuses.tasks.every((task) => task.statement === null && task.answer === null && task.version === 1));
  const domino = await create('domino');
  assert.equal(domino.tasks.length, 28);
  assert.deepEqual(codes(domino.tasks).slice(0, 4), ['0-0', '6-6', '6-5', '6-4']);
  assert.equal(codes(domino.tasks).at(-1), '1-0');
  assert.ok(codes(domino.tasks).every((code) => code[0]! >= code[2]!));
  assert.equal(new Set(codes(domino.tasks)).size, 28);
  const crosses = await create('crosses');
  assert.equal(crosses.tasks.length, 25);
  assert.deepEqual(codes(crosses.tasks).slice(0, 6), ['A1', 'A2', 'A3', 'A4', 'A5', 'B1']);
  assert.equal(codes(crosses.tasks).at(-1), 'E5');
  const labyrinth = await create('labyrinth');
  assert.deepEqual(codes(labyrinth.tasks), codes(crosses.tasks));
  const restarted = other();
  assert.deepEqual(
    await restarted.getWithTasks({ actorId: 'organizer', tournamentId: T1, activityId: domino.id }),
    domino,
  );
});

test('only an organizer of an existing, unfinished tournament creates activities with a known type and name', async (t) => {
  const { service, tournaments } = await fixture(t);
  const input = { tournamentId: T1, name: ' Бонусы ', type: 'bonuses' };
  for (const actorId of ['author', 'jury', 'representative', 'outsider']) {
    await assert.rejects(service.create({ ...input, actorId }), forbidden);
  }
  await assert.rejects(
    service.create({ ...input, actorId: 'organizer', tournamentId: MISSING }),
    isError('TOURNAMENT_NOT_FOUND'),
  );
  for (const status of ['draft', 'registration-closed', 'started'] as const) {
    await tournaments.set(T2, status);
    assert.equal((await service.create({ ...input, actorId: 'organizer', tournamentId: T2 })).status, 'draft');
  }
  await tournaments.set(T2, 'finished');
  await assert.rejects(
    service.create({ ...input, actorId: 'organizer', tournamentId: T2 }),
    isError('TOURNAMENT_FINISHED'),
  );
  const routes = createActivityRoutes(service);
  const finished = await routes({
    method: 'POST',
    url: `/tournaments/${T2}/activities`,
    principal: { userId: 'organizer' },
    body: { name: 'Поздно', type: 'bonuses' },
  });
  assert.deepEqual([finished.status, (finished.body as { code: string }).code], [409, 'TOURNAMENT_FINISHED']);
  for (const type of ['maze', undefined, 1, 'Bonuses']) {
    await assert.rejects(service.create({ ...input, actorId: 'organizer', type }), isError('INVALID_INPUT'));
  }
  for (const name of [undefined, '', '   ', 'x'.repeat(201), 'a\0b', 5]) {
    await assert.rejects(service.create({ ...input, actorId: 'organizer', name }), isError('INVALID_INPUT'));
  }
  for (const id of ['', ' ', 'x'.repeat(201)]) {
    await assert.rejects(service.create({ ...input, actorId: id }), isError('INVALID_INPUT'));
    await assert.rejects(
      service.create({ ...input, actorId: 'organizer', tournamentId: id }),
      isError('INVALID_INPUT'),
    );
  }
  const created = await service.create({ ...input, actorId: 'organizer' });
  assert.equal(created.name, 'Бонусы');
  const page = await service.listPublic({ viewerId: null, tournamentId: T1, limit: null, after: null });
  const [card] = page.items;
  assert.deepEqual(
    { ...card, blankCodes: card?.blankCodes.slice(0, 7), taskCodes: card?.taskCodes.slice(0, 9) },
    {
      id: created.id,
      name: 'Бонусы',
      type: 'bonuses',
      status: 'draft',
      blankCodes: ['+2/1', '+2/2', '+2/3', '+2/4', '+2/5', '+2/6', '+3/1'],
      taskCodes: ['3-1', '3-2', '3-3', '3-4', '3-5', '3-6', '3-7', '3-8', '4-1'],
    },
  );
  assert.deepEqual([card?.blankCodes.length, card?.blankCodes.at(-1), card?.taskCodes.length], [24, 'x4/2', 24]);
});

test('the database rejects a task cell outside the set of the activity type', async (t) => {
  const { database, create } = await fixture(t);
  const crosses = await create('crosses');
  const domino = await create('domino');
  const insert = (activityId: string, type: string, code: string, position: number) =>
    database.transaction((sql) =>
      sql.query(
        `INSERT INTO activity_tasks (activity_id, activity_type, code, position, version) VALUES ($1, $2, $3, $4, 1)`,
        [activityId, type, code, position],
      ),
    );
  const sqlState = (code: string) => (error: unknown) => (error as { code?: string }).code === code;
  for (const code of ['F1', 'A6', 'A0', 'a1', '3-1']) {
    await assert.rejects(insert(crosses.id, 'crosses', code, 99), sqlState('23514'));
  }
  for (const code of ['2-5', '7-7', '6-7', 'A1']) {
    await assert.rejects(insert(domino.id, 'domino', code, 99), sqlState('23514'));
  }
  await assert.rejects(insert(crosses.id, 'crosses', 'A1', 99), sqlState('23505'));
  await assert.rejects(insert(crosses.id, 'domino', '0-0', 99), sqlState('23503'));
  await assert.rejects(
    database.transaction((sql) =>
      sql.query(`UPDATE activity_tasks SET statement = 'only statement' WHERE activity_id = $1 AND code = 'A1'`, [
        crosses.id,
      ]),
    ),
    sqlState('23514'),
  );
});

test('only an author of this tournament writes a task, content is trimmed and versioned', async (t) => {
  const { service, create } = await fixture(t);
  const activity = await create('domino');
  const input = { actorId: 'author', tournamentId: T1, activityId: activity.id, code: '6-4', expectedVersion: 1 };
  for (const actorId of ['organizer', 'jury', 'representative', 'outsider']) {
    await assert.rejects(service.writeTask({ ...input, ...content, actorId }), forbidden);
  }
  const written = await service.writeTask({ ...input, statement: '  Сколько будет 2 + 2?\n', answer: ' 4 ' });
  assert.deepEqual(written, { code: '6-4', ...content, version: 2 });
  await assert.rejects(service.writeTask({ ...input, ...content }), isError('VERSION_CONFLICT'));
  const second = await service.writeTask({ ...input, actorId: 'second-author', ...content, expectedVersion: 2 });
  assert.equal(second.version, 3);
  for (const code of ['4-6', '7-0', 'A1', '']) {
    await assert.rejects(service.writeTask({ ...input, ...content, code }), isError('TASK_NOT_FOUND'));
  }
  await assert.rejects(service.writeTask({ ...input, ...content, code: 64 }), isError('INVALID_INPUT'));
  for (const expectedVersion of [0, -1, 1.5, '1', null, undefined, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(service.writeTask({ ...input, ...content, expectedVersion }), isError('INVALID_INPUT'));
  }
  for (const statement of [undefined, '', ' ', 'x'.repeat(4001), 'a\0b']) {
    await assert.rejects(service.writeTask({ ...input, ...content, statement }), isError('INVALID_INPUT'));
  }
  for (const answer of [undefined, '', ' ', 'x'.repeat(1001), 7]) {
    await assert.rejects(service.writeTask({ ...input, ...content, answer }), isError('INVALID_INPUT'));
  }
  for (const activityId of ['missing', (await create('domino', T2)).id]) {
    await assert.rejects(service.writeTask({ ...input, ...content, activityId }), isError('NOT_FOUND'));
  }
  await assert.rejects(service.writeTask({ ...input, ...content, activityId: ' ' }), isError('INVALID_INPUT'));
  const tasks = await service.getWithTasks({ actorId: 'author', tournamentId: T1, activityId: activity.id });
  assert.deepEqual(
    tasks.tasks.filter((task) => task.statement !== null),
    [{ code: '6-4', ...content, version: 3 }],
  );
});

test('swap moves statement and answer while both codes stay in place', async (t) => {
  const { service, create } = await fixture(t);
  const activity = await create('bonuses');
  const target = { actorId: 'author', tournamentId: T1, activityId: activity.id };
  await service.writeTask({ ...target, code: '3-1', ...content, expectedVersion: 1 });
  const swapped = await service.swapTasks({
    ...target,
    first: '5-8',
    second: '3-1',
    firstVersion: 1,
    secondVersion: 2,
  });
  assert.deepEqual(swapped, [
    { code: '5-8', ...content, version: 2 },
    { code: '3-1', statement: null, answer: null, version: 3 },
  ]);
  const view = await service.getWithTasks(target);
  assert.deepEqual(codes(view.tasks).slice(0, 2), ['3-1', '3-2']);
  assert.deepEqual(
    view.tasks.find((task) => task.code === '5-8'),
    swapped[0],
  );
  assert.deepEqual(view.tasks[0], swapped[1]);
  await assert.rejects(
    service.swapTasks({ ...target, first: '5-8', second: '3-1', firstVersion: 1, secondVersion: 3 }),
    isError('VERSION_CONFLICT'),
  );
  await assert.rejects(
    service.swapTasks({ ...target, first: '3-2', second: '3-2', firstVersion: 1, secondVersion: 1 }),
    isError('INVALID_INPUT'),
  );
  await assert.rejects(
    service.swapTasks({ ...target, first: '3-2', second: '6-1', firstVersion: 1, secondVersion: 1 }),
    isError('TASK_NOT_FOUND'),
  );
  await assert.rejects(
    service.swapTasks({
      ...target,
      actorId: 'organizer',
      first: '3-2',
      second: '3-3',
      firstVersion: 1,
      secondVersion: 1,
    }),
    forbidden,
  );
});

test('statements and answers are visible only to an author or organizer of this tournament', async (t) => {
  const { service, create, staff } = await fixture(t);
  const activity = await create('crosses');
  const target = { tournamentId: T1, activityId: activity.id };
  await service.writeTask({ ...target, actorId: 'author', code: 'C3', ...content, expectedVersion: 1 });
  for (const actorId of ['author', 'organizer']) {
    const view = await service.getWithTasks({ ...target, actorId });
    assert.equal(view.tasks.find((task) => task.code === 'C3')?.answer, '4');
  }
  for (const actorId of ['jury', 'representative', 'outsider']) {
    await assert.rejects(service.getWithTasks({ ...target, actorId }), forbidden);
  }
  await staff.add({ actorId: 'admin', tournamentId: T2, userId: 'jury', roles: ['author', 'organizer'] });
  await assert.rejects(service.getWithTasks({ ...target, actorId: 'jury' }), forbidden);
  const cells = [...'ABCDE'].flatMap((row) => [1, 2, 3, 4, 5].map((column) => row + column));
  const summary = {
    id: activity.id,
    name: 'Бонусы',
    type: 'crosses',
    status: 'draft',
    blankCodes: ['answer'],
    taskCodes: cells,
  };
  assert.deepEqual(await service.getPublic({ ...target, viewerId: null }), summary);
  assert.deepEqual((await service.listPublic({ viewerId: null, tournamentId: T1, limit: null, after: null })).items, [
    summary,
  ]);
  await assert.rejects(service.getPublic({ ...target, tournamentId: T2, viewerId: null }), isError('NOT_FOUND'));
});

test('two authors saving one task concurrently keep one change and get a conflict for the other', async (t) => {
  const { service, create, other } = await fixture(t);
  const activity = await create('bonuses');
  const input = { tournamentId: T1, activityId: activity.id, code: '4-4', expectedVersion: 1 };
  const results = await Promise.allSettled([
    service.writeTask({ ...input, actorId: 'author', statement: 'Первый', answer: '1' }),
    other().writeTask({ ...input, actorId: 'second-author', statement: 'Второй', answer: '2' }),
  ]);
  const fulfilled = results.filter((result) => result.status === 'fulfilled');
  assert.equal(fulfilled.length, 1);
  const rejected = results.find((result) => result.status === 'rejected');
  assert.ok(rejected?.status === 'rejected' && isError('VERSION_CONFLICT')(rejected.reason));
  const saved = (await service.getWithTasks({ ...input, actorId: 'author' })).tasks.find((task) => task.code === '4-4');
  assert.deepEqual(saved, fulfilled[0]!.value);
  assert.equal(saved?.version, 2);
});

test('two authors editing different tasks of one activity at once both keep their changes', async (t) => {
  const { store, service, create, other } = await fixture(t);
  const activity = await create('bonuses');
  const input = { actorId: 'author', tournamentId: T1, activityId: activity.id, expectedVersion: 1, ...content };
  const first = paused(store, 'lockTasks');
  const holding = first.service.writeTask({ ...input, code: '3-1' });
  const holdingResult = Promise.allSettled([holding]);
  await first.locked;
  try {
    const others = Promise.all([
      other().writeTask({ ...input, actorId: 'second-author', code: '3-2' }),
      other().writeTask({ ...input, actorId: 'second-author', code: '3-3' }),
    ]);
    const done = await Promise.race([others, delay(3000, 'blocked')]);
    assert.notEqual(done, 'blocked', 'edits of other tasks must not wait for the task row held by the first edit');
  } finally {
    first.release();
    await holdingResult;
  }
  assert.equal((await holding).version, 2);
  const filled = (await service.getWithTasks(input)).tasks.filter((task) => task.statement !== null);
  assert.deepEqual(codes(filled), ['3-1', '3-2', '3-3']);
});

test('a swap waits for an edit holding the task and then reports a conflict instead of losing it', async (t) => {
  const { database, store, service, prepare, create, other } = await fixture(t);
  const tournamentId = `race-${randomUUID()}`;
  await prepare(tournamentId);
  const activity = await create('bonuses', tournamentId);
  const target = { tournamentId, activityId: activity.id };
  const edit = paused(store, 'lockTasks');
  const editing = edit.service.writeTask({ ...target, actorId: 'author', code: '3-1', ...content, expectedVersion: 1 });
  const editResult = Promise.allSettled([editing]);
  await edit.locked;
  const swapping = other().swapTasks({
    ...target,
    actorId: 'second-author',
    first: '3-1',
    second: '3-2',
    firstVersion: 1,
    secondVersion: 1,
  });
  const swapResult = Promise.allSettled([swapping]);
  try {
    assert.equal(
      await waitForLock(database, '%FROM activity_tasks%FOR NO KEY UPDATE'),
      true,
      'swap must wait on the task row locked by the edit',
    );
  } finally {
    edit.release();
    await Promise.all([editResult, swapResult]);
  }
  assert.equal((await editing).version, 2);
  await assert.rejects(swapping, isError('VERSION_CONFLICT'));
  const view = await service.getWithTasks({ ...target, actorId: 'author' });
  assert.deepEqual(view.tasks.slice(0, 2), [
    { code: '3-1', ...content, version: 2 },
    { code: '3-2', statement: null, answer: null, version: 1 },
  ]);
});

test('opposite swaps of the same two tasks never deadlock: one wins, the other gets a conflict', async (t) => {
  const { create, other } = await fixture(t);
  const activity = await create('bonuses');
  const target = { actorId: 'author', tournamentId: T1, activityId: activity.id };
  const [left, right] = [other(), other()];
  for (let round = 0; round < 20; round++) {
    const [a, b] = (await left.getWithTasks(target)).tasks;
    const results = await Promise.allSettled([
      left.swapTasks({
        ...target,
        first: a!.code,
        second: b!.code,
        firstVersion: a!.version,
        secondVersion: b!.version,
      }),
      right.swapTasks({
        ...target,
        actorId: 'second-author',
        first: b!.code,
        second: a!.code,
        firstVersion: b!.version,
        secondVersion: a!.version,
      }),
    ]);
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1, `round ${round}`);
    const failure = results.find((result) => result.status === 'rejected')!;
    assert.ok(isError('VERSION_CONFLICT')(failure.reason), `round ${round}: ${String(failure.reason)}`);
  }
});

test('only an author of this tournament can browse the bank, import a selection and export tasks', async (t) => {
  const { create, service } = await fixture(t);
  const activity = await create('crosses');
  const routes = createActivityRoutes(service);
  const path = `/tournaments/${T1}/activities/${activity.id}`;
  const [first, second] = await demoTaskBank.list();
  const items = [
    { code: 'A2', bankTaskId: first!.id, expectedVersion: 1, answer: 'forged' },
    { code: 'A1', bankTaskId: second!.id, expectedVersion: 1 },
  ];
  const call = (section: string, userId: string | null, base = path) =>
    routes({
      method: section === 'import' ? 'POST' : 'GET',
      url: `${base}/${section}`,
      principal: userId ? { userId } : null,
      body: { items, actorId: 'author' },
    });
  for (const section of ['bank', 'import', 'export']) {
    assert.equal((await call(section, null)).status, 401);
    for (const user of ['organizer', 'jury', 'representative', 'outsider']) {
      assert.equal((await call(section, user)).status, 403);
    }
    assert.equal((await call(section, 'outsider', path.replace(T1, T2))).status, 404);
  }
  assert.deepEqual(await call('bank', 'author'), { status: 200, body: { items: await demoTaskBank.list() } });
  const saved = await call('import', 'author');
  const target = { actorId: 'author', tournamentId: T1, activityId: activity.id };
  assert.deepEqual(saved, { status: 200, body: await service.getWithTasks(target) });
  assert.deepEqual(await call('export', 'author'), {
    status: 200,
    body: {
      activityId: activity.id,
      name: activity.name,
      type: activity.type,
      tasks: [
        { code: 'A1', statement: second!.statement, answer: second!.answer },
        { code: 'A2', statement: first!.statement, answer: first!.answer },
        ...activity.tasks.slice(2).map(({ code }) => ({ code, statement: null, answer: null })),
      ],
    },
  });
  for (const section of ['bank', 'import', 'export']) {
    const method = section === 'import' ? 'GET' : 'POST';
    assert.equal((await routes({ method, url: `${path}/${section}`, principal: { userId: 'author' } })).status, 405);
  }
});

test('the stand bank fills all four games without repeating tasks and frozen games still export', async (t) => {
  const { create, service, other } = await fixture(t);
  const bank = await demoTaskBank.list();
  assert.equal(new Set(bank.map(({ id }) => id)).size, bank.length);
  assert.equal(new Set(bank.map(({ statement }) => statement)).size, bank.length);
  let used = 0;
  for (const type of ['domino', 'bonuses', 'labyrinth', 'crosses']) {
    const activity = await create(type);
    const target = { actorId: 'author', tournamentId: T1, activityId: activity.id };
    const { items: available } = await service.availableTasks(target);
    assert.deepEqual(available, bank.slice(used));
    const items = activity.tasks.map(({ code, version }, index) => ({
      code,
      bankTaskId: available[index]!.id,
      expectedVersion: version,
    }));
    const result = await service.importTasks({ ...target, items });
    assert.ok(
      result.tasks.every(
        ({ statement, answer, version }, index) =>
          statement === available[index]!.statement && answer === available[index]!.answer && version === 2,
      ),
    );
    used += items.length;
    await service.changeStatus({ ...target, status: 'planned' });
    await assert.rejects(service.importTasks({ ...target, items }), isError('NOT_DRAFT'));
    assert.deepEqual(
      (await other().exportTasks(target)).tasks,
      result.tasks.map(({ code, statement, answer }) => ({ code, statement, answer })),
    );
  }
});

test('one invalid, stale or used selection leaves every cell and bank task untouched', async (t) => {
  const { create, service, other, database, dependencies } = await fixture(t);
  const activity = await create('labyrinth');
  const target = { actorId: 'author', tournamentId: T1, activityId: activity.id };
  const tasks = await demoTaskBank.list();
  const first = { code: 'A1', bankTaskId: tasks[0]!.id, expectedVersion: 1 };
  const second = { code: 'A2', bankTaskId: tasks[1]!.id, expectedVersion: 1 };
  for (const items of [
    null,
    {},
    [],
    [null],
    ['A1'],
    [[]],
    [{}],
    Array(26).fill(first),
    [first, second, first],
    [first, { ...second, code: 'A1' }],
    [first, { ...second, bankTaskId: first.bankTaskId }],
    [first, { ...second, expectedVersion: 0 }],
    [first, { ...second, bankTaskId: '\0' }],
  ]) {
    await assert.rejects(service.importTasks({ ...target, items }), isError('INVALID_INPUT'));
  }
  const broken = new ActivityService(
    new PostgresActivityStore(database, (sql) => ({
      ...dependencies(sql),
      bank: { list: async () => [tasks[0]!, { ...tasks[1]!, answer: '' }] },
    })),
    runtime,
  );
  await assert.rejects(broken.importTasks({ ...target, items: [first, second] }), isError('INVALID_INPUT'));
  await assert.rejects(
    service.importTasks({ ...target, items: [first, { ...second, code: 'X1' }] }),
    isError('TASK_NOT_FOUND'),
  );
  await assert.rejects(
    service.importTasks({ ...target, items: [first, { ...second, bankTaskId: 'unknown' }] }),
    isError('BANK_TASK_NOT_FOUND'),
  );
  assert.deepEqual(await other().getWithTasks(target), activity);
  await service.writeTask({ ...target, code: 'A2', expectedVersion: 1, ...content });
  const before = await service.getWithTasks(target);
  await assert.rejects(service.importTasks({ ...target, items: [first, second] }), isError('VERSION_CONFLICT'));
  assert.deepEqual(await other().getWithTasks(target), before);
  assert.deepEqual((await service.availableTasks(target)).items, tasks);
  const saved = await service.importTasks({ ...target, items: [{ ...second, expectedVersion: 2 }] });
  for (const code of ['A2', 'A3']) {
    const expectedVersion = code === 'A2' ? 3 : 1;
    await assert.rejects(
      service.importTasks({ ...target, items: [first, { ...second, code, expectedVersion }] }),
      isError('BANK_TASK_IN_USE'),
    );
  }
  assert.deepEqual(await other().getWithTasks(target), saved);
  const another = await create('labyrinth');
  await assert.rejects(
    service.importTasks({ ...target, activityId: another.id, items: [first, second] }),
    isError('BANK_TASK_IN_USE'),
  );
  assert.deepEqual(await other().getWithTasks({ ...target, activityId: another.id }), another);
  assert.deepEqual(
    (await service.availableTasks(target)).items,
    tasks.filter(({ id }) => id !== second.bankTaskId),
  );
});

test('a swap moves the bank reference and a manual edit or a replacement frees only its own task', async (t) => {
  const { create, service, other, database } = await fixture(t);
  const game = await create('domino');
  const target = { actorId: 'author', tournamentId: T1, activityId: game.id };
  const elsewhere = { actorId: 'outsider', tournamentId: T2, activityId: (await create('crosses', T2)).id };
  const tasks = await demoTaskBank.list();
  const first = { code: '6-6', bankTaskId: tasks[0]!.id, expectedVersion: 1 };
  const second = { code: '6-5', bankTaskId: tasks[1]!.id, expectedVersion: 1 };
  await service.importTasks({ ...target, items: [first, second] });
  await assert.rejects(
    database.transaction((sql) =>
      sql.query("UPDATE activity_tasks SET bank_task_id = $1 WHERE activity_id = $2 AND code = '6-5'", [
        first.bankTaskId,
        game.id,
      ]),
    ),
    { code: '23505' },
  );
  const swapped = await service.swapTasks({
    ...target,
    first: first.code,
    second: second.code,
    firstVersion: 2,
    secondVersion: 2,
  });
  assert.deepEqual(swapped[0], {
    code: first.code,
    statement: tasks[1]!.statement,
    answer: tasks[1]!.answer,
    version: 3,
  });
  assert.deepEqual((await other().availableTasks(elsewhere)).items, tasks.slice(2));
  await service.writeTask({ ...target, code: first.code, expectedVersion: 3, ...content });
  assert.deepEqual((await other().availableTasks(elsewhere)).items, tasks.slice(1));
  await service.importTasks({ ...target, items: [{ ...second, expectedVersion: 3 }] });
  assert.deepEqual(
    (await other().availableTasks(elsewhere)).items,
    tasks.filter(({ id }) => id !== second.bankTaskId),
  );
  await service.importTasks({ ...elsewhere, items: [{ ...first, code: 'A1' }] });
  assert.deepEqual((await other().availableTasks(target)).items, tasks.slice(2));
});

test('concurrent imports of the same bank tasks in reverse order across tournaments have one winner', async (t) => {
  const { create, service, other } = await fixture(t);
  const left = await create('crosses');
  const right = await create('labyrinth', T2);
  const a = { actorId: 'author', tournamentId: T1, activityId: left.id };
  const b = { actorId: 'outsider', tournamentId: T2, activityId: right.id };
  const bank = await demoTaskBank.list();
  const items = (indices: number[]) =>
    indices.map((index, i) => ({ code: `A${i + 1}`, bankTaskId: bank[index]!.id, expectedVersion: 1 }));
  const results = await Promise.allSettled([
    service.importTasks({ ...a, items: items([0, 1, 2]) }),
    other().importTasks({ ...b, items: items([3, 2, 1]) }),
  ]);
  assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1);
  const failure = results.find((result) => result.status === 'rejected')!;
  assert.ok(isError('BANK_TASK_IN_USE')(failure.reason));
  const firstWon = results[0].status === 'fulfilled';
  assert.deepEqual(await other().getWithTasks(firstWon ? b : a), firstWon ? right : left);
  assert.deepEqual((await other().availableTasks(a)).items, firstWon ? bank.slice(3) : [bank[0], ...bank.slice(4)]);
});

test('storage rejects a stale task version and rolls back the whole transaction', async (t) => {
  const { store, service, create } = await fixture(t);
  const activity = await create('bonuses');
  await assert.rejects(
    store.run(async ({ activities }) => {
      await activities.updateTasks(activity.id, [
        { code: '3-1', ...content, version: 2, bankTaskId: null },
        { code: '3-2', ...content, version: 5, bankTaskId: null },
      ]);
    }),
    isError('VERSION_CONFLICT'),
  );
  const view = await service.getWithTasks({ actorId: 'author', tournamentId: T1, activityId: activity.id });
  assert.ok(view.tasks.every((task) => task.statement === null && task.version === 1));
});

test('a repeated activity id is rejected by the database and keeps the first activity', async (t) => {
  const { store, service, create } = await fixture(t);
  await create('bonuses');
  const fixed = new ActivityService(store, { ...runtime, newId: () => 'same-id' });
  await fixed.create({ actorId: 'organizer', tournamentId: T1, name: 'Первая', type: 'domino' });
  await assert.rejects(
    fixed.create({ actorId: 'organizer', tournamentId: T1, name: 'Вторая', type: 'bonuses' }),
    (error: unknown) => (error as { code?: string }).code === '23505',
  );
  const page = await service.listPublic({ viewerId: null, tournamentId: T1, limit: null, after: null });
  assert.deepEqual(
    page.items.map((item) => item.name),
    ['Бонусы', 'Первая'],
  );
});

test('the task reader check rejects an empty actor id', async (t) => {
  const { store } = await fixture(t);
  await assert.rejects(
    store.run((context) => context.requireTaskReader(T1, '')),
    (error: unknown) => error instanceof StaffError && error.code === 'INVALID_INPUT',
  );
});

test('public activity pages are bounded and need an existing tournament', async (t) => {
  const { service, create } = await fixture(t);
  const ids = [];
  for (let index = 0; index < 3; index++) ids.push((await create('crosses')).id);
  const first = await service.listPublic({ viewerId: null, tournamentId: T1, limit: '2', after: null });
  assert.equal(first.items.length, 2);
  assert.ok(first.nextCursor);
  const second = await service.listPublic({ viewerId: null, tournamentId: T1, limit: '2', after: first.nextCursor });
  assert.equal(second.nextCursor, null);
  assert.deepEqual(
    [...first.items, ...second.items].map((item) => item.id),
    ids.sort(),
  );
  for (const limit of ['0', '-1', '101', '1.5', 'x', '', '1000']) {
    await assert.rejects(
      service.listPublic({ viewerId: null, tournamentId: T1, limit, after: null }),
      isError('INVALID_INPUT'),
    );
  }
  await assert.rejects(
    service.listPublic({ viewerId: null, tournamentId: T1, limit: null, after: ' ' }),
    isError('INVALID_INPUT'),
  );
  await assert.rejects(
    service.listPublic({ viewerId: null, tournamentId: ' ', limit: null, after: null }),
    isError('INVALID_INPUT'),
  );
  await assert.rejects(
    service.listPublic({ viewerId: null, tournamentId: MISSING, limit: null, after: null }),
    isError('TOURNAMENT_NOT_FOUND'),
  );
  assert.deepEqual(await service.listPublic({ viewerId: null, tournamentId: T2, limit: '100', after: null }), {
    items: [],
    nextCursor: null,
  });
});

test('HTTP adapter hides tasks from the public and trusts only the session principal', async (t) => {
  const { service } = await fixture(t);
  const routes = createActivityRoutes(service);
  const base = `/tournaments/${T1}/activities`;
  const organizer = { userId: 'organizer' };
  const author = { userId: 'author' };
  const body = { name: 'Домино', type: 'domino', actorId: 'author' };
  assert.equal((await routes({ method: 'POST', url: base, principal: null, body })).status, 401);
  assert.equal((await routes({ method: 'POST', url: base, principal: author, body })).status, 403);
  const created = await routes({ method: 'POST', url: base, principal: organizer, body });
  assert.equal(created.status, 201);
  const activity = created.body as { id: string; createdBy: string };
  assert.equal(activity.createdBy, 'organizer');
  const item = `${base}/${activity.id}`;
  const summary = await routes({ method: 'GET', url: item, principal: null });
  assert.deepEqual(Object.keys(summary.body as object).sort(), [
    'blankCodes',
    'id',
    'name',
    'status',
    'taskCodes',
    'type',
  ]);
  const list = await routes({ method: 'GET', url: `${base}?limit=1`, principal: null });
  assert.deepEqual(list.body, { items: [summary.body], nextCursor: null });
  assert.equal((await routes({ method: 'GET', url: `${item}/tasks`, principal: null })).status, 401);
  assert.equal((await routes({ method: 'GET', url: `${item}/tasks`, principal: { userId: 'jury' } })).status, 403);
  const write = { method: 'PUT', url: `${item}/tasks/6-6`, body: { ...content, expectedVersion: 1 } };
  assert.equal((await routes({ ...write, principal: organizer })).status, 403);
  const written = await routes({ ...write, principal: author });
  assert.deepEqual(written, { status: 200, body: { code: '6-6', ...content, version: 2 } });
  assert.equal((await routes({ ...write, principal: author })).status, 409);
  const swap = { first: '6-6', second: '0-0', firstVersion: 2, secondVersion: 1 };
  const swapped = await routes({ method: 'POST', url: `${item}/swap`, principal: author, body: swap });
  assert.equal(swapped.status, 200);
  const tasks = await routes({ method: 'GET', url: `${item}/tasks`, principal: organizer });
  const view = tasks.body as { tasks: ActivityTaskDto[] };
  assert.deepEqual(view.tasks[0], { code: '0-0', ...content, version: 2 });
});

test('HTTP adapter maps validation and domain errors and rethrows infrastructure failures', async (t) => {
  const { service } = await fixture(t);
  const routes = createActivityRoutes(service);
  const base = `/tournaments/${T1}/activities`;
  const author = { userId: 'author' };
  const organizer = { userId: 'organizer' };
  for (const body of [undefined, null, [], 'text', 42, {}, { name: 'X', type: 'maze' }]) {
    assert.equal((await routes({ method: 'POST', url: base, principal: organizer, body })).status, 400);
  }
  const { id } = (
    await routes({ method: 'POST', url: base, principal: organizer, body: { name: 'X', type: 'crosses' } })
  ).body as { id: string };
  const item = `${base}/${id}`;
  const statuses = async (method: string, url: string, body?: unknown) =>
    (await routes({ method, url, principal: author, body })).status;
  assert.equal(await statuses('PUT', `${item}/tasks/A1`, [1]), 400);
  assert.equal(await statuses('PUT', `${item}/tasks/F9`, { ...content, expectedVersion: 1 }), 404);
  assert.equal(await statuses('POST', `${item}/swap`, null), 400);
  assert.equal(await statuses('GET', `${base}/missing`), 404);
  assert.equal(await statuses('GET', `/tournaments/missing-tournament/activities`), 404);
  assert.equal(await statuses('GET', `${base}?limit=0`), 400);
  for (const url of ['/other', `${item}/swap/A1`, `${item}/unknown`, `${item}/tasks/A1/extra`]) {
    assert.equal(await statuses('GET', url), 404);
  }
  for (const url of [`/tournaments/%XX/activities`, `${base}/%XX`, `${item}/tasks/%XX`]) {
    assert.equal(await statuses('PUT', url, {}), 400);
    assert.equal(await statuses('GET', url), 400);
  }
  for (const [method, url] of [
    ['DELETE', base],
    ['PUT', base],
    ['POST', item],
    ['POST', `${item}/tasks`],
    ['POST', `${item}/tasks/A1`],
    ['GET', `${item}/tasks/A1`],
    ['GET', `${item}/swap`],
  ] as const) {
    assert.equal(await statuses(method, url), 405);
  }
  const fail: ActivityTransaction = {
    run: async () => {
      throw new Error('database unavailable');
    },
  };
  const broken = createActivityRoutes(new ActivityService(fail, runtime));
  await assert.rejects(broken({ method: 'GET', url: item, principal: null }), /database unavailable/);
  const badStaff: ActivityTransaction = {
    run: async () => {
      throw new StaffError('INVALID_INPUT', 'broken integration');
    },
  };
  await assert.rejects(
    createActivityRoutes(new ActivityService(badStaff, runtime))({
      method: 'GET',
      url: `${item}/tasks`,
      principal: author,
    }),
    /broken integration/,
  );
});

test('the public activity list checks the tournament without the locking status reader', async (t) => {
  const { database, create } = await fixture(t);
  await create('domino');
  const locking: string[] = [];
  const service = new ActivityService(
    new PostgresActivityStore(database, () => ({
      bank: demoTaskBank,
      tournaments: {
        status: async (id) => {
          locking.push(id);
          return 'draft';
        },
        visible: async (id) => id === T1,
      },
    })),
    runtime,
  );
  assert.equal(
    (await service.listPublic({ viewerId: null, tournamentId: T1, limit: null, after: null })).items.length,
    1,
  );
  await assert.rejects(
    service.listPublic({ viewerId: null, tournamentId: MISSING, limit: null, after: null }),
    isError('TOURNAMENT_NOT_FOUND'),
  );
  assert.deepEqual(locking, []);
});

test('a draft tournament and its activities are hidden from guests and shown to its organizer', async (t) => {
  const { service, create, tournaments, staff } = await fixture(t);
  const activity = await create('domino');
  await tournaments.set(T1, 'draft');
  await staff.add({ actorId: 'admin', tournamentId: T2, userId: 'jury', roles: ['organizer'] });
  const list = (viewerId: string | null) =>
    service.listPublic({ tournamentId: T1, limit: null, after: null, viewerId });
  const one = (viewerId: string | null) => service.getPublic({ tournamentId: T1, activityId: activity.id, viewerId });
  for (const viewerId of [null, 'author', 'jury', 'outsider']) {
    await assert.rejects(list(viewerId), isError('TOURNAMENT_NOT_FOUND'));
    await assert.rejects(one(viewerId), isError('TOURNAMENT_NOT_FOUND'));
  }
  for (const viewerId of ['organizer', 'admin']) {
    assert.equal((await list(viewerId)).items.length, 1);
    assert.equal((await one(viewerId)).id, activity.id);
  }
  await assert.rejects(list(' '), isError('INVALID_INPUT'));
  const routes = createActivityRoutes(service);
  const url = `/tournaments/${T1}/activities`;
  for (const target of [url, `${url}/${activity.id}`]) {
    assert.equal((await routes({ method: 'GET', url: target, principal: null })).status, 404);
    assert.equal((await routes({ method: 'GET', url: target, principal: { userId: 'author' } })).status, 404);
    assert.equal((await routes({ method: 'GET', url: target, principal: { userId: 'organizer' } })).status, 200);
  }
  await tournaments.set(T1, 'registration-opened');
  assert.equal((await list(null)).items.length, 1);
});

test('identifiers with a null byte get 400 and a task code with one is an unknown cell', async (t) => {
  const { service, create } = await fixture(t);
  const routes = createActivityRoutes(service);
  const activity = await create('crosses');
  const base = `/tournaments/${T1}/activities`;
  for (const url of [
    '/tournaments/%00/activities',
    `${base}/%00`,
    `${base}?after=%00`,
    `/tournaments/a%00b/activities/${activity.id}`,
  ]) {
    assert.equal((await routes({ method: 'GET', url, principal: null })).status, 400, url);
  }
  const author = { userId: 'author' };
  assert.equal((await routes({ method: 'GET', url: `${base}/%00/tasks`, principal: author })).status, 400);
  const write = { method: 'PUT', principal: author, body: { ...content, expectedVersion: 1 } };
  assert.equal((await routes({ ...write, url: `${base}/${activity.id}/tasks/A%001` })).status, 404);
  await assert.rejects(
    service.create({ actorId: 'organizer', tournamentId: 'a\0b', name: 'X', type: 'crosses' }),
    isError('INVALID_INPUT'),
  );
});

async function fillTasks(service: ActivityService, activityId: string, skip: readonly string[] = []) {
  const target = { actorId: 'author', tournamentId: T1, activityId };
  const view = await service.getWithTasks(target);
  for (const task of view.tasks) {
    if (skip.includes(task.code)) continue;
    await service.writeTask({ ...target, code: task.code, ...content, expectedVersion: task.version });
  }
}

test('author plans a draft activity only when every task has a statement and answer', async (t) => {
  const { service, create } = await fixture(t);
  const activity = await create('crosses');
  const target = { actorId: 'author', tournamentId: T1, activityId: activity.id };
  await fillTasks(service, activity.id, ['E5']);
  await assert.rejects(service.changeStatus({ ...target, status: 'planned' }), isError('TASKS_INCOMPLETE'));
  await service.writeTask({ ...target, code: 'E5', ...content, expectedVersion: 1 });
  for (const actorId of ['organizer', 'jury', 'representative', 'outsider']) {
    await assert.rejects(service.changeStatus({ ...target, actorId, status: 'planned' }), forbidden);
  }
  const planned = await service.changeStatus({ ...target, status: 'planned' });
  assert.deepEqual(planned, { id: activity.id, name: 'Бонусы', type: 'crosses', status: 'planned' });
  assert.equal((await service.getPublic({ ...target, viewerId: null })).status, 'planned');
  await assert.rejects(service.changeStatus({ ...target, status: 'planned' }), isError('INVALID_TRANSITION'));
});

test('tasks are frozen outside draft and editable again after the author returns the activity to draft', async (t) => {
  const { service, create } = await fixture(t);
  const activity = await create('bonuses');
  const target = { actorId: 'author', tournamentId: T1, activityId: activity.id };
  await fillTasks(service, activity.id);
  await service.changeStatus({ ...target, status: 'planned' });
  await assert.rejects(
    service.writeTask({ ...target, code: '3-1', ...content, expectedVersion: 2 }),
    isError('NOT_DRAFT'),
  );
  await assert.rejects(
    service.swapTasks({ ...target, first: '3-1', second: '3-2', firstVersion: 2, secondVersion: 2 }),
    isError('NOT_DRAFT'),
  );
  await assert.rejects(service.changeStatus({ ...target, actorId: 'organizer', status: 'draft' }), forbidden);
  assert.equal((await service.changeStatus({ ...target, status: 'draft' })).status, 'draft');
  const fixed = await service.writeTask({
    ...target,
    code: '3-1',
    statement: 'Исправлено',
    answer: '5',
    expectedVersion: 2,
  });
  assert.equal(fixed.version, 3);
});

test('organizer starts only a planned activity and only while the tournament is started', async (t) => {
  const { service, create, tournaments } = await fixture(t);
  const activity = await create('domino');
  const organizer = { actorId: 'organizer', tournamentId: T1, activityId: activity.id };
  const author = { ...organizer, actorId: 'author' };
  await tournaments.set(T1, 'started');
  await assert.rejects(service.changeStatus({ ...organizer, status: 'running' }), isError('INVALID_TRANSITION'));
  await fillTasks(service, activity.id);
  await service.changeStatus({ ...author, status: 'planned' });
  for (const status of ['draft', 'registration-opened', 'registration-closed', 'finished'] as const) {
    await tournaments.set(T1, status);
    await assert.rejects(service.changeStatus({ ...organizer, status: 'running' }), isError('TOURNAMENT_NOT_STARTED'));
  }
  await tournaments.delete(T1);
  await assert.rejects(service.changeStatus({ ...organizer, status: 'running' }), isError('TOURNAMENT_NOT_FOUND'));
  await tournaments.set(T1, 'started');
  for (const actorId of ['author', 'jury', 'outsider']) {
    await assert.rejects(service.changeStatus({ ...organizer, actorId, status: 'running' }), forbidden);
  }
  assert.equal((await service.changeStatus({ ...organizer, status: 'running' })).status, 'running');
});

test('a running activity cannot go back and its tasks stay frozen', async (t) => {
  const { service, create, tournaments } = await fixture(t);
  const activity = await create('bonuses');
  const organizer = { actorId: 'organizer', tournamentId: T1, activityId: activity.id };
  const author = { ...organizer, actorId: 'author' };
  await fillTasks(service, activity.id);
  await service.changeStatus({ ...author, status: 'planned' });
  await tournaments.set(T1, 'started');
  await service.changeStatus({ ...organizer, status: 'running' });
  for (const status of ['draft', 'planned']) {
    await assert.rejects(service.changeStatus({ ...author, status }), isError('INVALID_TRANSITION'));
  }
  await assert.rejects(service.changeStatus({ ...organizer, status: 'running' }), isError('INVALID_TRANSITION'));
  await assert.rejects(
    service.writeTask({ ...author, code: '5-8', ...content, expectedVersion: 2 }),
    isError('NOT_DRAFT'),
  );
  for (const status of ['Draft', '', null, 1]) {
    await assert.rejects(service.changeStatus({ ...organizer, status }), isError('INVALID_INPUT'));
  }
  await assert.rejects(
    service.changeStatus({ ...organizer, activityId: ' ', status: 'draft' }),
    isError('INVALID_INPUT'),
  );
  await assert.rejects(
    service.changeStatus({ ...author, activityId: 'missing', status: 'draft' }),
    isError('NOT_FOUND'),
  );
  assert.equal((await service.getPublic({ ...organizer, viewerId: null })).status, 'running');
});

test('a failed journal append rolls back the status change', async (t) => {
  const { store, service, create } = await fixture(t);
  const activity = await create('bonuses');
  await fillTasks(service, activity.id);
  const author = { actorId: 'author', tournamentId: T1, activityId: activity.id };
  const failing = new ActivityService(
    {
      run: (operation) =>
        store.run((context) =>
          operation({
            ...context,
            journal: Object.assign(Object.create(context.journal), {
              append: async () => {
                throw new Error('journal is down');
              },
            }),
          }),
        ),
    },
    runtime,
  );
  await assert.rejects(failing.changeStatus({ ...author, status: 'planned' }), /journal is down/);
  assert.equal(
    (await service.getPublic({ tournamentId: T1, activityId: activity.id, viewerId: null })).status,
    'draft',
  );
  assert.deepEqual(await service.journal({ ...author, limit: null, after: null }), { items: [], nextCursor: null });
  await service.writeTask({ ...author, code: '3-1', statement: 'Правка', answer: '1', expectedVersion: 2 });
});

test('every status transition is journaled with actor, time and both statuses', async (t) => {
  const { service, create, tournaments } = await fixture(t);
  const activity = await create('bonuses');
  const organizer = { actorId: 'organizer', tournamentId: T1, activityId: activity.id };
  const author = { ...organizer, actorId: 'author' };
  const page = (actor: typeof organizer, limit: string | null = null, after: string | null = null) =>
    service.journal({ ...actor, limit, after });
  assert.deepEqual(await page(author), { items: [], nextCursor: null });
  await fillTasks(service, activity.id);
  const started = Date.now();
  await service.changeStatus({ ...author, status: 'planned' });
  await service.changeStatus({ ...author, status: 'draft' });
  await assert.rejects(service.changeStatus({ ...organizer, status: 'running' }), isError('INVALID_TRANSITION'));
  await service.changeStatus({ ...author, actorId: 'second-author', status: 'planned' });
  await tournaments.set(T1, 'started');
  await service.changeStatus({ ...organizer, status: 'running' });
  const all = await page(organizer);
  assert.deepEqual(
    all.items.map(({ from, to, actorId }) => ({ from, to, actorId })),
    [
      { from: 'draft', to: 'planned', actorId: 'author' },
      { from: 'planned', to: 'draft', actorId: 'author' },
      { from: 'draft', to: 'planned', actorId: 'second-author' },
      { from: 'planned', to: 'running', actorId: 'organizer' },
    ],
  );
  assert.ok(all.items.every((item) => Date.parse(item.at) >= started - 1000 && Date.parse(item.at) <= Date.now()));
  assert.equal(all.nextCursor, null);
  const first = await page(author, '3');
  assert.deepEqual(first.items, all.items.slice(0, 3));
  assert.ok(first.nextCursor);
  assert.deepEqual(await page(author, '3', first.nextCursor), { items: all.items.slice(3), nextCursor: null });
  for (const actorId of ['jury', 'representative', 'outsider']) {
    await assert.rejects(page({ ...organizer, actorId }), forbidden);
  }
  for (const after of ['', 'x', '-1', '1'.repeat(19)]) {
    await assert.rejects(page(author, null, after), isError('INVALID_INPUT'));
  }
  await assert.rejects(page(author, '0'), isError('INVALID_INPUT'));
  await assert.rejects(page({ ...author, activityId: 'missing' }), isError('NOT_FOUND'));
});

test('an edit waits for planning that holds the activity and then finds the tasks frozen', async (t) => {
  const { database, store, service, create, other } = await fixture(t);
  const activity = await create('bonuses');
  const target = { actorId: 'author', tournamentId: T1, activityId: activity.id };
  await fillTasks(service, activity.id);
  const planning = paused(store, 'countIncompleteTasks');
  const planned = planning.service.changeStatus({ ...target, status: 'planned' });
  const plannedResult = Promise.allSettled([planned]);
  await planning.locked;
  const editing = other().writeTask({
    ...target,
    actorId: 'second-author',
    code: '3-1',
    ...content,
    expectedVersion: 2,
  });
  const editResult = Promise.allSettled([editing]);
  try {
    assert.equal(
      await waitForLock(database, '%FROM activities WHERE%FOR SHARE'),
      true,
      'edit must wait on the activity row locked by planning',
    );
  } finally {
    planning.release();
    await Promise.all([plannedResult, editResult]);
  }
  assert.equal((await planned).status, 'planned');
  await assert.rejects(editing, isError('NOT_DRAFT'));
  const view = await service.getWithTasks(target);
  assert.equal(view.tasks[0]!.version, 2);
});

test('storage rejects a status change from a stale status', async (t) => {
  const { store, service, create } = await fixture(t);
  const activity = await create('bonuses');
  const planned = Activity.restore({ ...activity, status: 'planned' });
  await assert.rejects(
    store.run(({ activities }) => activities.updateStatus(planned, 'planned')),
    isError('INVALID_TRANSITION'),
  );
  assert.equal(
    (await service.getPublic({ tournamentId: T1, activityId: activity.id, viewerId: null })).status,
    'draft',
  );
});

test('HTTP adapter changes status and reads the journal for the session principal', async (t) => {
  const { service, create, tournaments } = await fixture(t);
  const routes = createActivityRoutes(service);
  const activity = await create('crosses');
  const item = `/tournaments/${T1}/activities/${activity.id}`;
  const author = { userId: 'author' };
  const organizer = { userId: 'organizer' };
  const status = (principal: { userId: string } | null, body: unknown) =>
    routes({ method: 'POST', url: `${item}/status`, principal, body });
  assert.equal((await status(null, { status: 'planned' })).status, 401);
  assert.equal((await status(author, { status: 'planned' })).status, 409);
  assert.equal((await status(author, { status: 'archived' })).status, 400);
  assert.equal((await status(author, null)).status, 400);
  await fillTasks(service, activity.id);
  assert.deepEqual(await status(author, { status: 'planned', actorId: 'organizer' }), {
    status: 200,
    body: { id: activity.id, name: 'Бонусы', type: 'crosses', status: 'planned' },
  });
  const write = { method: 'PUT', url: `${item}/tasks/A1`, principal: author, body: { ...content, expectedVersion: 2 } };
  assert.equal((await routes(write)).status, 409);
  assert.equal((await status(organizer, { status: 'running' })).status, 409);
  await tournaments.set(T1, 'started');
  assert.equal((await status(author, { status: 'running' })).status, 403);
  assert.equal((await status(organizer, { status: 'running' })).status, 200);
  assert.equal((await status(author, { status: 'draft' })).status, 409);
  const journal = await routes({ method: 'GET', url: `${item}/journal?limit=1`, principal: organizer });
  const body = journal.body as { items: { from: string; to: string; actorId: string }[]; nextCursor: string };
  assert.deepEqual(
    body.items.map(({ from, to, actorId }) => ({ from, to, actorId })),
    [{ from: 'draft', to: 'planned', actorId: 'author' }],
  );
  const rest = await routes({ method: 'GET', url: `${item}/journal?after=${body.nextCursor}`, principal: author });
  assert.equal((rest.body as { items: unknown[] }).items.length, 1);
  assert.equal((await routes({ method: 'GET', url: `${item}/journal`, principal: null })).status, 401);
  assert.equal((await routes({ method: 'GET', url: `${item}/journal`, principal: { userId: 'jury' } })).status, 403);
  assert.equal((await routes({ method: 'POST', url: `${item}/journal`, principal: author })).status, 405);
  assert.equal((await routes({ method: 'GET', url: `${item}/status`, principal: author })).status, 405);
});

test('a tournament finish waits for an admitted activity launch and is refused while the activity runs', async (t) => {
  const { database, open, service, store, create, tournaments } = await fixture(t);
  const version = async () =>
    (
      await database.transaction((sql) =>
        sql.query<{ version: number }>('SELECT version FROM tournaments WHERE id = $1', [T1]),
      )
    ).rows[0]!.version;
  const planned = async () => {
    const activity = await create('domino');
    await fillTasks(service, activity.id);
    await service.changeStatus({ actorId: 'author', tournamentId: T1, activityId: activity.id, status: 'planned' });
    return { actorId: 'organizer', tournamentId: T1, activityId: activity.id, status: 'running' };
  };
  const first = await planned();
  const second = await planned();
  await tournaments.set(T1, 'started');
  const read = gate();
  const release = gate();
  const pausedLaunch = new ActivityService(
    {
      run: (operation) =>
        store.run((context) =>
          operation({
            ...context,
            tournaments: {
              status: async (id) => {
                const status = await context.tournaments.status(id);
                read.open();
                await release.opened;
                return status;
              },
              visible: context.tournaments.visible,
            },
          }),
        ),
    },
    runtime,
  );
  const launch = pausedLaunch.changeStatus(first);
  const launchResult = Promise.allSettled([launch]);
  await read.opened;
  const finishing = `finishing-${randomUUID()}`;
  const organizer = new TournamentService(
    new PostgresTournamentStore(open({ application_name: finishing }), tournamentActivities),
    runtime,
  );
  const finish = organizer.changeStatus({
    actorId: 'organizer',
    tournamentId: T1,
    status: 'finished',
    expectedVersion: await version(),
  });
  const finishResult = Promise.allSettled([finish]);
  try {
    assert.equal(await waitsForLock(database, finishing), true, 'finishing must wait for the admitted launch');
  } finally {
    release.open();
    await Promise.all([launchResult, finishResult]);
  }
  assert.equal((await launch).status, 'running');
  await assert.rejects(
    finish,
    (error: unknown) => error instanceof TournamentError && error.code === 'ACTIVITIES_RUNNING',
  );
  assert.equal(await database.transaction((sql) => readPostgresTournamentStatus(sql, T1)), 'started');
  await service.changeStatus({ ...first, status: 'finished' });
  const appended = gate();
  const hold = gate();
  const pausedFinish = new TournamentService(
    {
      run: (operation) =>
        new PostgresTournamentStore(database, tournamentActivities).run((context) =>
          operation({
            ...context,
            journal: {
              append: async (transition) => {
                await context.journal.append(transition);
                appended.open();
                await hold.opened;
              },
            },
          }),
        ),
    },
    runtime,
  );
  const secondFinish = pausedFinish.changeStatus({
    actorId: 'organizer',
    tournamentId: T1,
    status: 'finished',
    expectedVersion: await version(),
  });
  const secondFinishResult = Promise.allSettled([secondFinish]);
  await appended.opened;
  const launching = `launching-${randomUUID()}`;
  const late = new ActivityService(
    new PostgresActivityStore(open({ application_name: launching }), (sql) => ({
      bank: demoTaskBank,
      tournaments: {
        status: (id) => readPostgresTournamentStatus(sql, id),
        visible: (id, viewerId) => readPostgresTournamentVisible(sql, id, viewerId),
      },
    })),
    runtime,
  ).changeStatus(second);
  const lateResult = Promise.allSettled([late]);
  try {
    assert.equal(await waitsForLock(database, launching), true, 'a launch must wait for the finishing tournament');
  } finally {
    hold.open();
    await Promise.all([secondFinishResult, lateResult]);
  }
  assert.equal((await secondFinish).status, 'finished');
  await assert.rejects(late, isError('TOURNAMENT_NOT_STARTED'));
});

async function runningActivity(
  service: ActivityService,
  create: (type?: string) => Promise<{ id: string }>,
  tournaments: { set: (id: string, status: TournamentStatus) => Promise<unknown> },
  type = 'bonuses',
) {
  const activity = await create(type);
  await fillTasks(service, activity.id);
  await service.changeStatus({ actorId: 'author', tournamentId: T1, activityId: activity.id, status: 'planned' });
  await tournaments.set(T1, 'started');
  await service.changeStatus({ actorId: 'organizer', tournamentId: T1, activityId: activity.id, status: 'running' });
  return activity;
}

test('organizer finishes only a running activity, finished is final and journaled', async (t) => {
  const { service, create, tournaments } = await fixture(t);
  const draft = await create('domino');
  const organizer = { actorId: 'organizer', tournamentId: T1, activityId: draft.id };
  await assert.rejects(service.changeStatus({ ...organizer, status: 'finished' }), isError('INVALID_TRANSITION'));
  await fillTasks(service, draft.id);
  await service.changeStatus({ ...organizer, actorId: 'author', status: 'planned' });
  await tournaments.set(T1, 'started');
  await assert.rejects(service.changeStatus({ ...organizer, status: 'finished' }), isError('INVALID_TRANSITION'));
  const activity = await runningActivity(service, create, tournaments, 'domino');
  const target = { ...organizer, activityId: activity.id };
  await assert.rejects(service.changeStatus({ ...target, actorId: 'author', status: 'finished' }), forbidden);
  await tournaments.set(T1, 'finished');
  assert.equal((await service.changeStatus({ ...target, status: 'finished' })).status, 'finished');
  for (const status of ['running', 'finished']) {
    await assert.rejects(service.changeStatus({ ...target, status }), isError('INVALID_TRANSITION'));
  }
  await assert.rejects(
    service.changeStatus({ ...target, actorId: 'author', status: 'draft' }),
    isError('INVALID_TRANSITION'),
  );
  const journal = await service.journal({ ...target, limit: null, after: null });
  assert.deepEqual(journal.items.at(-1) && { from: journal.items.at(-1)!.from, to: journal.items.at(-1)!.to }, {
    from: 'running',
    to: 'finished',
  });
});

test('author sets the bonus set of a bonuses activity only while it is a draft', async (t) => {
  const { database, service, create, tournaments } = await fixture(t);
  const activity = await create('bonuses');
  assert.deepEqual(activity.bonuses, DEFAULT_BONUSES);
  const target = { actorId: 'author', tournamentId: T1, activityId: activity.id };
  const bonuses = [
    { operation: 'add', value: 1, count: 3 },
    { operation: 'multiply', value: 2, count: 1 },
  ];
  await assert.rejects(service.setBonuses({ ...target, actorId: 'organizer', bonuses }), forbidden);
  for (const invalid of [[], [{ operation: 'add', value: 0, count: 1 }], [bonuses[0], bonuses[0]], 'x', null]) {
    await assert.rejects(service.setBonuses({ ...target, bonuses: invalid }), isError('INVALID_INPUT'));
  }
  const changed = await service.setBonuses({ ...target, bonuses: [{ ...bonuses[0], extra: true }, bonuses[1]] });
  assert.deepEqual(changed.bonuses, bonuses);
  assert.equal(changed.tasks.length, 24);
  assert.deepEqual((await service.getWithTasks(target)).bonuses, bonuses);
  const card = await service.getPublic({ ...target, viewerId: null });
  assert.deepEqual(card.blankCodes, ['+1/1', '+1/2', '+1/3', 'x2/1']);
  const domino = await create('domino');
  assert.equal(domino.bonuses, null);
  await assert.rejects(service.setBonuses({ ...target, activityId: domino.id, bonuses }), isError('INVALID_INPUT'));
  await assert.rejects(service.setBonuses({ ...target, activityId: 'missing', bonuses }), isError('NOT_FOUND'));
  await assert.rejects(service.setBonuses({ ...target, activityId: ' ', bonuses }), isError('INVALID_INPUT'));
  const running = await runningActivity(service, create, tournaments);
  await assert.rejects(service.setBonuses({ ...target, activityId: running.id, bonuses }), isError('NOT_DRAFT'));
  await assert.rejects(
    database.transaction((sql) => sql.query(`UPDATE activities SET bonuses = '{}' WHERE id = $1`, [activity.id])),
    (error: unknown) => (error as { code?: string }).code === '23514',
  );
  await assert.rejects(
    database.transaction((sql) => sql.query(`UPDATE activities SET bonuses = '[]' WHERE id = $1`, [domino.id])),
    (error: unknown) => (error as { code?: string }).code === '23514',
  );
});

test('HTTP adapter sets bonuses for an author', async (t) => {
  const { service, create } = await fixture(t);
  const routes = createActivityRoutes(service);
  const activity = await create('bonuses');
  const url = `/tournaments/${T1}/activities/${activity.id}/bonuses`;
  const bonuses = [{ operation: 'add', value: 5, count: 2 }];
  const put = (principal: { userId: string } | null, body: unknown) => routes({ method: 'PUT', url, principal, body });
  assert.equal((await put(null, { bonuses })).status, 401);
  assert.equal((await put({ userId: 'organizer' }, { bonuses })).status, 403);
  assert.equal((await put({ userId: 'author' }, { bonuses: [] })).status, 400);
  assert.equal((await put({ userId: 'author' }, null)).status, 400);
  const saved = await put({ userId: 'author' }, { bonuses });
  assert.equal(saved.status, 200);
  assert.deepEqual((saved.body as { bonuses: unknown }).bonuses, bonuses);
  assert.equal((await routes({ method: 'GET', url, principal: { userId: 'author' } })).status, 405);
});
