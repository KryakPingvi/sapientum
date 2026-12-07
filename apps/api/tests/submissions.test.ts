import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { PostgresDatabase } from '../src/infrastructure/postgres.js';
import { AppointFirstAdministrator, PostgresStaffStore, StaffError, StaffService } from '../src/modules/staff/index.js';
import {
  AnswerSheet,
  JoseUploadTickets,
  MAX_CLOCK_SKEW_MS,
  MAX_TEAM_SHEETS,
  PostgresSubmissionStore,
  RESERVATION_MS,
  SubmissionError,
  SubmissionService,
  createInternalSheetRoutes,
  createSubmissionRoutes,
} from '../src/modules/submissions/index.js';
import type { SubmissionDependencyFactory, SubmissionTransaction } from '../src/modules/submissions/index.js';
import { JoseIntakeTokens } from '../src/modules/intake/index.js';
import { testSchema, waitsForLock } from './database.js';
import { blockTeam, checkSheet, playingDependencies, reviewItems, seedPlay, sheetMigrations } from './playing-world.js';

const key = randomBytes(32);
const issuer = 'sapientum-tournament';
const serviceKey = 'k'.repeat(40);
const accounts = { exists: async (id: string) => ['admin', 'rep', 'rep2', 'jury'].includes(id) };
const staffRuntime = { newId: randomUUID, now: () => new Date().toISOString() };
const isError = (code: SubmissionError['code']) => (error: unknown) =>
  error instanceof SubmissionError && error.code === code;
const rulesSay = (reason: string) => (error: unknown) =>
  isError('RULES_REJECTED')(error) && (error as Error).message === reason;
const forbidden = (error: unknown) => error instanceof StaffError && error.code === 'FORBIDDEN';
const bonus = (n: number) => ({ blankCode: `+2/${n}`, taskCode: `3-${n}` });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

interface World {
  historyCalls: number;
  canPlayHook: () => Promise<void>;
  historyHook: () => Promise<void>;
  enqueueHook: () => Promise<void>;
  queueFailure: Error | null;
}

async function fixture(t: TestContext) {
  const { database, open } = await testSchema(t, ...sheetMigrations);
  const T = `t-${randomUUID()}`;
  const T2 = `t-${randomUUID()}`;
  await seedPlay(database, T, {
    activities: {
      a1: ['bonuses', 'running'],
      a2: ['domino', 'running'],
      a3: ['crosses', 'running'],
      a4: ['bonuses', 'planned'],
    },
    teams: { 'team-a': 'confirmed', 'team-b': 'confirmed', pending: 'pending' },
  });
  const world: World = {
    historyCalls: 0,
    canPlayHook: async () => {},
    historyHook: async () => {},
    enqueueHook: async () => {},
    queueFailure: null,
  };
  const dependencies: SubmissionDependencyFactory = (sql) => {
    const real = playingDependencies(sql);
    return {
      ...real,
      teams: {
        canPlay: async (tournamentId, teamId) => {
          const result = await real.teams.canPlay(tournamentId, teamId);
          await world.canPlayHook();
          return result;
        },
      },
      history: {
        list: async (...args) => {
          world.historyCalls++;
          const previous = await real.history.list(...args);
          await world.historyHook();
          return previous;
        },
      },
      reviewQueue: {
        enqueue: async (sheet) => {
          await real.reviewQueue.enqueue(sheet);
          await world.enqueueHook();
          if (world.queueFailure) throw world.queueFailure;
        },
      },
    };
  };
  const clock = { now: new Date('2026-12-03T10:00:00.000Z') };
  const tick = (ms = 1000) => {
    clock.now = new Date(clock.now.getTime() + ms);
  };
  const runtime = { newId: randomUUID, now: () => new Date(clock.now) };
  const tickets = new JoseUploadTickets(key, issuer);
  const store = new PostgresSubmissionStore(database, dependencies);
  const service = new SubmissionService(store, tickets, runtime);
  const another = () => new SubmissionService(new PostgresSubmissionStore(open(), dependencies), tickets, runtime);
  const staffStore = new PostgresStaffStore(database);
  for (const tournamentId of [T, T2]) {
    await new AppointFirstAdministrator(staffStore, accounts, staffRuntime).execute({
      tournamentId,
      userId: 'admin',
      actorId: 'owner',
    });
  }
  const staff = new StaffService(staffStore, accounts, staffRuntime);
  const rep = await staff.add({ actorId: 'admin', tournamentId: T, userId: 'rep', roles: ['representative'] });
  await staff.add({ actorId: 'admin', tournamentId: T, userId: 'rep2', roles: ['representative'] });
  await staff.add({ actorId: 'admin', tournamentId: T, userId: 'jury', roles: ['jury'] });
  const request = {
    actorId: 'rep',
    tournamentId: T,
    activityId: 'a1',
    teamId: 'team-a',
    ...bonus(1),
  };
  const queued = () => reviewItems(database);
  const sheetRows = async () =>
    (
      await database.transaction((sql) =>
        sql.query<{ id: string; state: string; requested_by: string }>(
          'SELECT id, state, requested_by FROM answer_sheets ORDER BY reserved_at, id',
        ),
      )
    ).rows;
  const iso = () => runtime.now().toISOString();
  return {
    iso,
    open,
    T,
    T2,
    request,
    database,
    world,
    tick,
    runtime,
    store,
    service,
    another,
    staff,
    rep,
    queued,
    sheetRows,
  };
}

