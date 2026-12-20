import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import type { ReviewNextResponse, ReviewPage } from '@sapientum/contracts/reviews';
import type { PostgresDatabase } from '../src/infrastructure/postgres.js';
import { AppointFirstAdministrator, PostgresStaffStore, StaffError, StaffService } from '../src/modules/staff/index.js';
import {
  ActivityService,
  PostgresActivityReviewTasks,
  PostgresActivityStore,
} from '../src/modules/activities/index.js';
import { readPostgresTournamentStatus, readPostgresTournamentVisible } from '../src/modules/tournaments/index.js';
import {
  PostgresReviewQueue,
  PostgresReviewStore,
  PostgresReviewVerdicts,
  ReviewError,
  ReviewService,
  createReviewRoutes,
} from '../src/modules/reviews/index.js';
import type {
  ReviewDependencyFactory,
  ReviewSheet,
  ReviewTask,
  ReviewTransaction,
} from '../src/modules/reviews/index.js';
import type { ReviewRepository } from '../src/modules/reviews/application/ports.js';
import { ReviewItem } from '../src/modules/reviews/domain/review-item.js';
import { testSchema } from './database.js';

const migrations = [
  '001-staff.sql',
  '005-tournaments.sql',
  '007-activities.sql',
  '008-activity-status.sql',
  '011-review-queue.sql',
  '012-activity-finish-bonuses.sql',
  '015-labyrinth.sql',
  '017-task-bank.sql',
].map((name) => readFileSync(new URL(`../../migrations/${name}`, import.meta.url), 'utf8'));
const users = ['admin', 'org', 'j1', 'j2', 'j3', 'j4', 'author'];
const accounts = { exists: async (id: string) => users.includes(id) };
const activities: Record<string, { activityName: string; activityType: string }> = {
  'bonuses-1': { activityName: 'Бонусы', activityType: 'bonuses' },
  'domino-1': { activityName: 'Домино', activityType: 'domino' },
};
const isError = (code: ReviewError['code']) => (error: unknown) => error instanceof ReviewError && error.code === code;
const forbidden = (error: unknown) => error instanceof StaffError && error.code === 'FORBIDDEN';
const start = Date.parse('2026-11-14T10:00:00.000Z');
const T1 = `reviews-${randomUUID()}`;
const T2 = `reviews-${randomUUID()}`;
const MINUTE = 60_000;

function sheet(n: number, overrides: Partial<ReviewSheet> = {}): ReviewSheet {
  return {
    sheetId: `s${String(n).padStart(3, '0')}`,
    tournamentId: T1,
    activityId: 'bonuses-1',
    teamId: 'team-1',
    blankCode: `B${n}`,
    taskCode: `T${n}`,
    photoId: `photo-${n}`,
    submittedAt: new Date(start + n * 1000).toISOString(),
    ...overrides,
  };
}

const enqueue = (database: PostgresDatabase, ...sheets: ReviewSheet[]) =>
  database.transaction(async (sql) => {
    for (const item of sheets) await new PostgresReviewQueue(sql).enqueue(item);
  });

async function fixture(t: TestContext) {
  const { database, open } = await testSchema(t, ...migrations);
  const clock = { at: start + 60 * MINUTE };
  const runtime = { newId: randomUUID, now: () => new Date(clock.at).toISOString() };
  const neighbours = {
    failing: null as 'tasks' | 'photos' | null,
    task: null as ReviewTask | null,
    emptyTasks: [] as string[],
  };
  const dependencies: ReviewDependencyFactory = () => ({
    tasks: {
      readTask: async (tournamentId, activityId, taskCode) => {
        if (neighbours.failing === 'tasks') throw new Error('activities unavailable');
        if (neighbours.task) return neighbours.task;
        const activity = activities[activityId];
        return activity && tournamentId === T1
          ? { ...activity, statement: `Условие ${taskCode} из ${activityId}`, answer: `Ответ ${taskCode}` }
          : null;
      },
      filledTasks: async (tournamentId, activityIds) =>
        tournamentId === T1
          ? activityIds
              .filter((activityId) => activities[activityId])
              .flatMap((activityId) => Array.from({ length: 200 }, (_, i) => ({ activityId, taskCode: `T${i}` })))
              .filter((task) => !neighbours.emptyTasks.includes(task.taskCode))
          : [],
    },
    photos: {
      issuePhotoReadLink: async (photoId) => {
        if (neighbours.failing === 'photos') throw new Error('photo link unavailable');
        return `https://photos.test/${photoId}?sig=short`;
      },
    },
    scoring: { sheetChecked: async () => {} },
  });
  const staffStore = new PostgresStaffStore(database);
  const staff = new StaffService(staffStore, accounts, runtime);
  const members: Record<string, string> = {};
  for (const tournamentId of [T1, T2]) {
    await new AppointFirstAdministrator(staffStore, accounts, runtime).execute({
      tournamentId,
      userId: 'admin',
      actorId: 'owner',
    });
  }
  const add = async (tournamentId: string, userId: string, roles: string[]) => {
    members[`${tournamentId}/${userId}`] = (await staff.add({ actorId: 'admin', tournamentId, userId, roles })).id;
  };
  for (const jury of ['j1', 'j2', 'j3', 'j4']) await add(T1, jury, ['jury']);
  await add(T1, 'org', ['organizer']);
  await add(T1, 'author', ['author', 'representative']);
  await add(T2, 'j2', ['jury']);
  const storeOn = (db: PostgresDatabase) => new PostgresReviewStore(db, dependencies);
  const store = storeOn(database);
  const service = new ReviewService(store, runtime);
  const serviceOn = (transaction: ReviewTransaction) => new ReviewService(transaction, runtime);
  const fresh = () => serviceOn(storeOn(open()));
  return {
    database,
    open,
    clock,
    runtime,
    neighbours,
    staff,
    members,
    store,
    storeOn,
    service,
    serviceOn,
    fresh,
    routes: createReviewRoutes(service),
  };
}

