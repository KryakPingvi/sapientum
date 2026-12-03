import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import type { ReviewCardDto, ReviewNextResponse, ReviewPage } from '@sapientum/contracts/reviews';
import type { PostgresDatabase } from '../src/infrastructure/postgres.js';
import { AppointFirstAdministrator, PostgresStaffStore, StaffError, StaffService } from '../src/modules/staff/index.js';
import {
  PostgresReviewQueue,
  PostgresReviewStore,
  PostgresReviewVerdicts,
  ReviewError,
  ReviewService,
  createReviewRoutes,
} from '../src/modules/reviews/index.js';
import type { ReviewPhotoLinks, ReviewSheet, ReviewTransaction } from '../src/modules/reviews/index.js';
import type { ReviewRepository } from '../src/modules/reviews/application/ports.js';
import { ReviewItem } from '../src/modules/reviews/domain/review-item.js';
import { testSchema } from './database.js';

const migrations = ['001-staff.sql', '011-review-queue.sql'].map((name) =>
  readFileSync(new URL(`../../migrations/${name}`, import.meta.url), 'utf8'),
);
const users = ['admin', 'org', 'j1', 'j2', 'j3', 'j4', 'author'];
const accounts = { exists: async (id: string) => users.includes(id) };
const tasks = {
  readTask: async (activityId: string, taskCode: string) => ({
    statement: `Условие ${taskCode} из ${activityId}`,
    answer: `Ответ ${taskCode}`,
  }),
};
const photos: ReviewPhotoLinks = { issuePhotoReadLink: async (photoId) => `https://photos.test/${photoId}?sig=short` };
const isError = (code: ReviewError['code']) => (error: unknown) => error instanceof ReviewError && error.code === code;
const forbidden = (error: unknown) => error instanceof StaffError && error.code === 'FORBIDDEN';
const start = Date.parse('2026-11-14T10:00:00.000Z');
const T1 = `reviews-${randomUUID()}`;
const T2 = `reviews-${randomUUID()}`;