async function waitForTeamLockWaiter(database: PostgresDatabase, team: string): Promise<boolean> {
  for (let attempt = 0; attempt < 300; attempt++) {
    const waiting = await database.transaction(async (sql) => {
      const { rows } = await sql.query<{ waiting: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
         AND classid = hashtext('answer-sheets')::oid AND objid = hashtext($1)::oid) AS waiting`,
        [team],
      );
      return rows[0]!.waiting;
    });
    if (waiting) return true;
    await delay(10);
  }
  return false;
}

async function twoPhones(
  context: Awaited<ReturnType<typeof fixture>>,
  first: typeof context.request,
  second: typeof context.request,
) {
  const { database, service, another, world, T } = context;
  const entered = deferred();
  const gate = deferred();
  world.historyHook = async () => {
    world.historyHook = async () => {};
    entered.resolve();
    await gate.promise;
  };
  const phoneA = Promise.allSettled([service.requestTicket(first)]);
  await entered.promise;
  const phoneB = Promise.allSettled([another().requestTicket(second)]);
  let waited = false;
  try {
    waited = await waitForTeamLockWaiter(database, JSON.stringify([T, first.activityId, first.teamId]));
  } finally {
    gate.resolve();
    await Promise.all([phoneA, phoneB]);
  }
  return { waited, a: (await phoneA)[0]!, b: (await phoneB)[0]! };
}

test('only a representative of this tournament reserves a blank for an eligible team in a running activity', async (t) => {
  const { T2, request, service, staff, rep, sheetRows, world } = await fixture(t);
  await assert.rejects(service.requestTicket({ ...request, actorId: 'jury' }), forbidden);
  await assert.rejects(service.requestTicket({ ...request, actorId: 'admin' }), forbidden);
  await assert.rejects(service.requestTicket({ ...request, tournamentId: T2 }), forbidden);
  await assert.rejects(service.requestTicket({ ...request, teamId: 'pending' }), isError('TEAM_NOT_ELIGIBLE'));
  await assert.rejects(service.requestTicket({ ...request, teamId: 'unknown' }), isError('TEAM_NOT_ELIGIBLE'));
  await assert.rejects(service.requestTicket({ ...request, activityId: 'a9' }), isError('ACTIVITY_NOT_RUNNING'));
  await assert.rejects(service.requestTicket({ ...request, activityId: 'a4' }), isError('ACTIVITY_NOT_RUNNING'));
  assert.deepEqual(await sheetRows(), []);
  assert.equal(world.historyCalls, 0);

  const { sheet, ticket } = await service.requestTicket({ ...request, blankCode: ' +2/1 ', taskCode: ' 3-1 ' });
  assert.deepEqual(sheet, {
    id: sheet.id,
    activityId: 'a1',
    teamId: 'team-a',
    blankCode: '+2/1',
    taskCode: '3-1',
    state: 'awaiting-photo',
    reservedAt: '2026-12-03T10:00:00.000Z',
    expiresAt: '2026-12-03T10:10:00.000Z',
    submittedAt: null,
    rejectReason: null,
  });
  const verifier = new JoseIntakeTokens(key, issuer);
  assert.equal(await verifier.verifyUpload(ticket, new Date('2026-12-03T10:09:59.000Z')), sheet.id);
  await assert.rejects(verifier.verifyUpload(ticket, new Date('2026-12-03T10:10:00.000Z')));
  assert.equal(world.historyCalls, 1);

  await staff.exclude({ actorId: 'admin', tournamentId: request.tournamentId, memberId: rep.id, expectedVersion: 1 });
  await assert.rejects(service.requestTicket({ ...request, ...bonus(2) }), forbidden);
  assert.equal((await sheetRows()).length, 1);
});

test('a reservation needs a started tournament and an activity of this tournament', async (t) => {
  const { T2, request, service, staff, database, sheetRows } = await fixture(t);
  await staff.add({ actorId: 'admin', tournamentId: T2, userId: 'rep', roles: ['representative'] });
  await seedPlay(database, T2, { activities: {}, teams: { 'team-c': 'confirmed' } });
  await assert.rejects(
    service.requestTicket({ ...request, tournamentId: T2, teamId: 'team-c' }),
    isError('ACTIVITY_NOT_RUNNING'),
  );
  for (const status of ['registration-closed', 'finished']) {
    await database.transaction((sql) =>
      sql.query('UPDATE tournaments SET status = $2 WHERE id = $1', [request.tournamentId, status]),
    );
    await assert.rejects(service.requestTicket(request), isError('TOURNAMENT_NOT_STARTED'));
  }
  assert.deepEqual(await sheetRows(), []);
});

test('finishing the tournament waits for an admitted reservation and then refuses the next one', async (t) => {
  const { request, service, database, open, world, sheetRows } = await fixture(t);
  const entered = deferred();
  const release = deferred();
  world.historyHook = async () => {
    world.historyHook = async () => {};
    entered.resolve();
    await release.promise;
  };
  const reservation = Promise.allSettled([service.requestTicket(request)]);
  await entered.promise;
  const finishing = `finishing-${randomUUID()}`;
  const finish = Promise.allSettled([
    open({ application_name: finishing }).transaction((sql) =>
      sql.query("UPDATE tournaments SET status = 'finished' WHERE id = $1", [request.tournamentId]),
    ),
  ]);
  try {
    assert.equal(await waitsForLock(database, finishing), true, 'finishing must wait for the admitted reservation');
  } finally {
    release.resolve();
    await Promise.all([reservation, finish]);
  }
  assert.equal((await reservation)[0]!.status, 'fulfilled');
  assert.equal((await finish)[0]!.status, 'fulfilled');
  await assert.rejects(service.requestTicket({ ...request, ...bonus(2) }), isError('TOURNAMENT_NOT_STARTED'));
  assert.equal((await sheetRows()).length, 1);
});

test('two phones with the same blank and task: the second waits for the team lock and is refused', async (t) => {
  const context = await fixture(t);
  const { request, service, sheetRows } = context;
  const { waited, a, b } = await twoPhones(context, request, { ...request, actorId: 'rep2' });
  assert.equal(waited, true, 'second phone must wait for the team lock');
  assert.equal(a.status, 'fulfilled');
  assert.ok(b.status === 'rejected' && isError('BLANK_TAKEN')(b.reason));
  assert.equal((await sheetRows()).length, 1);
  await service.requestTicket({ ...request, ...bonus(2) });
  await service.requestTicket({ ...request, teamId: 'team-b' });
  await service.requestTicket({ ...request, activityId: 'a2', blankCode: 'attempt-1', taskCode: '6-6' });
  assert.equal((await sheetRows()).length, 4);
});

test('two phones with different blanks: the second waits and the game rules see the first in its history', async (t) => {
  const context = await fixture(t);
  const { request, sheetRows } = context;
  const first = { ...request, activityId: 'a2', blankCode: 'attempt-1', taskCode: '6-6' };
  const { waited, a, b } = await twoPhones(context, first, { ...first, actorId: 'rep2', blankCode: 'attempt-2' });
  assert.equal(waited, true, 'second phone must wait for the team lock');
  assert.equal(a.status, 'fulfilled');
  assert.ok(b.status === 'rejected' && rulesSay('consecutive_attempt')(b.reason));
  assert.equal((await sheetRows()).length, 1);
});

test('one blank code may repeat across tasks, as in domino attempts and crosses answers', async (t) => {
  const { request, service, sheetRows } = await fixture(t);
  await service.requestTicket({ ...request, activityId: 'a2', blankCode: 'attempt-1', taskCode: '6-6' });
  await service.requestTicket({ ...request, activityId: 'a2', blankCode: 'attempt-1', taskCode: '5-5' });
  await service.requestTicket({ ...request, activityId: 'a3', blankCode: 'answer', taskCode: 'A1' });
  await service.requestTicket({ ...request, activityId: 'a3', blankCode: 'answer', taskCode: 'A2' });
  await assert.rejects(
    service.requestTicket({ ...request, actorId: 'rep2', activityId: 'a3', blankCode: 'answer', taskCode: 'A2' }),
    isError('BLANK_TAKEN'),
  );
  assert.equal((await sheetRows()).length, 4);
});

test('a lost ticket response is recovered: the same representative gets a new ticket for the same reservation', async (t) => {
  const { iso, request, service, tick, world, sheetRows } = await fixture(t);
  const first = await service.requestTicket(request);
  const historyCalls = world.historyCalls;
  tick(60_000);
  const again = await service.requestTicket(request);
  assert.deepEqual(again.sheet, first.sheet);
  assert.notEqual(again.ticket, first.ticket);
  const verifier = new JoseIntakeTokens(key, issuer);
  const expiresAt = Date.parse(first.sheet.expiresAt);
  assert.equal(await verifier.verifyUpload(again.ticket, new Date(expiresAt - 1000)), first.sheet.id);
  await assert.rejects(verifier.verifyUpload(again.ticket, new Date(expiresAt)));
  assert.equal(world.historyCalls, historyCalls);
  await assert.rejects(service.requestTicket({ ...request, actorId: 'rep2' }), isError('BLANK_TAKEN'));
  const otherTask = await service.requestTicket({ ...request, ...bonus(2) });
  assert.notEqual(otherTask.sheet.id, first.sheet.id);
  await service.photoReady({ sheetId: first.sheet.id, photoId: 'p1', uploadedAt: iso(), sentAt: iso() });
  await assert.rejects(service.requestTicket(request), isError('BLANK_TAKEN'));
  tick(RESERVATION_MS);
  const taken = await service.requestTicket({ ...request, actorId: 'rep2', ...bonus(2) });
  assert.notEqual(taken.sheet.id, otherTask.sheet.id);
  assert.equal(taken.sheet.reservedAt, iso());
  assert.deepEqual(
    (await sheetRows()).map((row) => [row.id, row.state]),
    [
      [first.sheet.id, 'submitted'],
      [otherTask.sheet.id, 'rejected'],
      [taken.sheet.id, 'awaiting-photo'],
    ],
  );
});

test('an own expired reservation without a photo is extended, so a photo uploaded in time still counts', async (t) => {
  const { iso, request, service, tick, world, sheetRows, queued } = await fixture(t);
  const first = await service.requestTicket(request);
  tick(5 * 60 * 1000);
  const uploadedAt = iso();
  tick(20 * 60 * 1000);
  const historyCalls = world.historyCalls;
  const renewed = await service.requestTicket(request);
  assert.deepEqual(renewed.sheet, {
    ...first.sheet,
    expiresAt: new Date(Date.parse(iso()) + RESERVATION_MS).toISOString(),
  });
  assert.equal(world.historyCalls, historyCalls);
  const verifier = new JoseIntakeTokens(key, issuer);
  assert.equal(await verifier.verifyUpload(renewed.ticket, new Date(Date.parse(iso()) + 60_000)), first.sheet.id);
  await assert.rejects(service.requestTicket({ ...request, actorId: 'rep2' }), isError('BLANK_TAKEN'));
  const submitted = await service.photoReady({ sheetId: first.sheet.id, photoId: 'p1', uploadedAt, sentAt: iso() });
  assert.equal(submitted.state, 'submitted');
  assert.equal(submitted.submittedAt, uploadedAt);
  assert.deepEqual(
    (await sheetRows()).map((row) => [row.id, row.state]),
    [[first.sheet.id, 'submitted']],
  );
  assert.equal((await queued()).length, 1);
});

test('an expired unused reservation is released, its late photo is refused and an unreleased one still accepts it', async (t) => {
  const { iso, request, service, tick, sheetRows, queued } = await fixture(t);
  const old = await service.requestTicket(request);
  tick();
  const slow = await service.requestTicket({ ...request, ...bonus(2) });
  tick(RESERVATION_MS - 1001);
  await assert.rejects(service.requestTicket({ ...request, actorId: 'rep2' }), isError('BLANK_TAKEN'));
  tick(1);
  const fresh = await service.requestTicket({ ...request, actorId: 'rep2' });
  assert.deepEqual(
    (await sheetRows()).map((row) => [row.id, row.state]),
    [
      [old.sheet.id, 'rejected'],
      [slow.sheet.id, 'awaiting-photo'],
      [fresh.sheet.id, 'awaiting-photo'],
    ],
  );
  const late = await service.photoReady({ sheetId: old.sheet.id, photoId: 'p-old', uploadedAt: iso(), sentAt: iso() });
  assert.equal(late.state, 'rejected');
  assert.equal(late.rejectReason, 'reservation-expired');
  assert.equal(late.photoId, null);
  assert.equal(
    (await service.photoReady({ sheetId: fresh.sheet.id, photoId: 'p-new', uploadedAt: iso(), sentAt: iso() })).state,
    'submitted',
  );
  tick(RESERVATION_MS);
  assert.equal(
    (
      await service.photoReady({
        sheetId: slow.sheet.id,
        photoId: 'p-slow',
        uploadedAt: slow.sheet.reservedAt,
        sentAt: iso(),
      })
    ).state,
    'submitted',
  );
  await assert.rejects(service.requestTicket({ ...request, ...bonus(2) }), isError('BLANK_TAKEN'));
  assert.deepEqual((await queued()).map((row) => row.photoId).sort(), ['p-new', 'p-slow']);
});

test('a photo uploaded in time takes its blank back from a replacement without a photo, which shows the conflict', async (t) => {
  const { iso, T, request, service, tick, sheetRows, queued } = await fixture(t);
  const old = await service.requestTicket(request);
  tick(RESERVATION_MS);
  const fresh = await service.requestTicket({ ...request, actorId: 'rep2' });
  const delivery = { sheetId: old.sheet.id, photoId: 'p-old', uploadedAt: old.sheet.reservedAt };
  const taken = await service.photoReady({ ...delivery, sentAt: iso() });
  assert.deepEqual([taken.state, taken.submittedAt, taken.photoId], ['submitted', old.sheet.reservedAt, 'p-old']);
  assert.deepEqual(
    (await sheetRows()).map((row) => [row.id, row.state]),
    [
      [old.sheet.id, 'submitted'],
      [fresh.sheet.id, 'rejected'],
    ],
  );
  const mine = await service.listMine({ actorId: 'rep2', tournamentId: T, limit: null });
  assert.deepEqual([mine.items[0]!.state, mine.items[0]!.rejectReason], ['rejected', 'photo-conflict']);
  const replaced = await service.photoReady({
    sheetId: fresh.sheet.id,
    photoId: 'p-new',
    uploadedAt: fresh.sheet.reservedAt,
    sentAt: iso(),
  });
  assert.deepEqual([replaced.state, replaced.rejectReason, replaced.photoId], ['rejected', 'photo-conflict', null]);
  assert.deepEqual(await service.photoReady({ ...delivery, sentAt: iso() }), taken);
  assert.deepEqual(
    (await queued()).map((row) => [row.sheetId, row.photoId]),
    [[old.sheet.id, 'p-old']],
  );
});

test('a photo uploaded in time after the replacement was submitted stays on its sheet as a visible conflict', async (t) => {
  const { iso, T, request, service, tick, queued } = await fixture(t);
  const old = await service.requestTicket(request);
  tick(RESERVATION_MS);
  const fresh = await service.requestTicket({ ...request, actorId: 'rep2' });
  const kept = await service.photoReady({
    sheetId: fresh.sheet.id,
    photoId: 'p-new',
    uploadedAt: iso(),
    sentAt: iso(),
  });
  assert.equal(kept.state, 'submitted');
  const delivery = { sheetId: old.sheet.id, photoId: 'p-old', uploadedAt: old.sheet.reservedAt };
  const conflict = await service.photoReady({ ...delivery, sentAt: iso() });
  assert.deepEqual(
    [conflict.state, conflict.rejectReason, conflict.photoId, conflict.rejectedAt],
    ['rejected', 'photo-conflict', 'p-old', iso()],
  );
  tick();
  assert.deepEqual(await service.photoReady({ ...delivery, sentAt: iso() }), conflict);
  const mine = await service.listMine({ actorId: 'rep', tournamentId: T, limit: null });
  assert.deepEqual([mine.items[0]!.state, mine.items[0]!.rejectReason], ['rejected', 'photo-conflict']);
  assert.deepEqual(
    (await queued()).map((row) => row.photoId),
    ['p-new'],
  );
});

test('a photo uploaded in time for a released blank still obeys the team block and the finish', async (t) => {
  const { iso, request, service, tick, sheetRows, database } = await fixture(t);
  const old = await service.requestTicket(request);
  tick(RESERVATION_MS);
  const fresh = await service.requestTicket({ ...request, actorId: 'rep2' });
  await blockTeam(database, 'team-a');
  const blocked = await service.photoReady({
    sheetId: old.sheet.id,
    photoId: 'p-old',
    uploadedAt: old.sheet.reservedAt,
    sentAt: iso(),
  });
  assert.deepEqual([blocked.state, blocked.rejectReason], ['rejected', 'team-not-eligible']);
  const refused = await service.photoReady({
    sheetId: fresh.sheet.id,
    photoId: 'p-new',
    uploadedAt: iso(),
    sentAt: iso(),
  });
  assert.deepEqual([refused.state, refused.rejectReason], ['rejected', 'team-not-eligible']);
  assert.deepEqual(
    (await sheetRows()).map((row) => row.state),
    ['rejected', 'rejected'],
  );
});

test('photo ready is refused while the intake clock differs from the tournament clock by more than the allowed skew', async (t) => {
  const { iso, request, service, runtime, sheetRows } = await fixture(t);
  const { sheet } = await service.requestTicket(request);
  const shifted = (ms: number) => new Date(runtime.now().getTime() + ms).toISOString();
  for (const sentAt of [shifted(MAX_CLOCK_SKEW_MS + 1), shifted(-MAX_CLOCK_SKEW_MS - 1)])
    await assert.rejects(
      service.photoReady({ sheetId: sheet.id, photoId: 'p1', uploadedAt: iso(), sentAt }),
      isError('CLOCK_SKEW'),
    );
  assert.deepEqual(
    (await sheetRows()).map((row) => row.state),
    ['awaiting-photo'],
  );
  for (const [photoId, sentAt] of [
    ['p1', shifted(MAX_CLOCK_SKEW_MS)],
    ['p1', shifted(-MAX_CLOCK_SKEW_MS)],
  ] as const)
    assert.equal(
      (await service.photoReady({ sheetId: sheet.id, photoId, uploadedAt: iso(), sentAt })).state,
      'submitted',
    );
});

test('a sheet is submitted at its upload time, never before its reservation, and a late upload is refused', async (t) => {
  const { request, service, tick, queued, iso } = await fixture(t);
  const late = await service.requestTicket(request);
  tick(25 * 60 * 1000);
  const submitted = await service.photoReady({
    sheetId: late.sheet.id,
    photoId: 'p-late',
    uploadedAt: '2026-12-03T10:04:00.000Z',
    sentAt: iso(),
  });
  assert.equal(submitted.state, 'submitted');
  assert.equal(submitted.submittedAt, '2026-12-03T10:04:00.000Z');
  assert.equal((await queued())[0]!.submittedAt, '2026-12-03T10:04:00.000Z');
  const early = await service.requestTicket({ ...request, ...bonus(3) });
  const skewed = await service.photoReady({
    sheetId: early.sheet.id,
    photoId: 'p-early',
    uploadedAt: new Date(Date.parse(early.sheet.reservedAt) - 5000).toISOString(),
    sentAt: iso(),
  });
  assert.equal(skewed.state, 'submitted');
  assert.equal(skewed.submittedAt, early.sheet.reservedAt);
  assert.equal((await queued())[1]!.submittedAt, early.sheet.reservedAt);
  const after = await service.requestTicket({ ...request, ...bonus(2) });
  const refused = await service.photoReady({
    sheetId: after.sheet.id,
    photoId: 'p-after',
    uploadedAt: after.sheet.expiresAt,
    sentAt: iso(),
  });
  assert.equal(refused.state, 'rejected');
  assert.equal(refused.rejectReason, 'upload-outside-reservation');
  assert.equal(refused.rejectedAt, '2026-12-03T10:25:00.000Z');
  assert.equal(refused.submittedAt, null);
  assert.equal((await queued()).length, 2);
});

test('game rules see the activity game, the default bonus set and the live sheets of the team only', async (t) => {
  const { iso, request, service, tick, sheetRows } = await fixture(t);
  const expired = await service.requestTicket(request);
  tick(RESERVATION_MS);
  const first = await service.requestTicket({ ...request, ...bonus(2) });
  await service.photoReady({ sheetId: first.sheet.id, photoId: 'p1', uploadedAt: iso(), sentAt: iso() });
  tick();
  const retaken = await service.requestTicket({ ...request, actorId: 'rep2' });
  assert.notEqual(retaken.sheet.id, expired.sheet.id);
  await service.requestTicket({ ...request, teamId: 'team-b', blankCode: '+2/3', taskCode: '3-2' });
  await service.requestTicket({ ...request, activityId: 'a3', blankCode: 'answer', taskCode: 'A1' });
  const refused = (input: { blankCode: string; taskCode: string }, reason: string) =>
    assert.rejects(service.requestTicket({ ...request, ...input }), rulesSay(reason));
  await refused({ blankCode: '+2/4', taskCode: '3-2' }, 'task_already_submitted');
  await refused({ blankCode: '+2/1', taskCode: '3-5' }, 'blank_already_used');
  await refused({ blankCode: '+2/4', taskCode: '9-9' }, 'unknown_task');
  await refused({ blankCode: 'x4/3', taskCode: '3-5' }, 'unknown_blank');
  await refused({ blankCode: 'attempt-1', taskCode: '3-5' }, 'unknown_blank');
  await service.requestTicket({ ...request, blankCode: 'x4/2', taskCode: '5-8' });
  assert.equal((await sheetRows()).filter((row) => row.id === expired.sheet.id && row.state === 'rejected').length, 1);
  assert.equal((await sheetRows()).length, 6);
});

test('game rules see jury verdicts of the team sheets, so a solved domino tile takes no second attempt', async (t) => {
  const { iso, request, service, database, tick } = await fixture(t);
  const domino = (blankCode: string, taskCode: string, teamId = 'team-a') =>
    service.requestTicket({ ...request, activityId: 'a2', teamId, blankCode, taskCode });
  const submit = async (blankCode: string, taskCode: string, teamId = 'team-a') => {
    const { sheet } = await domino(blankCode, taskCode, teamId);
    await service.photoReady({
      sheetId: sheet.id,
      photoId: `p-${teamId}-${taskCode}`,
      uploadedAt: iso(),
      sentAt: iso(),
    });
    tick();
    return sheet.id;
  };
  const missed = await submit('attempt-1', '5-5');
  const solved = await submit('attempt-1', '6-6');
  const other = await submit('attempt-1', '4-4', 'team-b');
  await assert.rejects(domino('attempt-2', '6-6'), rulesSay('consecutive_attempt'));
  await checkSheet(database, solved, 'correct');
  await checkSheet(database, missed, 'wrong');
  await checkSheet(database, other, 'correct');
  await assert.rejects(domino('attempt-2', '6-6'), rulesSay('task_already_solved'));
  await domino('attempt-2', '5-5');
  await assert.rejects(domino('attempt-1', '5-5'), isError('BLANK_TAKEN'));
  await domino('attempt-1', '4-4');
});

test('a team cannot hold more than the bounded number of sheets in one activity', async (t) => {
  const { T, request, database, service } = await fixture(t);
  await database.transaction((sql) =>
    sql.query(
      `INSERT INTO answer_sheets (id, tournament_id, activity_id, team_id, blank_code, task_code, requested_by, state,
         reserved_at, expires_at, photo_id, submitted_at)
       SELECT 'old-' || g, $1, 'a1', 'team-a', 'X' || g, '1', 'rep', 'submitted',
         now() - interval '1 hour', now(), 'photo-' || g, now() - interval '1 hour'
       FROM generate_series(1, $2::int - 1) g`,
      [T, MAX_TEAM_SHEETS],
    ),
  );
  await service.requestTicket(request);
  await assert.rejects(service.requestTicket({ ...request, ...bonus(2) }), isError('SHEET_LIMIT_REACHED'));
  await service.requestTicket({ ...request, teamId: 'team-b' });
});

test('photo ready submits the sheet and queues it for review in the same transaction, once', async (t) => {
  const { iso, T, request, service, world, tick, queued, sheetRows } = await fixture(t);
  const { sheet } = await service.requestTicket(request);
  world.queueFailure = new Error('review queue unavailable');
  await assert.rejects(
    service.photoReady({ sheetId: sheet.id, photoId: 'p1', uploadedAt: iso(), sentAt: iso() }),
    /review queue unavailable/,
  );
  assert.deepEqual(await queued(), []);
  assert.equal((await sheetRows())[0]!.state, 'awaiting-photo');
  world.queueFailure = null;
  tick();
  const submitted = await service.photoReady({ sheetId: sheet.id, photoId: 'p1', uploadedAt: iso(), sentAt: iso() });
  assert.equal(submitted.state, 'submitted');
  assert.equal(submitted.photoId, 'p1');
  assert.equal(submitted.submittedAt, '2026-12-03T10:00:01.000Z');
  assert.deepEqual(
    await service.photoReady({ sheetId: sheet.id, photoId: 'p1', uploadedAt: iso(), sentAt: iso() }),
    submitted,
  );
  const rows = await queued();
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], {
    sheetId: sheet.id,
    tournamentId: T,
    activityId: 'a1',
    teamId: 'team-a',
    blankCode: '+2/1',
    taskCode: '3-1',
    photoId: 'p1',
    submittedAt: '2026-12-03T10:00:01.000Z',
  });
  await assert.rejects(
    service.photoReady({ sheetId: sheet.id, photoId: 'p2', uploadedAt: iso(), sentAt: iso() }),
    isError('PHOTO_CONFLICT'),
  );
  await assert.rejects(
    service.photoReady({ sheetId: 'missing', photoId: 'p1', uploadedAt: iso(), sentAt: iso() }),
    isError('SHEET_NOT_FOUND'),
  );
  tick(2 * RESERVATION_MS);
  await assert.rejects(service.requestTicket(request), isError('BLANK_TAKEN'));
  assert.equal((await queued()).length, 1);
});

test('concurrent repeated photo ready calls from intake copies queue the sheet only once', async (t) => {
  const { iso, request, service, another, world, queued } = await fixture(t);
  const { sheet } = await service.requestTicket(request);
  const copies = 4;
  let inside = 0;
  const allInside = deferred();
  world.canPlayHook = async () => {
    if (++inside === copies) allInside.resolve();
    await allInside.promise;
  };
  const results = await Promise.all(
    Array.from({ length: copies }, () =>
      another().photoReady({ sheetId: sheet.id, photoId: 'p1', uploadedAt: iso(), sentAt: iso() }),
    ),
  );
  assert.ok(results.every((result) => result.state === 'submitted' && result.photoId === 'p1'));
  assert.equal(inside, copies);
  assert.equal((await queued()).length, 1);
});

test('a team blocked in the middle of a submission gets the sheet rejected instead of queued', async (t) => {
  const { iso, T, request, service, world, queued, database } = await fixture(t);
  const checked = deferred();
  const gate = deferred();
  world.canPlayHook = async () => {
    world.canPlayHook = async () => {};
    checked.resolve();
    await gate.promise;
  };
  const reservation = Promise.allSettled([service.requestTicket(request)]);
  await checked.promise;
  await blockTeam(database, 'team-a');
  gate.resolve();
  const [reserved] = await reservation;
  assert.ok(reserved?.status === 'fulfilled');
  const sheetId = reserved.value.sheet.id;
  const rejected = await service.photoReady({ sheetId, photoId: 'p1', uploadedAt: iso(), sentAt: iso() });
  assert.equal(rejected.state, 'rejected');
  assert.equal(rejected.rejectReason, 'team-not-eligible');
  assert.equal(rejected.photoId, 'p1');
  assert.deepEqual(await service.photoReady({ sheetId, photoId: 'p1', uploadedAt: iso(), sentAt: iso() }), rejected);
  assert.deepEqual(await queued(), []);
  const mine = await service.listMine({ actorId: 'rep', tournamentId: T, limit: null });
  assert.equal(mine.items[0]!.state, 'rejected');
  assert.equal(mine.items[0]!.rejectReason, 'team-not-eligible');
  await assert.rejects(service.requestTicket({ ...request, ...bonus(2) }), isError('TEAM_NOT_ELIGIBLE'));
});

test('a representative sees only own latest sheets without tasks, answers, verdicts or points', async (t) => {
  const { T, request, service, tick } = await fixture(t);
  for (const n of [1, 2, 3]) {
    await service.requestTicket({ ...request, ...bonus(n) });
    tick();
  }
  await service.requestTicket({ ...request, actorId: 'rep2', ...bonus(4) });
  const mine = await service.listMine({ actorId: 'rep', tournamentId: T, limit: null });
  assert.deepEqual(
    mine.items.map((item) => item.blankCode),
    ['+2/3', '+2/2', '+2/1'],
  );
  for (const item of mine.items) {
    assert.deepEqual(Object.keys(item).sort(), [
      'activityId',
      'blankCode',
      'expiresAt',
      'id',
      'rejectReason',
      'reservedAt',
      'state',
      'submittedAt',
      'taskCode',
      'teamId',
    ]);
  }
  assert.deepEqual(
    (await service.listMine({ actorId: 'rep', tournamentId: T, limit: '2' })).items.map((item) => item.blankCode),
    ['+2/3', '+2/2'],
  );
  assert.deepEqual(
    (await service.listMine({ actorId: 'rep2', tournamentId: T, limit: '100' })).items.map((i) => i.blankCode),
    ['+2/4'],
  );
  await assert.rejects(service.listMine({ actorId: 'jury', tournamentId: T, limit: null }), forbidden);
  for (const limit of ['0', '101', '-1', '1.5', 'x', ''])
    await assert.rejects(service.listMine({ actorId: 'rep', tournamentId: T, limit }), isError('INVALID_INPUT'));
});

test('representative HTTP trusts only the session principal and maps refusals to statuses', async (t) => {
  const { T, service, sheetRows } = await fixture(t);
  const routes = createSubmissionRoutes(service);
  const body = { teamId: 'team-a', ...bonus(1), actorId: 'admin', requestedBy: 'admin' };
  const base = { method: 'POST', url: `/tournaments/${T}/activities/a1/sheets`, principal: { userId: 'rep' }, body };
  assert.equal((await routes({ ...base, principal: null })).status, 401);
  const created = await routes(base);
  assert.equal(created.status, 201);
  assert.equal((created.body as { sheet: { state: string } }).sheet.state, 'awaiting-photo');
  assert.equal(typeof (created.body as { ticket: unknown }).ticket, 'string');
  assert.equal((await sheetRows())[0]!.requested_by, 'rep');
  const again = await routes(base);
  assert.equal(again.status, 201);
  assert.equal(
    (again.body as { sheet: { id: string } }).sheet.id,
    (created.body as { sheet: { id: string } }).sheet.id,
  );
  assert.deepEqual((await routes({ ...base, principal: { userId: 'rep2' } })).body, {
    code: 'BLANK_TAKEN',
    message: 'This blank is already reserved or submitted.',
  });
  assert.equal((await routes({ ...base, principal: { userId: 'jury' } })).status, 403);
  assert.equal((await routes({ ...base, body: { ...body, ...bonus(2), teamId: 'pending' } })).status, 409);
  assert.equal((await routes({ ...base, url: `/tournaments/${T}/activities/a9/sheets` })).status, 409);
  for (const invalid of [undefined, null, [], 'text', {}, { ...body, blankCode: '' }])
    assert.equal((await routes({ ...base, body: invalid })).status, 400);
  assert.equal((await routes({ ...base, method: 'GET' })).status, 405);
  const mine = { method: 'GET', url: `/tournaments/${T}/sheets/mine`, principal: { userId: 'rep' } };
  assert.equal(((await routes(mine)).body as { items: unknown[] }).items.length, 1);
  assert.equal((await routes({ ...mine, url: `${mine.url}?limit=0` })).status, 400);
  assert.equal((await routes({ ...mine, principal: null })).status, 401);
  assert.equal((await routes({ ...mine, method: 'POST' })).status, 405);
  assert.equal((await routes({ ...mine, url: '/tournaments/%XX/sheets/mine' })).status, 400);
  assert.equal((await routes({ ...mine, url: `/tournaments/${T}/sheets` })).status, 404);
  assert.deepEqual((await routes({ ...base, body: { ...body, blankCode: '+2/3' } })).body, {
    code: 'RULES_REJECTED',
    message: 'task_already_submitted',
  });
  const failing = (error: Error): SubmissionTransaction => ({
    run: async () => {
      throw error;
    },
  });
  const tickets = new JoseUploadTickets(key, issuer);
  const runtime = { newId: randomUUID, now: () => new Date() };
  await assert.rejects(
    createSubmissionRoutes(new SubmissionService(failing(new Error('database unavailable')), tickets, runtime))(base),
    /database unavailable/,
  );
  await assert.rejects(
    createSubmissionRoutes(
      new SubmissionService(failing(new StaffError('INVALID_INPUT', 'broken integration')), tickets, runtime),
    )(base),
    /broken integration/,
  );
});

test('internal photo ready route requires the service key, is idempotent and refuses rejected sheets', async (t) => {
  const { request, service, database, queued, iso, runtime } = await fixture(t);
  assert.throws(() => createInternalSheetRoutes(service, 'short'), /at least 32/);
  const internal = createInternalSheetRoutes(service, serviceKey);
  const { sheet } = await service.requestTicket(request);
  const base = {
    method: 'POST',
    url: `/internal/sheets/${sheet.id}/photo`,
    body: { photoId: 'p1', uploadedAt: sheet.reservedAt, sentAt: iso() },
    serviceKey,
  };
  for (const supplied of [null, '', 'k'.repeat(39), 'x'.repeat(40)])
    assert.deepEqual(await internal({ ...base, serviceKey: supplied }), {
      status: 403,
      body: { code: 'SERVICE_AUTH_REQUIRED' },
    });
  assert.deepEqual(await internal(base), { status: 200, body: { sheetId: sheet.id, state: 'submitted' } });
  assert.deepEqual(await internal(base), { status: 200, body: { sheetId: sheet.id, state: 'submitted' } });
  assert.equal((await queued()).length, 1);
  assert.equal((await internal({ ...base, body: { ...base.body, photoId: 'p2' } })).status, 409);
  const missing = await internal({ ...base, url: '/internal/sheets/missing/photo' });
  assert.equal(missing.status, 409);
  const skewed = await internal({ ...base, body: { ...base.body, sentAt: '2026-12-03T09:00:00.000Z' } });
  assert.deepEqual([skewed.status, (skewed.body as { code: string }).code], [503, 'CLOCK_SKEW']);
  assert.equal((missing.body as { code: string }).code, 'SHEET_NOT_FOUND');
  const other = await service.requestTicket({ ...request, teamId: 'team-b' });
  await blockTeam(database, 'team-b');
  assert.deepEqual(await internal({ ...base, url: `/internal/sheets/${other.sheet.id}/photo` }), {
    status: 409,
    body: { code: 'SHEET_REJECTED', reason: 'team-not-eligible' },
  });
  for (const body of [undefined, null, [], {}, { photoId: '' }, { photoId: 5 }])
    assert.equal((await internal({ ...base, body })).status, 400);
  assert.equal((await internal({ ...base, url: '/internal/sheets/%XX/photo' })).status, 400);
  assert.equal((await internal({ ...base, url: '/internal/other' })).status, 404);
  assert.equal((await internal({ ...base, method: 'GET' })).status, 405);
  const broken = new SubmissionService(
    {
      run: async () => {
        throw new Error('database unavailable');
      },
    },
    new JoseUploadTickets(key, issuer),
    runtime,
  );
  await assert.rejects(createInternalSheetRoutes(broken, serviceKey)(base), /database unavailable/);
  const raced = new SubmissionService(
    {
      run: async () => {
        throw new SubmissionError('SHEET_CHANGED', 'Sheet is no longer awaiting a photo.');
      },
    },
    new JoseUploadTickets(key, issuer),
    runtime,
  );
  const retry = await createInternalSheetRoutes(raced, serviceKey)(base);
  assert.equal(retry.status, 503);
  assert.equal((retry.body as { code: string }).code, 'SHEET_CHANGED');
});

test('storage refuses stale updates and duplicate live blanks and keeps unrelated SQL failures', async (t) => {
  const { request, store, service, runtime } = await fixture(t);
  const { sheet } = await service.requestTicket(request);
  const stored = (await store.run(({ sheets }) => sheets.find(sheet.id)))!;
  const submitted = stored.receivePhoto({
    photoId: 'p1',
    uploadedAt: runtime.now(),
    decidedAt: runtime.now(),
    teamCanPlay: true,
    activityFinishedAt: null,
  }).sheet;
  await store.run(({ sheets }) => sheets.update(submitted));
  await assert.rejects(
    store.run(({ sheets }) => sheets.update(submitted)),
    isError('SHEET_CHANGED'),
  );
  const duplicate = AnswerSheet.reserve({ ...request, id: 'dup', requestedBy: 'rep', at: runtime.now() });
  await assert.rejects(
    store.run(({ sheets }) => sheets.insert(duplicate)),
    isError('BLANK_TAKEN'),
  );
  const padded = AnswerSheet.restore({ ...duplicate.snapshot(), blankCode: ' padded' });
  await assert.rejects(
    store.run(({ sheets }) => sheets.insert(padded)),
    (error: unknown) => (error as { code?: string }).code === '23514',
  );
  assert.throws(
    () =>
      stored.receivePhoto({
        photoId: '',
        uploadedAt: runtime.now(),
        decidedAt: runtime.now(),
        teamCanPlay: true,
        activityFinishedAt: null,
      }),
    isError('INVALID_INPUT'),
  );
  assert.throws(() => submitted.release(runtime.now()), isError('BLANK_TAKEN'));
});

test('reservation rejects invalid identifiers and codes before writing anything', async (t) => {
  const { T, request, service, sheetRows, world, iso } = await fixture(t);
  for (const field of ['activityId', 'teamId'] as const)
    for (const value of [undefined, null, 42, '', '  ', 'x'.repeat(201)])
      await assert.rejects(service.requestTicket({ ...request, [field]: value }), isError('INVALID_INPUT'));
  for (const field of ['blankCode', 'taskCode'] as const)
    for (const value of [undefined, 42, '', '  ', 'x'.repeat(41), 'a\nb', 'a\0b'])
      await assert.rejects(service.requestTicket({ ...request, [field]: value }), isError('INVALID_INPUT'));
  await assert.rejects(service.requestTicket({ ...request, tournamentId: '' }), isError('INVALID_INPUT'));
  await assert.rejects(service.requestTicket({ ...request, actorId: ' ' }), isError('INVALID_INPUT'));
  await assert.rejects(service.listMine({ actorId: 'rep', tournamentId: '', limit: null }), isError('INVALID_INPUT'));
  await assert.rejects(service.listMine({ actorId: '', tournamentId: T, limit: null }), isError('INVALID_INPUT'));
  for (const input of [
    { sheetId: '', photoId: 'p1', uploadedAt: '2026-12-03T10:00:00.000Z', sentAt: iso() },
    { sheetId: 's1', photoId: undefined, uploadedAt: '2026-12-03T10:00:00.000Z', sentAt: iso() },
    { sheetId: 's1', photoId: 'p1', uploadedAt: undefined, sentAt: iso() },
    { sheetId: 's1', photoId: 'p1', uploadedAt: '2026-12-03T10:00:00.000Z', sentAt: undefined },
    { sheetId: 's1', photoId: 'p1', uploadedAt: '2026-12-03 10:00:00', sentAt: iso() },
    { sheetId: 's1', photoId: 'p1', uploadedAt: '2026-13-45T10:00:00Z', sentAt: iso() },
  ])
    await assert.rejects(service.photoReady(input), isError('INVALID_INPUT'));
  assert.deepEqual(await sheetRows(), []);
  assert.equal(world.historyCalls, 0);
});

async function finishActivity(database: PostgresDatabase, activityId: string, at: Date): Promise<void> {
  await database.transaction(async (sql) => {
    await sql.query("UPDATE activities SET status = 'finished' WHERE id = $1", [activityId]);
    await sql.query(
      `INSERT INTO activity_journal (activity_id, actor_id, at, from_status, to_status)
       VALUES ($1, 'admin', $2, 'running', 'finished')`,
      [activityId, at],
    );
  });
}

test('game rules see the bonus set the author chose for the activity', async (t) => {
  const { database, request, service } = await fixture(t);
  await database.transaction((sql) =>
    sql.query(`UPDATE activities SET bonuses = '[{"operation":"multiply","value":5,"count":1}]' WHERE id = 'a1'`),
  );
  const taken = await service.requestTicket({ ...request, blankCode: 'x5/1', taskCode: '5-8' });
  assert.equal(taken.sheet.blankCode, 'x5/1');
  await assert.rejects(service.requestTicket(request), rulesSay('unknown_blank'));
});

test('after the finish no blank is reserved, a photo taken before it still counts and a later one is refused', async (t) => {
  const { database, iso, request, service, tick, queued } = await fixture(t);
  const before = await service.requestTicket(request);
  const after = await service.requestTicket({ ...request, ...bonus(2) });
  tick();
  const takenBefore = iso();
  tick();
  await finishActivity(database, 'a1', new Date(iso()));
  await assert.rejects(service.requestTicket({ ...request, ...bonus(3) }), isError('ACTIVITY_NOT_RUNNING'));
  tick();
  const counted = await service.photoReady({
    sheetId: before.sheet.id,
    photoId: 'p1',
    uploadedAt: takenBefore,
    sentAt: iso(),
  });
  assert.equal(counted.state, 'submitted');
  const refused = await service.photoReady({
    sheetId: after.sheet.id,
    photoId: 'p2',
    uploadedAt: iso(),
    sentAt: iso(),
  });
  assert.equal(refused.state, 'rejected');
  assert.equal(refused.rejectReason, 'activity-finished');
  assert.deepEqual(
    (await queued()).map((sheet) => sheet.sheetId),
    [before.sheet.id],
  );
  assert.deepEqual(
    await service.photoReady({ sheetId: after.sheet.id, photoId: 'p2', uploadedAt: iso(), sentAt: iso() }),
    refused,
  );
});

test('finishing the activity waits for a reservation that holds it, and the next reservation is refused', async (t) => {
  const { open, request, service, world } = await fixture(t);
  const reading = deferred();
  const release = deferred();
  world.historyHook = async () => {
    reading.resolve();
    await release.promise;
  };
  const reserving = service.requestTicket(request);
  const reserved = Promise.allSettled([reserving]);
  await reading.promise;
  world.historyHook = async () => {};
  const finisher = open({ application_name: 'activity-finisher' });
  const finishing = finisher.transaction((sql) =>
    sql.query("UPDATE activities SET status = 'finished' WHERE id = 'a1' RETURNING id"),
  );
  const finished = Promise.allSettled([finishing]);
  try {
    assert.equal(await waitsForLock(finisher, 'activity-finisher'), true, 'finish must wait for the reservation');
  } finally {
    release.resolve();
    await Promise.all([reserved, finished]);
  }
  assert.equal((await reserving).sheet.state, 'awaiting-photo');
  assert.equal((await finishing).rows.length, 1);
  await assert.rejects(service.requestTicket({ ...request, ...bonus(2) }), isError('ACTIVITY_NOT_RUNNING'));
});

test('finishing the activity waits for a photo being accepted, and the accepted sheet stays in the queue', async (t) => {
  const { open, request, service, world, iso, queued } = await fixture(t);
  const { sheet } = await service.requestTicket(request);
  const queuing = deferred();
  const release = deferred();
  world.enqueueHook = async () => {
    queuing.resolve();
    await release.promise;
  };
  const accepting = service.photoReady({ sheetId: sheet.id, photoId: 'p1', uploadedAt: iso(), sentAt: iso() });
  const accepted = Promise.allSettled([accepting]);
  await queuing.promise;
  const finisher = open({ application_name: 'photo-finisher' });
  const finishing = finisher.transaction((sql) =>
    sql.query("UPDATE activities SET status = 'finished' WHERE id = 'a1' RETURNING id"),
  );
  const finished = Promise.allSettled([finishing]);
  try {
    assert.equal(await waitsForLock(finisher, 'photo-finisher'), true, 'finish must wait for the photo');
  } finally {
    release.resolve();
    await Promise.all([accepted, finished]);
  }
  assert.equal((await accepting).state, 'submitted');
  assert.equal((await finishing).rows.length, 1);
  assert.deepEqual(
    (await queued()).map((row) => row.sheetId),
    [sheet.id],
  );
});