type Filter = { activityId?: unknown; teamIds?: unknown; taskCodes?: unknown };
const next = (service: ReviewService, actorId: string, filter: Filter = {}) =>
  service.next({
    actorId,
    tournamentId: T1,
    activityId: filter.activityId,
    teamIds: filter.teamIds,
    taskCodes: filter.taskCodes,
  });
const verdict = (
  service: ReviewService,
  actorId: string,
  sheetId: string,
  value: unknown,
  tournamentId = T1,
  filter: Filter = {},
) =>
  service.checkAndTakeNext({
    actorId,
    tournamentId,
    sheetId,
    verdict: value,
    activityId: filter.activityId,
    teamIds: filter.teamIds,
    taskCodes: filter.taskCodes,
  });
const finish = (service: ReviewService, actorId: string, sheetId: string, value: unknown) =>
  verdict(service, actorId, sheetId, value, T1, { teamIds: ['nobody'] });
const sheetOf = (response: ReviewNextResponse) => response.card?.sheetId ?? null;
const page = (actorId = 'org', limit: string | null = null, after: string | null = null) => ({
  actorId,
  tournamentId: T1,
  limit,
  after,
});
const row = async (database: PostgresDatabase, sheetId: string) =>
  (
    await database.transaction((sql) =>
      sql.query<{ reviewer_id: string | null; verdict: string | null }>(
        'SELECT reviewer_id, verdict FROM review_items WHERE sheet_id = $1',
        [sheetId],
      ),
    )
  ).rows[0]!;

function gate() {
  let reached!: () => void;
  let release!: () => void;
  const arrived = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { arrived, release, hold: async () => (reached(), opened) };
}

function pauseAfter(
  transaction: ReviewTransaction,
  method: 'leaseNext' | 'lock' | 'lockReviewer',
  hold: () => Promise<void>,
): ReviewTransaction {
  return {
    run: (operation) =>
      transaction.run((context) => {
        const original = context.reviews[method].bind(context.reviews) as (...args: unknown[]) => Promise<unknown>;
        const reviews = Object.assign(Object.create(context.reviews) as ReviewRepository, {
          [method]: async (...args: unknown[]) => {
            const result = await original(...args);
            await hold();
            return result;
          },
        });
        return operation({ ...context, reviews });
      }),
  };
}