function sheet(n: number, overrides: Partial<ReviewSheet> = {}): ReviewSheet {
  return {
    sheetId: `s${String(n).padStart(3, '0')}`,
    tournamentId: T1,
    activityId: 'bonuses',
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
  const clock = { at: start + 3600_000 };
  const runtime = { newId: randomUUID, now: () => new Date(clock.at).toISOString() };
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
  const store = new PostgresReviewStore(database);
  const service = new ReviewService(store, tasks, photos, runtime);
  const serviceOn = (transaction: ReviewTransaction) => new ReviewService(transaction, tasks, photos, runtime);
  return {
    database,
    open,
    clock,
    runtime,
    staff,
    members,
    store,
    service,
    serviceOn,
    routes: createReviewRoutes(service),
  };
}

const next = (service: ReviewService, actorId: string, filter: { teamIds?: unknown; taskCodes?: unknown } = {}) =>
  service.next({ actorId, tournamentId: T1, teamIds: filter.teamIds, taskCodes: filter.taskCodes });
const verdict = (service: ReviewService, actorId: string, sheetId: string, value: unknown, tournamentId = T1) =>
  service.verdict({ actorId, tournamentId, sheetId, verdict: value, teamIds: undefined, taskCodes: undefined });
const finish = (service: ReviewService, actorId: string, sheetId: string, value: unknown) =>
  service.verdict({ actorId, tournamentId: T1, sheetId, verdict: value, teamIds: ['nobody'], taskCodes: [] });
const sheetOf = (response: ReviewNextResponse) => response.card?.sheetId ?? null;
const page = (actorId = 'org', limit: string | null = null, after: string | null = null) => ({
  actorId,
  tournamentId: T1,
  limit,
  after,
});

function onLease(transaction: ReviewTransaction, after: (card: ReviewItem | null) => Promise<void>): ReviewTransaction {
  return {
    run: (operation) =>
      transaction.run((context) => {
        const reviews: ReviewRepository = Object.assign(Object.create(context.reviews) as ReviewRepository, {
          leaseNext: async (input: Parameters<ReviewRepository['leaseNext']>[0]) => {
            const item = await context.reviews.leaseNext(input);
            await after(item);
            return item;
          },
        });
        return operation({ ...context, reviews });
      }),
  };
}

test('jury gets the oldest sheet as a blind card, and a verdict brings the next one', async (t) => {
  const { database, open, service, runtime, clock } = await fixture(t);
  await enqueue(database, sheet(2), sheet(1));
  const first = await next(service, 'j1');
  const card = first.card as ReviewCardDto;
  assert.deepEqual(card, {
    sheetId: 's001',
    blankCode: 'B1',
    taskCode: 'T1',
    statement: 'Условие T1 из bonuses',
    answer: 'Ответ T1',
    photoUrl: 'https://photos.test/photo-1?sig=short',
    leaseExpiresAt: new Date(clock.at + 5 * 60_000).toISOString(),
  });
  assert.equal(sheetOf(await verdict(service, 'j1', 's001', 'correct')), 's002');
  const restarted = new ReviewService(new PostgresReviewStore(open()), tasks, photos, runtime);
  assert.deepEqual(await verdict(restarted, 'j1', 's002', 'wrong'), { card: null });
  assert.deepEqual(await next(service, 'j1'), { card: null });
  const results = await database.transaction((sql) =>
    new PostgresReviewVerdicts(sql).forTeam({ tournamentId: T1, activityId: 'bonuses', teamId: 'team-1' }),
  );
  assert.deepEqual(results, [
    { blankCode: 'B1', taskCode: 'T1', verdict: 'correct' },
    { blankCode: 'B2', taskCode: 'T2', verdict: 'wrong' },
  ]);
});

test('enqueue is idempotent, validated and part of the intake transaction', async (t) => {
  const { database, service } = await fixture(t);
  await enqueue(database, sheet(1), sheet(1), sheet(2, { activityId: 'domino' }), sheet(3, { teamId: 'team-2' }));
  await enqueue(database, sheet(1, { blankCode: 'changed' }));
  await assert.rejects(
    database.transaction(async (sql) => {
      await new PostgresReviewQueue(sql).enqueue(sheet(4));
      throw new Error('intake failed after enqueue');
    }),
    /intake failed/,
  );
  const read = (teamId: string, activityId = 'bonuses') =>
    database.transaction((sql) => new PostgresReviewVerdicts(sql).forTeam({ tournamentId: T1, activityId, teamId }));
  assert.deepEqual(await read('team-1'), [{ blankCode: 'B1', taskCode: 'T1', verdict: null }]);
  assert.equal((await read('team-1', 'domino')).length, 1);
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
  await assert.rejects(
    database.transaction((sql) =>
      new PostgresReviewVerdicts(sql).forTeam({ tournamentId: T1, activityId: '', teamId: 'team-1' }),
    ),
    isError('INVALID_INPUT'),
  );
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
});

test('filters split the queue by teams and task codes and are bounded', async (t) => {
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
  ];
  for (const filter of invalid) await assert.rejects(next(service, 'j1', filter), isError('INVALID_INPUT'));
  await enqueue(database, sheet(5, { teamId: 'team-1', taskCode: 'A' }));
  assert.deepEqual(await finish(service, 'j1', 's003', 'correct'), { card: null });
  const largest = {
    teamIds: Array.from({ length: 200 }, (_, i) => `team-${i}`),
    taskCodes: ['A', ...Array.from({ length: 99 }, (_, i) => `T${i}`)],
  };
  assert.equal(sheetOf(await next(service, 'j1', largest)), 's005');
});