async function waitsOnReviewer(database: PostgresDatabase, reviewerId: string, settled: () => boolean) {
  for (let attempt = 0; attempt < 300 && !settled(); attempt++) {
    const waiting = await database.transaction(async (sql) => {
      const { rows } = await sql.query<{ waiting: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
         AND classid = hashtext('reviews')::oid AND objid = hashtext($1)::oid) AS waiting`,
        [`${T1}/${reviewerId}`],
      );
      return rows[0]!.waiting;
    });
    if (waiting) return true;
    await delay(10);
  }
  return false;
}

function settledFlag<T>(promise: Promise<T>) {
  const state = { done: false };
  const result = Promise.allSettled([promise]).then((settled) => {
    state.done = true;
    return settled[0];
  });
  return { state, result };
}

test('jury gets the oldest sheet as a blind card, and a verdict brings the next one', async (t) => {
  const { database, open, service, storeOn, runtime, clock } = await fixture(t);
  await enqueue(database, sheet(2), sheet(1));
  const first = await next(service, 'j1');
  assert.deepEqual(first.card, {
    sheetId: 's001',
    activityId: 'bonuses-1',
    activityName: 'Бонусы',
    activityType: 'bonuses',
    blankCode: 'B1',
    taskCode: 'T1',
    statement: 'Условие T1 из bonuses-1',
    answer: 'Ответ T1',
    photoUrl: 'https://photos.test/photo-1?sig=short',
    leaseExpiresAt: new Date(clock.at + 5 * MINUTE).toISOString(),
  });
  assert.equal(sheetOf(await verdict(service, 'j1', 's001', 'correct')), 's002');
  const restarted = new ReviewService(storeOn(open()), runtime);
  assert.deepEqual(await verdict(restarted, 'j1', 's002', 'wrong'), { card: null });
  assert.deepEqual(await next(service, 'j1'), { card: null });
  const results = await database.transaction((sql) =>
    new PostgresReviewVerdicts(sql).forTeam({ tournamentId: T1, activityId: 'bonuses-1', teamId: 'team-1' }),
  );
  assert.deepEqual(results, [
    { sheetId: 's001', blankCode: 'B1', taskCode: 'T1', verdict: 'correct' },
    { sheetId: 's002', blankCode: 'B2', taskCode: 'T2', verdict: 'wrong' },
  ]);
});

test('enqueue is idempotent, validated and part of the intake transaction', async (t) => {
  const { database, service } = await fixture(t);
  await enqueue(database, sheet(1), sheet(1), sheet(2, { activityId: 'domino-1' }), sheet(3, { teamId: 'team-2' }));
  await enqueue(database, sheet(1, { blankCode: 'changed' }));
  await assert.rejects(
    database.transaction(async (sql) => {
      await new PostgresReviewQueue(sql).enqueue(sheet(4));
      throw new Error('intake failed after enqueue');
    }),
    /intake failed/,
  );
  const read = (teamId: string, activityId = 'bonuses-1', limit?: number) =>
    database.transaction((sql) =>
      new PostgresReviewVerdicts(sql).forTeam({
        tournamentId: T1,
        activityId,
        teamId,
        ...(limit === undefined ? {} : { limit }),
      }),
    );
  assert.deepEqual(await read('team-1'), [{ sheetId: 's001', blankCode: 'B1', taskCode: 'T1', verdict: null }]);
  assert.equal((await read('team-1', 'domino-1')).length, 1);
  assert.equal((await read('team-2')).length, 1);
  assert.deepEqual(await read('team-3'), []);
  for (const field of [
    'sheetId',
    'tournamentId',
    'activityId',
    'teamId',
    'blankCode',
    'taskCode',
    'photoId',
  ] as const) {
    for (const value of ['', ' ', 'x'.repeat(201), 42]) {
      await assert.rejects(enqueue(database, sheet(5, { [field]: value })), isError('INVALID_INPUT'));
    }
  }
  for (const value of ['not a date', 42]) {
    await assert.rejects(enqueue(database, sheet(5, { submittedAt: value as string })), isError('INVALID_INPUT'));
  }
  await assert.rejects(read('team-1', ''), isError('INVALID_INPUT'));
  await enqueue(database, sheet(6, { submittedAt: '2026-11-14T13:00:06+03:00' }));
  const order = [];
  for (
    let card = await next(service, 'j1');
    card.card;
    card = await verdict(service, 'j1', card.card.sheetId, 'wrong')
  ) {
    order.push(card.card.sheetId);
  }
  assert.deepEqual(order, ['s001', 's002', 's003', 's006']);
  await enqueue(database, ...Array.from({ length: 201 }, (_, i) => sheet(300 + i, { teamId: 'team-big' })));
  assert.equal((await read('team-big')).length, 200);
  assert.deepEqual(
    (await read('team-big', 'bonuses-1', 2)).map((item) => item.sheetId),
    ['s300', 's301'],
  );
  for (const limit of [0, 201, 1.5])
    await assert.rejects(read('team-big', 'bonuses-1', limit), isError('INVALID_INPUT'));
});

test('filters split the queue by activity, teams and task codes and are bounded', async (t) => {
  const { database, service } = await fixture(t);
  await enqueue(
    database,
    sheet(1, { teamId: 'team-1', taskCode: 'A' }),
    sheet(2, { teamId: 'team-2', taskCode: 'A' }),
    sheet(3, { teamId: 'team-2', taskCode: 'B' }),
    sheet(4, { teamId: 'team-3', taskCode: 'C' }),
  );
  assert.equal(sheetOf(await next(service, 'j1', { teamIds: ['team-2', 'team-2'], taskCodes: ['B'] })), 's003');
  assert.equal(sheetOf(await next(service, 'j2', { teamIds: ['team-2'] })), 's002');
  assert.equal(sheetOf(await next(service, 'j3', { taskCodes: ['C', 'missing'] })), 's004');
  assert.deepEqual(await next(service, 'j4', { teamIds: ['team-9'] }), { card: null });
  assert.equal(sheetOf(await next(service, 'j4', { teamIds: null, taskCodes: [] })), 's001');
  const invalid = [
    { teamIds: 'team-1' },
    { teamIds: {} },
    { teamIds: [''] },
    { teamIds: [42] },
    { taskCodes: ['x'.repeat(201)] },
    { teamIds: Array.from({ length: 201 }, (_, i) => `team-${i}`) },
    { taskCodes: Array.from({ length: 101 }, (_, i) => `T${i}`) },
    { activityId: '' },
    { activityId: 42 },
  ];
  for (const filter of invalid) await assert.rejects(next(service, 'j1', filter), isError('INVALID_INPUT'));
  await enqueue(database, sheet(5, { teamId: 'team-1', taskCode: 'A' }));
  assert.deepEqual(await finish(service, 'j1', 's003', 'correct'), { card: null });
  const largest = {
    teamIds: Array.from({ length: 200 }, (_, i) => `team-${i}`),
    taskCodes: ['A', ...Array.from({ length: 99 }, (_, i) => `T${i}`)],
  };
  assert.equal(sheetOf(await next(service, 'j1', largest)), 's005');
  await enqueue(
    database,
    sheet(10, { activityId: 'bonuses-1', taskCode: '4-2' }),
    sheet(11, { activityId: 'domino-1', taskCode: '4-2' }),
  );
  const domino = await finish(service, 'j1', 's005', 'wrong').then(() =>
    next(service, 'j1', { activityId: 'domino-1', taskCodes: ['4-2'] }),
  );
  assert.equal(domino.card?.sheetId, 's011');
  assert.equal(domino.card?.activityType, 'domino');
  assert.equal(domino.card?.activityName, 'Домино');
  const bonuses = await finish(service, 'j1', 's011', 'correct').then(() =>
    next(service, 'j1', { activityId: 'bonuses-1', taskCodes: ['4-2'] }),
  );
  assert.equal(bonuses.card?.sheetId, 's010');
  assert.equal(bonuses.card?.activityType, 'bonuses');
  await finish(service, 'j1', 's010', 'correct');
  assert.deepEqual(await next(service, 'j1', { activityId: 'domino-1', taskCodes: ['4-2'] }), { card: null });
});

test('a reviewer holds one sheet: repeated and concurrent requests return the same lease', async (t) => {
  const { database, service, store, serviceOn, fresh } = await fixture(t);
  await enqueue(database, sheet(1), sheet(2), sheet(3));
  assert.equal(sheetOf(await next(service, 'j1')), 's001');
  assert.equal(sheetOf(await next(service, 'j1', { teamIds: ['other-team'] })), 's001');
  const paused = gate();
  const first = settledFlag(next(serviceOn(pauseAfter(store, 'leaseNext', paused.hold)), 'j2'));
  await paused.arrived;
  const second = settledFlag(next(fresh(), 'j2'));
  let waited = false;
  try {
    waited = await waitsOnReviewer(database, 'j2', () => second.state.done);
  } finally {
    paused.release();
    await Promise.all([first.result, second.result]);
  }
  assert.equal(waited, true, 'the second request of the same reviewer must wait for the first one');
  const [a, b] = [await first.result, await second.result];
  assert.ok(a.status === 'fulfilled' && b.status === 'fulfilled');
  assert.equal(sheetOf(a.value), 's002');
  assert.equal(sheetOf(b.value), 's002');
  assert.equal(sheetOf(await next(service, 'j3')), 's003');
});

test('two reviewers never receive the same sheet at the same time', async (t) => {
  for (const sheets of [1, 2]) {
    const { database, store, serviceOn, fresh } = await fixture(t);
    await enqueue(database, ...Array.from({ length: sheets }, (_, i) => sheet(i + 1)));
    const paused = gate();
    const first = settledFlag(next(serviceOn(pauseAfter(store, 'leaseNext', paused.hold)), 'j1'));
    await paused.arrived;
    const second = settledFlag(next(fresh(), 'j2'));
    let waited = false;
    try {
      for (let attempt = 0; attempt < 300 && !second.state.done && !waited; attempt++) {
        waited = await database.transaction(async (sql) => {
          const { rows } = await sql.query<{ waiting: boolean }>(
            `SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock'
             AND query LIKE '%review_items%' AND pid <> pg_backend_pid()) AS waiting`,
          );
          return rows[0]!.waiting;
        });
        if (!waited) await delay(10);
      }
    } finally {
      paused.release();
      await Promise.all([first.result, second.result]);
    }
    assert.equal(waited, false, 'the second reviewer must skip the locked sheet instead of waiting for it');
    assert.equal(second.state.done, true);
    const [a, b] = [await first.result, await second.result];
    assert.ok(a.status === 'fulfilled' && b.status === 'fulfilled');
    assert.equal(sheetOf(a.value), 's001');
    assert.equal(sheetOf(b.value), sheets === 1 ? null : 's002');
  }
});

test('four reviewers drain a shared queue and every sheet is checked exactly once', async (t) => {
  const { database, open, storeOn, serviceOn } = await fixture(t);
  const total = 60;
  await enqueue(
    database,
    ...Array.from({ length: total }, (_, i) => sheet(i + 1, { teamId: `team-${i % 5}`, taskCode: `T${i % 7}` })),
  );
  const seen: string[] = [];
  const drain = async (reviewer: string) => {
    const service = serviceOn(storeOn(open({ max: 1 })));
    for (let response = await next(service, reviewer); response.card;) {
      seen.push(response.card.sheetId);
      response = await verdict(service, reviewer, response.card.sheetId, 'correct');
    }
  };
  await Promise.all(['j1', 'j2', 'j3', 'j4'].map(drain));
  assert.equal(seen.length, total);
  assert.equal(new Set(seen).size, total);
  const { rows } = await database.transaction((sql) =>
    sql.query<{ count: string }>("SELECT count(*) FROM review_items WHERE verdict = 'correct'"),
  );
  assert.equal(rows[0]!.count, String(total));
});

test('an expired lease returns the sheet to the queue and the late verdict is rejected', async (t) => {
  const { database, service, clock } = await fixture(t);
  await enqueue(database, sheet(1));
  assert.equal(sheetOf(await next(service, 'j1')), 's001');
  assert.deepEqual(await next(service, 'j2'), { card: null });
  clock.at += 5 * MINUTE - 1;
  assert.deepEqual(await next(service, 'j2'), { card: null });
  clock.at += 1;
  assert.equal(sheetOf(await next(service, 'j2')), 's001');
  await assert.rejects(verdict(service, 'j1', 's001', 'correct'), isError('LEASE_NOT_HELD'));
  clock.at += 5 * MINUTE;
  await assert.rejects(verdict(service, 'j2', 's001', 'correct'), isError('LEASE_EXPIRED'));
  assert.equal(sheetOf(await next(service, 'j1')), 's001');
  assert.equal(sheetOf(await verdict(service, 'j1', 's001', 'wrong')), null);
});

test('a repeated identical verdict is accepted and returns the next card', async (t) => {
  const { database, service, clock } = await fixture(t);
  await enqueue(database, sheet(1), sheet(2));
  assert.equal(sheetOf(await next(service, 'j1')), 's001');
  assert.equal(sheetOf(await verdict(service, 'j1', 's001', 'wrong')), 's002');
  clock.at += MINUTE;
  assert.equal(sheetOf(await verdict(service, 'j1', 's001', 'wrong')), 's002');
  await assert.rejects(verdict(service, 'j1', 's001', 'correct'), isError('ALREADY_CHECKED'));
  await assert.rejects(verdict(service, 'j2', 's001', 'wrong'), isError('ALREADY_CHECKED'));
  const checked = await service.checked(page());
  assert.deepEqual(
    checked.items.map((item) => [item.sheetId, item.verdict, item.checkedAt]),
    [['s001', 'wrong', new Date(start + 60 * MINUTE).toISOString()]],
  );
});

test('only the jury of this tournament checks, only its organizer revokes and reads the summary', async (t) => {
  const { database, service, staff, members } = await fixture(t);
  await enqueue(database, sheet(1), sheet(2, { tournamentId: T2 }));
  for (const actorId of ['org', 'admin', 'author', 'stranger']) {
    await assert.rejects(next(service, actorId), forbidden);
  }
  await assert.rejects(
    service.next({ actorId: 'j2', tournamentId: T2, activityId: null, teamIds: [], taskCodes: [] }),
    isError('TASK_UNAVAILABLE'),
  );
  assert.equal(sheetOf(await next(service, 'j1')), 's001');
  await assert.rejects(verdict(service, 'j1', 's002', 'correct', T2), forbidden);
  await assert.rejects(verdict(service, 'j1', 's002', 'correct'), isError('NOT_FOUND'));
  const revoke = { tournamentId: T1, sheetId: 's001', reviewerId: 'j1' };
  for (const actorId of ['j1', 'author']) {
    await assert.rejects(service.revoke({ ...revoke, actorId }), forbidden);
    await assert.rejects(service.checked(page(actorId)), forbidden);
    await assert.rejects(service.held(page(actorId)), forbidden);
  }
  await assert.rejects(service.revoke({ ...revoke, tournamentId: T2, actorId: 'org' }), forbidden);
  await staff.exclude({ actorId: 'admin', tournamentId: T1, memberId: members[`${T1}/j1`]!, expectedVersion: 1 });
  await assert.rejects(verdict(service, 'j1', 's001', 'correct'), forbidden);
  await assert.rejects(next(service, 'j1'), forbidden);
  for (const value of ['', ' ', 'x'.repeat(201)]) {
    await assert.rejects(next(service, value), isError('INVALID_INPUT'));
    await assert.rejects(
      service.next({ actorId: 'j2', tournamentId: value, activityId: null, teamIds: [], taskCodes: [] }),
      isError('INVALID_INPUT'),
    );
    await assert.rejects(verdict(service, 'j2', value, 'correct'), isError('INVALID_INPUT'));
  }
});

test('the organizer takes a sheet away and it never returns to that reviewer', async (t) => {
  const { database, service, clock } = await fixture(t);
  await enqueue(database, sheet(1), sheet(2));
  assert.equal(sheetOf(await next(service, 'j1')), 's001');
  await assert.rejects(
    service.revoke({ actorId: 'org', tournamentId: T1, sheetId: 's001', reviewerId: 'j2' }),
    isError('HOLDER_CHANGED'),
  );
  const revocation = await service.revoke({ actorId: 'org', tournamentId: T1, sheetId: 's001', reviewerId: 'j1' });
  assert.deepEqual(revocation, {
    sheetId: 's001',
    reviewerId: 'j1',
    revokedBy: 'org',
    revokedAt: new Date(clock.at).toISOString(),
  });
  assert.equal((await row(database, 's001')).reviewer_id, null);
  await assert.rejects(verdict(service, 'j1', 's001', 'correct'), isError('LEASE_NOT_HELD'));
  await assert.rejects(
    service.revoke({ actorId: 'org', tournamentId: T1, sheetId: 's001', reviewerId: 'j1' }),
    isError('HOLDER_CHANGED'),
  );
  assert.equal(sheetOf(await next(service, 'j1')), 's002');
  assert.equal(sheetOf(await verdict(service, 'j1', 's002', 'correct')), null);
  clock.at += 60 * MINUTE;
  assert.deepEqual(await next(service, 'j1'), { card: null });
  assert.equal(sheetOf(await next(service, 'j2')), 's001');
  clock.at += 5 * MINUTE;
  await service.revoke({ actorId: 'org', tournamentId: T1, sheetId: 's001', reviewerId: 'j2' });
  assert.equal(sheetOf(await next(service, 'j3')), 's001');
  await verdict(service, 'j3', 's001', 'wrong');
  await assert.rejects(
    service.revoke({ actorId: 'org', tournamentId: T1, sheetId: 's001', reviewerId: 'j3' }),
    isError('ALREADY_CHECKED'),
  );
  await assert.rejects(
    service.revoke({ actorId: 'org', tournamentId: T1, sheetId: 'missing', reviewerId: 'j3' }),
    isError('NOT_FOUND'),
  );
  await assert.rejects(
    service.revoke({ actorId: 'org', tournamentId: T1, sheetId: 's001', reviewerId: '' }),
    isError('INVALID_INPUT'),
  );
});

test('a revocation and the next request of the same reviewer are serialized by the reviewer lock', async (t) => {
  const { database, service, store, serviceOn, fresh, clock } = await fixture(t);
  await enqueue(database, sheet(1));
  assert.equal(sheetOf(await next(service, 'j1')), 's001');
  clock.at += 5 * MINUTE;
  const paused = gate();
  const revoke = settledFlag(
    serviceOn(pauseAfter(store, 'lock', paused.hold)).revoke({
      actorId: 'org',
      tournamentId: T1,
      sheetId: 's001',
      reviewerId: 'j1',
    }),
  );
  await paused.arrived;
  const request = settledFlag(next(fresh(), 'j1'));
  let waited = false;
  try {
    waited = await waitsOnReviewer(database, 'j1', () => request.state.done);
  } finally {
    paused.release();
    await Promise.all([revoke.result, request.result]);
  }
  assert.equal(waited, true, 'the reviewer must wait until the revocation commits');
  const [revoked, leased] = [await revoke.result, await request.result];
  assert.equal(revoked.status, 'fulfilled');
  assert.ok(leased.status === 'fulfilled');
  assert.deepEqual(leased.value, { card: null });
  assert.equal((await row(database, 's001')).reviewer_id, null);
});

test('opposite revoke and verdict on one sheet finish without a deadlock', async (t) => {
  const { database, service, store, serviceOn, fresh } = await fixture(t);
  await enqueue(database, sheet(1));
  assert.equal(sheetOf(await next(service, 'j1')), 's001');
  const paused = gate();
  const judged = settledFlag(verdict(serviceOn(pauseAfter(store, 'lock', paused.hold)), 'j1', 's001', 'correct'));
  await paused.arrived;
  const revoke = settledFlag(fresh().revoke({ actorId: 'org', tournamentId: T1, sheetId: 's001', reviewerId: 'j1' }));
  let blockedOn: 'reviewer' | 'sheet' | null = null;
  try {
    for (let attempt = 0; attempt < 300 && !revoke.state.done && !blockedOn; attempt++) {
      blockedOn = await database.transaction(async (sql) => {
        const { rows } = await sql.query<{ reviewer: boolean; sheet: boolean }>(
          `SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
             AND classid = hashtext('reviews')::oid AND objid = hashtext($1)::oid) AS reviewer,
           EXISTS (SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock'
             AND query LIKE '%FROM review_items WHERE tournament_id = $1 AND sheet_id = $2 FOR UPDATE%'
             AND pid <> pg_backend_pid()) AS sheet`,
          [`${T1}/j1`],
        );
        return rows[0]!.reviewer ? 'reviewer' : rows[0]!.sheet ? 'sheet' : null;
      });
      if (!blockedOn) await delay(10);
    }
  } finally {
    paused.release();
    await Promise.all([judged.result, revoke.result]);
  }
  const [a, b] = [await judged.result, await revoke.result];
  assert.ok(a.status === 'fulfilled', String(a.status === 'rejected' && a.reason));
  assert.deepEqual(a.value, { card: null });
  assert.ok(
    b.status === 'rejected' && isError('ALREADY_CHECKED')(b.reason),
    String(b.status === 'rejected' && b.reason),
  );
  assert.equal((await row(database, 's001')).verdict, 'correct');
  assert.equal(blockedOn, 'reviewer', 'the revocation must queue behind the verdict on the reviewer lock');
});

test('the summary pages checked sheets by time and lists sheets held by reviewers', async (t) => {
  const { database, service, clock } = await fixture(t);
  await enqueue(database, ...Array.from({ length: 5 }, (_, i) => sheet(i + 1)));
  for (const [reviewer, value] of [
    ['j1', 'correct'],
    ['j2', 'wrong'],
    ['j1', 'wrong'],
  ] as const) {
    const response = await next(service, reviewer);
    clock.at += 1000;
    await finish(service, reviewer, response.card!.sheetId, value);
  }
  const first = await service.checked(page('org', '2'));
  assert.deepEqual(first.items, [
    {
      sheetId: 's001',
      activityId: 'bonuses-1',
      teamId: 'team-1',
      blankCode: 'B1',
      taskCode: 'T1',
      reviewerId: 'j1',
      verdict: 'correct',
      checkedAt: new Date(start + 60 * MINUTE + 1000).toISOString(),
    },
    {
      sheetId: 's002',
      activityId: 'bonuses-1',
      teamId: 'team-1',
      blankCode: 'B2',
      taskCode: 'T2',
      reviewerId: 'j2',
      verdict: 'wrong',
      checkedAt: new Date(start + 60 * MINUTE + 2000).toISOString(),
    },
  ]);
  assert.equal(first.nextCursor, 's002');
  const second = await service.checked(page('org', '2', first.nextCursor));
  assert.deepEqual(
    second.items.map((item) => item.sheetId),
    ['s003'],
  );
  assert.equal(second.nextCursor, null);
  for (const after of ['s004', 'missing']) {
    await assert.rejects(service.checked(page('org', null, after)), isError('INVALID_INPUT'));
  }
  assert.deepEqual((await service.held(page())).items, []);
  const takenAt = new Date(clock.at).toISOString();
  await next(service, 'j3');
  clock.at += 1000;
  await next(service, 'j4');
  clock.at += 5 * MINUTE;
  assert.equal(sheetOf(await next(service, 'j3')), 's004');
  const held: ReviewPage<unknown> = await service.held(page('org', '1'));
  assert.deepEqual(held, {
    items: [
      {
        sheetId: 's004',
        activityId: 'bonuses-1',
        blankCode: 'B4',
        taskCode: 'T4',
        reviewerId: 'j3',
        leasedAt: takenAt,
        leaseExpiresAt: new Date(clock.at + 5 * MINUTE).toISOString(),
      },
    ],
    nextCursor: 's004',
  });
  const rest = await service.held(page('org', '1', 's004'));
  assert.deepEqual(
    rest.items.map((item) => [item.reviewerId, item.leaseExpiresAt <= new Date(clock.at).toISOString()]),
    [['j4', true]],
  );
  assert.equal(rest.nextCursor, null);
  for (const [limit, after] of [
    ['0', null],
    ['101', null],
    ['1.5', null],
    ['x', null],
    [null, ' '],
  ] as const) {
    await assert.rejects(service.checked(page('org', limit, after)), isError('INVALID_INPUT'));
    await assert.rejects(service.held(page('org', limit, after)), isError('INVALID_INPUT'));
  }
  const many = Array.from({ length: 60 }, (_, i) => sheet(100 + i));
  await enqueue(database, ...many);
  for (const item of many) {
    clock.at += 1000;
    await database.transaction((sql) =>
      sql.query(
        "UPDATE review_items SET reviewer_id = 'j1', verdict = 'correct', checked_at = $2 WHERE sheet_id = $1",
        [item.sheetId, new Date(clock.at).toISOString()],
      ),
    );
  }
  const defaultPage = await service.checked(page());
  assert.equal(defaultPage.items.length, 50);
  assert.ok(defaultPage.nextCursor);
});

test('the summary counts unchecked sheets per activity, held ones and those taken away from their only reviewer', async (t) => {
  const { database, service, clock, neighbours } = await fixture(t);
  await enqueue(
    database,
    sheet(1),
    sheet(2),
    sheet(3),
    sheet(4, { activityId: 'domino-1' }),
    sheet(5, { activityId: 'domino-1' }),
  );
  assert.deepEqual(await service.pending(page()), {
    items: [
      { activityId: 'bonuses-1', waiting: 3, held: 0, revoked: 0, unavailable: 0 },
      { activityId: 'domino-1', waiting: 2, held: 0, revoked: 0, unavailable: 0 },
    ],
    nextCursor: null,
  });
  assert.equal(sheetOf(await next(service, 'j1')), 's001');
  await service.revoke({ actorId: 'org', tournamentId: T1, sheetId: 's001', reviewerId: 'j1' });
  assert.equal(sheetOf(await next(service, 'j1')), 's002');
  assert.equal(sheetOf(await next(service, 'j2')), 's001');
  assert.equal(sheetOf(await verdict(service, 'j2', 's001', 'correct')), 's003');
  await service.revoke({ actorId: 'org', tournamentId: T1, sheetId: 's003', reviewerId: 'j2' });
  const first = await service.pending(page('org', '1'));
  assert.deepEqual(first, {
    items: [{ activityId: 'bonuses-1', waiting: 2, held: 1, revoked: 1, unavailable: 0 }],
    nextCursor: 'bonuses-1',
  });
  assert.deepEqual(await service.pending(page('org', '1', 'bonuses-1')), {
    items: [{ activityId: 'domino-1', waiting: 2, held: 0, revoked: 0, unavailable: 0 }],
    nextCursor: null,
  });
  clock.at += 6 * MINUTE;
  assert.deepEqual((await service.pending(page())).items[0], {
    activityId: 'bonuses-1',
    waiting: 2,
    held: 0,
    revoked: 1,
    unavailable: 0,
  });
  neighbours.emptyTasks = ['T4'];
  assert.deepEqual((await service.pending(page())).items[1], {
    activityId: 'domino-1',
    waiting: 2,
    held: 0,
    revoked: 0,
    unavailable: 1,
  });
  for (const [limit, after] of [
    ['0', null],
    ['101', null],
    [null, ' '],
  ] as const) {
    await assert.rejects(service.pending(page('org', limit, after)), isError('INVALID_INPUT'));
  }
  for (const actorId of ['j1', 'author']) await assert.rejects(service.pending(page(actorId)), forbidden);
});

test('a neighbour failure rolls back the lease and the verdict', async (t) => {
  const { database, service, neighbours } = await fixture(t);
  await enqueue(database, sheet(1), sheet(2));
  for (const failing of ['photos', 'tasks'] as const) {
    neighbours.failing = failing;
    await assert.rejects(next(service, 'j1'), /unavailable/);
    assert.equal((await row(database, 's001')).reviewer_id, null);
  }
  neighbours.failing = null;
  for (const task of [
    { activityName: 'Бонусы', activityType: 'bonuses', statement: null, answer: null },
    { activityName: 'Бонусы', activityType: 'bonuses', statement: 'Условие', answer: null },
  ]) {
    neighbours.task = task;
    await assert.rejects(next(service, 'j1'), isError('TASK_UNAVAILABLE'));
    assert.equal((await row(database, 's001')).reviewer_id, null);
  }
  neighbours.task = null;
  assert.equal(sheetOf(await next(service, 'j1')), 's001');
  neighbours.failing = 'photos';
  await assert.rejects(verdict(service, 'j1', 's001', 'correct'), /unavailable/);
  assert.deepEqual(await row(database, 's001'), { reviewer_id: 'j1', verdict: null });
  assert.equal((await row(database, 's002')).reviewer_id, null);
  neighbours.failing = null;
  assert.equal(sheetOf(await verdict(service, 'j1', 's001', 'correct')), 's002');
  assert.equal((await row(database, 's001')).verdict, 'correct');
});

test('the card takes the statement, answer, activity name and type from the activity tables', async (t) => {
  const { database, runtime } = await fixture(t);
  await database.transaction((sql) =>
    sql.query(
      `INSERT INTO tournaments (id, name, status, version, created_at, status_changed_at)
       VALUES ($1, 'Турнир', 'draft', 1, now(), now())`,
      [T1],
    ),
  );
  const activities = new ActivityService(
    new PostgresActivityStore(database, (sql) => ({
      bank: { list: async () => [] },
      tournaments: {
        status: (id) => readPostgresTournamentStatus(sql, id),
        visible: (id, viewerId) => readPostgresTournamentVisible(sql, id, viewerId),
      },
    })),
    runtime,
  );
  const created = await activities.create({
    actorId: 'org',
    tournamentId: T1,
    name: 'Бонусы, 5 класс',
    type: 'bonuses',
  });
  const task = created.tasks.find((item) => item.code === '4-2')!;
  await activities.writeTask({
    actorId: 'author',
    tournamentId: T1,
    activityId: created.id,
    code: '4-2',
    statement: 'Сколько будет 2 + 2?',
    answer: '4',
    expectedVersion: task.version,
  });
  const store = new PostgresReviewStore(database, (sql) => ({
    tasks: new PostgresActivityReviewTasks(sql),
    photos: { issuePhotoReadLink: async (photoId) => `https://photos.test/${photoId}` },
    scoring: { sheetChecked: async () => {} },
  }));
  const service = new ReviewService(store, runtime);
  await enqueue(
    database,
    sheet(1, { activityId: created.id, taskCode: '4-2' }),
    sheet(2, { activityId: created.id, taskCode: '3-1' }),
    sheet(3, { activityId: 'missing', taskCode: '4-2' }),
  );
  const { card } = await next(service, 'j1', { taskCodes: ['4-2'], activityId: created.id });
  assert.deepEqual(
    card && {
      activityName: card.activityName,
      activityType: card.activityType,
      statement: card.statement,
      answer: card.answer,
    },
    { activityName: 'Бонусы, 5 класс', activityType: 'bonuses', statement: 'Сколько будет 2 + 2?', answer: '4' },
  );
  await assert.rejects(next(service, 'j2', { taskCodes: ['3-1'] }), isError('TASK_UNAVAILABLE'));
  await assert.rejects(next(service, 'j2', { activityId: 'missing' }), isError('TASK_UNAVAILABLE'));
  assert.equal((await row(database, 's002')).reviewer_id, null);
  assert.equal(
    await database.transaction((sql) => new PostgresActivityReviewTasks(sql).readTask(T2, created.id, '4-2')),
    null,
  );
  assert.deepEqual(
    (await service.pending(page())).items.map(({ activityId, waiting, unavailable }) => ({
      activityId,
      waiting,
      unavailable,
    })),
    [
      { activityId: created.id, waiting: 2, unavailable: 1 },
      { activityId: 'missing', waiting: 1, unavailable: 1 },
    ].sort((a, b) => (a.activityId < b.activityId ? -1 : 1)),
  );
  assert.deepEqual(
    await database.transaction((sql) => new PostgresActivityReviewTasks(sql).filledTasks(T2, [created.id])),
    [],
  );
});

test('storage and domain reject stale verdicts and inconsistent leases', async (t) => {
  const { database, store, service, clock } = await fixture(t);
  await enqueue(database, sheet(1));
  await next(service, 'j1');
  const held = await store.run(({ reviews }) => reviews.lock(T1, 's001'));
  const checked = held!.check('j1', 'correct', new Date(clock.at).toISOString());
  await store.run(({ reviews }) => reviews.save(checked));
  await assert.rejects(
    store.run(({ reviews }) => reviews.save(checked)),
    isError('ALREADY_CHECKED'),
  );
  const broken = ReviewItem.restore({ ...checked.snapshot(), verdict: null, checkedAt: null });
  assert.throws(() => broken.check('j1', 'correct', new Date(clock.at).toISOString()), isError('LEASE_NOT_HELD'));
  assert.throws(() => {
    (checked.snapshot() as { verdict: string }).verdict = 'tampered';
  }, TypeError);
  await assert.rejects(verdict(service, 'j1', 's001', 'maybe'), isError('INVALID_INPUT'));
  for (const update of [
    'lease_expires_at = now(), leased_at = now()',
    'leased_at = now()',
    'verdict = NULL, checked_at = NULL, reviewer_id = NULL, leased_at = now(), lease_expires_at = now()',
  ]) {
    await assert.rejects(
      database.transaction((sql) => sql.query(`UPDATE review_items SET ${update} WHERE sheet_id = 's001'`)),
      (error: unknown) => (error as { code: string }).code === '23514',
    );
  }
});