test('a reviewer holds one sheet: repeated and concurrent requests return the same lease', async (t) => {
  const { database, open, service, serviceOn } = await fixture(t);
  await enqueue(database, sheet(1), sheet(2), sheet(3));
  assert.equal(sheetOf(await next(service, 'j1')), 's001');
  assert.equal(sheetOf(await next(service, 'j1', { teamIds: ['other-team'] })), 's001');
  const other = serviceOn(new PostgresReviewStore(open()));
  const both = await Promise.all([next(service, 'j2'), next(other, 'j2')]);
  assert.equal(sheetOf(both[0]), 's002');
  assert.equal(sheetOf(both[1]), 's002');
  assert.equal(sheetOf(await next(service, 'j3')), 's003');
});

test('two reviewers never receive the same sheet at the same time', async (t) => {
  for (const sheets of [1, 2]) {
    const { database, open, store, serviceOn } = await fixture(t);
    await enqueue(database, ...Array.from({ length: sheets }, (_, i) => sheet(i + 1)));
    let leased!: () => void;
    const firstLeased = new Promise<void>((resolve) => {
      leased = resolve;
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holding = serviceOn(
      onLease(store, async () => {
        leased();
        await released;
      }),
    );
    const first = next(holding, 'j1');
    const firstResult = Promise.allSettled([first]);
    await firstLeased;
    let finished = false;
    const second = next(serviceOn(new PostgresReviewStore(open())), 'j2');
    const secondResult = Promise.allSettled([second]).then((result) => {
      finished = true;
      return result;
    });
    let waited = false;
    try {
      for (let attempt = 0; attempt < 300 && !finished && !waited; attempt++) {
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
      release();
      await Promise.all([firstResult, secondResult]);
    }
    assert.equal(waited, false, 'the second reviewer must skip the locked sheet instead of waiting for it');
    assert.equal(finished, true);
    const [a, b] = [sheetOf(await first), sheetOf(await second)];
    assert.equal(a, 's001');
    assert.equal(b, sheets === 1 ? null : 's002');
  }
});

test('four reviewers drain a shared queue and every sheet is checked exactly once', async (t) => {
  const { database, open, serviceOn } = await fixture(t);
  const total = 60;
  await enqueue(
    database,
    ...Array.from({ length: total }, (_, i) => sheet(i + 1, { teamId: `team-${i % 5}`, taskCode: `T${i % 7}` })),
  );
  const seen: string[] = [];
  const drain = async (reviewer: string) => {
    const service = serviceOn(new PostgresReviewStore(open({ max: 1 })));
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
  clock.at += 5 * 60_000 - 1;
  assert.deepEqual(await next(service, 'j2'), { card: null });
  clock.at += 1;
  assert.equal(sheetOf(await next(service, 'j2')), 's001');
  await assert.rejects(verdict(service, 'j1', 's001', 'correct'), isError('LEASE_NOT_HELD'));
  clock.at += 5 * 60_000;
  await assert.rejects(verdict(service, 'j2', 's001', 'correct'), isError('LEASE_EXPIRED'));
  assert.equal(sheetOf(await next(service, 'j1')), 's001');
  assert.equal(sheetOf(await verdict(service, 'j1', 's001', 'wrong')), null);
  await assert.rejects(verdict(service, 'j1', 's001', 'correct'), isError('ALREADY_CHECKED'));
});

test('only the jury of this tournament checks, only its organizer revokes and reads the summary', async (t) => {
  const { database, service, staff, members } = await fixture(t);
  await enqueue(database, sheet(1), sheet(2, { tournamentId: T2 }));
  for (const actorId of ['org', 'admin', 'author', 'stranger']) {
    await assert.rejects(next(service, actorId), forbidden);
  }
  assert.equal(sheetOf(await service.next({ actorId: 'j2', tournamentId: T2, teamIds: [], taskCodes: [] })), 's002');
  assert.equal(sheetOf(await next(service, 'j1')), 's001');
  await assert.rejects(verdict(service, 'j1', 's002', 'correct', T2), forbidden);
  await assert.rejects(verdict(service, 'j1', 's002', 'correct'), isError('NOT_FOUND'));
  const revoke = { tournamentId: T1, sheetId: 's001', reviewerId: 'j1' };
  for (const actorId of ['j1', 'author']) {
    await assert.rejects(service.revoke({ ...revoke, actorId }), forbidden);
    await assert.rejects(service.checked(page(actorId)), forbidden);
    await assert.rejects(service.stalled(page(actorId)), forbidden);
  }
  await assert.rejects(service.revoke({ ...revoke, tournamentId: T2, actorId: 'org' }), forbidden);
  await staff.exclude({ actorId: 'admin', tournamentId: T1, memberId: members[`${T1}/j1`]!, expectedVersion: 1 });
  await assert.rejects(verdict(service, 'j1', 's001', 'correct'), forbidden);
  await assert.rejects(next(service, 'j1'), forbidden);
  for (const value of ['', ' ', 'x'.repeat(201)]) {
    await assert.rejects(
      service.next({ actorId: value, tournamentId: T1, teamIds: [], taskCodes: [] }),
      isError('INVALID_INPUT'),
    );
    await assert.rejects(
      service.next({ actorId: 'j2', tournamentId: value, teamIds: [], taskCodes: [] }),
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
  await assert.rejects(verdict(service, 'j1', 's001', 'correct'), isError('LEASE_NOT_HELD'));
  await assert.rejects(
    service.revoke({ actorId: 'org', tournamentId: T1, sheetId: 's001', reviewerId: 'j1' }),
    isError('HOLDER_CHANGED'),
  );
  assert.equal(sheetOf(await next(service, 'j1')), 's002');
  assert.equal(sheetOf(await verdict(service, 'j1', 's002', 'correct')), null);
  clock.at += 60 * 60_000;
  assert.deepEqual(await next(service, 'j1'), { card: null });
  assert.equal(sheetOf(await next(service, 'j2')), 's001');
  clock.at += 5 * 60_000;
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

test('the summary pages checked sheets by time and lists leases that expired', async (t) => {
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
      blankCode: 'B1',
      taskCode: 'T1',
      reviewerId: 'j1',
      verdict: 'correct',
      checkedAt: new Date(start + 3601_000).toISOString(),
    },
    {
      sheetId: 's002',
      blankCode: 'B2',
      taskCode: 'T2',
      reviewerId: 'j2',
      verdict: 'wrong',
      checkedAt: new Date(start + 3602_000).toISOString(),
    },
  ]);
  assert.equal(first.nextCursor, 's002');
  const second = await service.checked(page('org', '2', first.nextCursor));
  assert.deepEqual(
    second.items.map((item) => item.sheetId),
    ['s003'],
  );
  assert.equal(second.nextCursor, null);
  assert.deepEqual((await service.checked(page('org', null, 's004'))).items, []);
  assert.deepEqual((await service.stalled(page())).items, []);
  await next(service, 'j3');
  await next(service, 'j4');
  const leasedUntil = new Date(clock.at + 5 * 60_000).toISOString();
  assert.deepEqual((await service.stalled(page())).items, []);
  clock.at += 5 * 60_000;
  const stalled: ReviewPage<unknown> = await service.stalled(page('org', '1'));
  assert.deepEqual(stalled, {
    items: [{ sheetId: 's004', blankCode: 'B4', taskCode: 'T4', reviewerId: 'j3', leaseExpiresAt: leasedUntil }],
    nextCursor: 's004',
  });
  const rest = await service.stalled(page('org', '1', 's004'));
  assert.deepEqual(
    rest.items.map((item) => item.reviewerId),
    ['j4'],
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
    await assert.rejects(service.stalled(page('org', limit, after)), isError('INVALID_INPUT'));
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

test('the card is built after commit: a failing neighbour keeps the lease for a retry', async (t) => {
  const { database, store, runtime } = await fixture(t);
  await enqueue(database, sheet(1), sheet(2));
  let failures = 2;
  const flaky = new ReviewService(
    store,
    {
      readTask: async (activityId, taskCode) => {
        if (failures === 1) throw new Error('activities unavailable');
        return tasks.readTask(activityId, taskCode);
      },
    },
    {
      issuePhotoReadLink: async (photoId) => {
        if (failures === 2) throw new Error('intake unavailable');
        return photos.issuePhotoReadLink(photoId);
      },
    },
    runtime,
  );
  await assert.rejects(next(flaky, 'j1'), /intake unavailable/);
  failures = 1;
  await assert.rejects(next(flaky, 'j1'), /activities unavailable/);
  failures = 0;
  assert.equal(sheetOf(await next(flaky, 'j1')), 's001');
  assert.equal(sheetOf(await next(flaky, 'j2')), 's002');
});

test('storage and domain reject stale verdicts and inconsistent leases', async (t) => {
  const { database, store, service, clock } = await fixture(t);
  await enqueue(database, sheet(1));
  await next(service, 'j1');
  const held = await store.run(({ reviews }) => reviews.lock(T1, 's001'));
  const checked = held!.check('j1', 'correct', new Date(clock.at).toISOString());
  await store.run(({ reviews }) => reviews.saveVerdict(checked));
  await assert.rejects(
    store.run(({ reviews }) => reviews.saveVerdict(checked)),
    isError('ALREADY_CHECKED'),
  );
  const broken = ReviewItem.restore({ ...checked.snapshot(), verdict: null, checkedAt: null, leaseExpiresAt: null });
  assert.throws(() => broken.check('j1', 'correct', new Date(clock.at).toISOString()), isError('LEASE_NOT_HELD'));
  assert.throws(() => {
    (checked.snapshot() as { verdict: string }).verdict = 'tampered';
  }, TypeError);
  await assert.rejects(verdict(service, 'j1', 's001', 'maybe'), isError('INVALID_INPUT'));
  await assert.rejects(
    database.transaction((sql) =>
      sql.query("UPDATE review_items SET lease_expires_at = now() WHERE sheet_id = 's001'"),
    ),
    (error: unknown) => (error as { code: string }).code === '23514',
  );
});

test('HTTP adapter trusts only the session principal and maps errors', async (t) => {
  const { database, routes, runtime } = await fixture(t);
  await enqueue(database, sheet(1), sheet(2));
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
    teamIds: ['team-1'],
  });
  assert.deepEqual(judged, { status: 200, body: { card: null } });
  assert.equal((await post(`/tournaments/${T1}/reviews/s002/verdict`, 'j1', { verdict: 'correct' })).status, 409);
  assert.equal((await post(`/tournaments/${T1}/reviews/missing/verdict`, 'j1', { verdict: 'correct' })).status, 404);
  assert.equal((await post(`/tournaments/${T1}/reviews/s002/revoke`, 'j1', { reviewerId: 'j2' })).status, 403);
  const revoked = await post(`/tournaments/${T1}/reviews/s002/revoke`, 'org', { reviewerId: 'j2' });
  assert.equal(revoked.status, 200);
  assert.equal((revoked.body as { revokedBy: string }).revokedBy, 'org');
  const checked = await get(`/tournaments/${T1}/reviews/checked?limit=1`, 'org');
  assert.equal(checked.status, 200);
  assert.equal((checked.body as ReviewPage<{ reviewerId: string }>).items[0]!.reviewerId, 'j1');
  assert.deepEqual(await get(`/tournaments/${T1}/reviews/stalled`, 'org'), {
    status: 200,
    body: { items: [], nextCursor: null },
  });
  assert.equal((await get(`/tournaments/${T1}/reviews/stalled`, null)).status, 401);
  assert.equal((await get(`/tournaments/${T1}/reviews/checked?limit=0`, 'org')).status, 400);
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
  const failing = (error: Error) => createReviewRoutes(new ReviewService(fail(error), tasks, photos, runtime));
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