test('HTTP adapter trusts only the session principal and maps errors', async (t) => {
  const { database, routes, runtime, neighbours } = await fixture(t);
  await enqueue(database, sheet(1), sheet(2), sheet(3, { activityId: 'domino-1' }));
  const post = (url: string, userId: string | null, body?: unknown) =>
    routes({ method: 'POST', url, principal: userId ? { userId } : null, ...(body === undefined ? {} : { body }) });
  const get = (url: string, userId: string | null) =>
    routes({ method: 'GET', url, principal: userId ? { userId } : null });
  assert.equal((await post(`/tournaments/${T1}/reviews/next`, null)).status, 401);
  assert.equal((await post(`/tournaments/${T1}/reviews/next`, 'org', { actorId: 'j1' })).status, 403);
  const leased = await post(`/tournaments/${T1}/reviews/next`, 'j1');
  assert.equal(leased.status, 200);
  assert.equal(sheetOf(leased.body as ReviewNextResponse), 's001');
  const filtered = await post(`/tournaments/${T1}/reviews/next`, 'j2', { taskCodes: ['T2'] });
  assert.equal(sheetOf(filtered.body as ReviewNextResponse), 's002');
  const judged = await post(`/tournaments/${T1}/reviews/s001/verdict`, 'j1', {
    verdict: 'correct',
    activityId: 'domino-1',
  });
  assert.equal(sheetOf(judged.body as ReviewNextResponse), 's003');
  assert.equal((await post(`/tournaments/${T1}/reviews/s002/verdict`, 'j1', { verdict: 'correct' })).status, 409);
  assert.equal((await post(`/tournaments/${T1}/reviews/missing/verdict`, 'j1', { verdict: 'correct' })).status, 404);
  assert.equal((await post(`/tournaments/${T1}/reviews/s002/revoke`, 'j1', { reviewerId: 'j2' })).status, 403);
  const revoked = await post(`/tournaments/${T1}/reviews/s002/revoke`, 'org', { reviewerId: 'j2' });
  assert.equal(revoked.status, 200);
  assert.equal((revoked.body as { revokedBy: string }).revokedBy, 'org');
  const checked = await get(`/tournaments/${T1}/reviews/checked?limit=1`, 'org');
  assert.equal(checked.status, 200);
  assert.equal((checked.body as ReviewPage<{ reviewerId: string }>).items[0]!.reviewerId, 'j1');
  const held = await get(`/tournaments/${T1}/reviews/held`, 'org');
  assert.deepEqual(
    (held.body as ReviewPage<{ sheetId: string }>).items.map((item) => item.sheetId),
    ['s003'],
  );
  assert.equal((await get(`/tournaments/${T1}/reviews/held`, null)).status, 401);
  const pending = await get(`/tournaments/${T1}/reviews/pending?limit=5`, 'org');
  assert.equal(pending.status, 200);
  assert.deepEqual((pending.body as ReviewPage<{ activityId: string; revoked: number }>).items, [
    { activityId: 'bonuses-1', waiting: 1, held: 0, revoked: 1, unavailable: 0 },
    { activityId: 'domino-1', waiting: 1, held: 1, revoked: 0, unavailable: 0 },
  ]);
  assert.equal((await get(`/tournaments/${T1}/reviews/pending`, 'j1')).status, 403);
  assert.equal((await post(`/tournaments/${T1}/reviews/pending`, 'org')).status, 405);
  assert.equal((await get(`/tournaments/${T1}/reviews/checked?limit=0`, 'org')).status, 400);
  assert.equal((await get(`/tournaments/${T1}/reviews/checked?after=missing`, 'org')).status, 400);
  neighbours.task = { activityName: 'Бонусы', activityType: 'bonuses', statement: null, answer: null };
  assert.equal((await post(`/tournaments/${T1}/reviews/next`, 'j3')).status, 409);
  neighbours.task = null;
  for (const body of [null, [], 'text', 42]) {
    assert.equal((await post(`/tournaments/${T1}/reviews/next`, 'j1', body)).status, 400);
  }
  assert.equal((await post(`/tournaments/${T1}/reviews/s002/verdict`, 'j2', {})).status, 400);
  for (const url of ['/tournaments/%XX/reviews/next', `/tournaments/${T1}/reviews/%XX/verdict`]) {
    assert.equal((await post(url, 'j1', {})).status, 400);
  }
  for (const url of ['/other', `/tournaments/${T1}/reviews`, `/tournaments/${T1}/reviews/s1/delete`]) {
    assert.equal((await post(url, 'j1')).status, 404);
  }
  assert.equal((await get(`/tournaments/${T1}/reviews/next`, 'j1')).status, 405);
  assert.equal((await post(`/tournaments/${T1}/reviews/checked`, 'org')).status, 405);
  const fail = (error: Error): ReviewTransaction => ({
    run: async () => {
      throw error;
    },
  });
  const failing = (error: Error) => createReviewRoutes(new ReviewService(fail(error), runtime));
  await assert.rejects(
    failing(new Error('database unavailable'))({
      method: 'POST',
      url: `/tournaments/${T1}/reviews/next`,
      principal: { userId: 'j1' },
    }),
    /database unavailable/,
  );
  await assert.rejects(
    failing(new StaffError('INVALID_INPUT', 'broken integration'))({
      method: 'POST',
      url: `/tournaments/${T1}/reviews/next`,
      principal: { userId: 'j1' },
    }),
    /broken integration/,
  );
});
