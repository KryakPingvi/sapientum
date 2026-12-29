import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { databaseClock } from '../../apps/api/dist/src/infrastructure/postgres.js';
import {
  ClockWatch,
  DeliveryControl,
  IntakeService,
  JoseIntakeTokens,
  OutboxDispatcher,
  PostgresIntakeStore,
  createIntakeRoutes,
  createInternalDeliveryRoutes,
  readClock,
} from '../../apps/api/dist/src/modules/intake/index.js';
import { gate, testSchema } from '../../apps/api/dist/tests/database.js';
import { finishActivity, reviewItems } from '../../apps/api/dist/tests/playing-world.js';
import { migrate } from './database.mjs';
import { intakeMigrations } from './intake-service.mjs';
import { createIntakeHandler } from './intake-http.mjs';
import { SHEET_ISSUER, createTournamentService } from './tournament-service.mjs';

const serviceKey = 'i'.repeat(40);
const sheets = { sheetKey: randomBytes(32), intakeServiceKey: serviceKey };
const identity = {
  accounts: { exists: async () => true },
  authenticator: { authenticate: async (userId) => ({ userId }) },
};

function post(service, accessToken, url, body) {
  return service.find(url)({ method: 'POST', url, accessToken, body });
}

async function reserve(service, game, team = 1) {
  const result = await post(service, 'rep', `/tournaments/${game}/activities/${game}-bonuses/sheets`, {
    teamId: `${game}-team-${team}`,
    blankCode: '+2/1',
    taskCode: '3-1',
  });
  assert.equal(result.status, 201);
  return result.body;
}

function notify(service, { sheetId, photoId, uploadedAt, earliestUploadedAt }) {
  const url = `/internal/sheets/${sheetId}/photo`;
  return service.internal(url)({
    serviceKey,
    method: 'POST',
    url,
    body: { photoId, uploadedAt: uploadedAt.toISOString(), earliestUploadedAt: earliestUploadedAt.toISOString() },
  });
}

test('a tournament replica 3 s behind can finish or receive the photo and the jury gets the timely sheet once', async (t) => {
  const { database, open } = await testSchema(t);
  const slow = await createTournamentService(database, identity, sheets);
  const normal = await createTournamentService(open(), identity, sheets, []);
  const dbNow = () => database.read(databaseClock);
  const onReplica = async (service, operation) => {
    if (service === normal) return operation();
    t.mock.timers.enable({ apis: ['Date'], now: (await dbNow()).getTime() - 3000 });
    try {
      return await operation();
    } finally {
      t.mock.timers.reset();
    }
  };
  const expected = [];
  for (const [game, writer, receiver] of [
    ['game', slow, normal],
    ['check-game', normal, slow],
  ]) {
    const early = await reserve(normal, game);
    const late = await reserve(normal, game, 2);
    const readings = [];
    for (const replica of [slow, normal]) {
      const askedAt = await dbNow();
      const url = '/internal/clock';
      const answer = await onReplica(replica, () => replica.internal(url)({ url, method: 'GET', serviceKey }));
      const answeredAt = await dbNow();
      const tournamentAt = new Date(answer.body.now);
      assert.ok(askedAt <= tournamentAt && tournamentAt <= answeredAt);
      readings.push(readClock({ askedAt, answeredAt, tournamentAt }));
    }
    const watch = new ClockWatch({ read: async () => readings }, () => new Date());
    await watch.check();
    const before = await dbNow();
    const result = await onReplica(writer, () =>
      post(writer, 'organizer', `/tournaments/${game}/activities/${game}-bonuses/status`, { status: 'finished' }),
    );
    assert.equal(result.status, 200);
    const after = await dbNow();
    const {
      rows: [{ at }],
    } = await database.read((sql) =>
      sql.query("SELECT at FROM activity_journal WHERE activity_id = $1 AND to_status = 'finished'", [
        `${game}-bonuses`,
      ]),
    );
    assert.ok(before <= at && at <= after);
    const deliver = (sheetId, uploadedAt) =>
      onReplica(receiver, () =>
        notify(receiver, { sheetId, photoId: sheetId, uploadedAt, earliestUploadedAt: watch.earliest(uploadedAt) }),
      );
    const timely = new Date(at.getTime() - 100);
    assert.equal((await deliver(early.sheet.id, timely)).status, 200);
    assert.equal((await deliver(early.sheet.id, timely)).status, 200);
    assert.equal((await deliver(late.sheet.id, new Date(at.getTime() + 3000))).body.reason, 'activity-finished');
    expected.push(early.sheet.id);
  }
  assert.deepEqual((await reviewItems(database)).map((item) => item.sheetId).sort(), expected.sort());
});

test('rollback closes uploads before waiting for a pending PUT and draining its borderline photo on the current version', async (t) => {
  const { database } = await testSchema(t);
  const tournament = await createTournamentService(database, identity, sheets, [['game', 'Game']]);
  const { sheet, ticket } = await reserve(tournament, 'game');
  const intake = (await testSchema(t)).database;
  await migrate(intake, intakeMigrations);
  const store = new PostgresIntakeStore(intake);
  const finish = new Date(Date.now() + 1000);
  const now = () => new Date(finish.getTime() + 20);
  const clocks = new ClockWatch({ read: async () => [{ offsetMs: -40, errorMs: 0 }] }, now);
  await clocks.check();
  const service = new IntakeService(
    store,
    new JoseIntakeTokens(sheets.sheetKey, SHEET_ISSUER),
    { newId: randomUUID, now },
    clocks,
  );
  const internal = createInternalDeliveryRoutes(new DeliveryControl(store), clocks, serviceKey);
  const routes = createIntakeRoutes(service);
  const started = gate();
  const release = gate();
  async function* paused(body) {
    started.open();
    await release.opened;
    yield* body;
  }
  const handler = createIntakeHandler((req) => routes({ ...req, body: paused(req.body) }), {
    pageOrigins: [],
    internal,
  });
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    release.open();
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const put = () =>
    fetch(`${origin}/sheets/${sheet.id}/photo`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${ticket}` },
      body: Buffer.from([0xff, 0xd8, 0xff]),
    });
  const drain = async () =>
    (
      await fetch(origin + '/internal/uploads/drain', {
        method: 'POST',
        headers: { 'X-Service-Key': serviceKey },
      })
    ).json();
  const pending = put();
  await Promise.race([
    started.opened,
    pending.then((response) => assert.fail(`PUT ended early with ${response.status}`)),
  ]);
  assert.deepEqual(await drain(), { activeUploads: 1 });
  assert.equal((await store.summary(10)).waiting, 0);
  assert.equal((await put()).status, 503);
  await finishActivity(database, 'game-bonuses', finish);
  release.open();
  assert.equal((await pending).status, 201);
  assert.deepEqual(await drain(), { activeUploads: 0 });
  assert.equal((await store.summary(10)).waiting, 1);
  const dispatcher = new OutboxDispatcher(store, {
    budgetMs: 1500,
    photoReady: async (photo) => {
      assert.equal(photo.uploadedAt.getTime() - finish.getTime(), 20);
      assert.equal(photo.earliestUploadedAt.getTime() - finish.getTime(), -20);
      return (await notify(tournament, photo)).body.state === 'submitted' ? 'accepted' : 'rejected';
    },
  });
  assert.equal((await dispatcher.dispatchOnce()).accepted, 1);
  assert.deepEqual(await store.summary(10), { waiting: 0, stalled: 0, items: [] });
  assert.equal((await put()).status, 503);
  assert.deepEqual(
    (await reviewItems(database)).map((item) => item.sheetId),
    [sheet.id],
  );
});

for (const dispatchWhileReading of [false, true])
  test(
    'a faster retry after the finish preserves the first upload time ' +
      (dispatchWhileReading ? 'with an active dispatcher' : 'before dispatch'),
    async (t) => {
      const { database } = await testSchema(t);
      const tournament = await createTournamentService(database, identity, sheets, [['game', 'Game']]);
      const { sheet, ticket } = await reserve(tournament, 'game');
      const db = await testSchema(t);
      await migrate(db.database, intakeMigrations);
      const store = new PostgresIntakeStore(db.database);
      const started = gate();
      const release = gate();
      const finish = new Date(Date.now() + 1000);
      async function* pause(body) {
        started.open();
        await release.opened;
        yield* body;
      }
      const server = async (database, delta, slow) => {
        const intake = new IntakeService(
          new PostgresIntakeStore(database),
          new JoseIntakeTokens(sheets.sheetKey, SHEET_ISSUER),
          { newId: randomUUID, now: () => new Date(finish.getTime() + delta) },
          { earliest: (at) => at },
        );
        const routes = createIntakeRoutes(intake);
        const host = createServer(
          createIntakeHandler(slow ? (req) => routes({ ...req, body: pause(req.body) }) : routes, { pageOrigins: [] }),
        );
        await new Promise((resolve) => host.listen(0, '127.0.0.1', resolve));
        t.after(() => {
          host.closeAllConnections();
          host.close();
        });
        return 'http://127.0.0.1:' + host.address().port + '/sheets/' + sheet.id + '/photo';
      };
      t.after(release.open);
      const primary = await server(db.database, -100, true);
      const secondary = await server(db.open(), 200, false);
      const put = (url) =>
        fetch(url, {
          method: 'PUT',
          headers: { Authorization: 'Bearer ' + ticket },
          body: Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3]),
        }).then(async (r) => [r.status, await r.json()]);
      const first = put(primary);
      await Promise.race([
        started.opened,
        first.then(([status]) => assert.fail(`First PUT ended early with ${status}`)),
      ]);
      await finishActivity(database, 'game-bonuses', finish);
      const second = await put(secondary);
      assert.equal(second[0], 201);
      const delivered = [];
      const dispatcher = new OutboxDispatcher(store, {
        budgetMs: 1500,
        photoReady: async (p) => {
          const answer = await notify(tournament, p);
          delivered.push([p.uploadedAt - finish, p.earliestUploadedAt - finish, answer.status]);
          return answer.status === 200 ? 'accepted' : 'rejected';
        },
      });
      if (dispatchWhileReading) {
        await dispatcher.dispatchOnce();
        assert.deepEqual(delivered, []);
        assert.equal((await store.summary(10)).waiting, 1);
      }
      release.open();
      const original = await first;
      assert.equal(original[0], 200);
      assert.deepEqual(original[1], second[1]);
      assert.equal((await dispatcher.dispatchOnce()).accepted, 1);
      assert.deepEqual(delivered, [[-100, -100, 200]]);
      assert.deepEqual(await store.summary(10), { waiting: 0, stalled: 0, items: [] });
      const { rows } = await database.read((sql) =>
        sql.query('SELECT state,reject_reason FROM answer_sheets WHERE id=$1', [sheet.id]),
      );
      assert.deepEqual(rows, [{ state: 'submitted', reject_reason: null }]);
      assert.deepEqual(
        (await reviewItems(database)).map((item) => item.sheetId),
        [sheet.id],
      );
    },
  );

for (const [task, expected] of [
  ['6-6', 201],
  ['6-5', 409],
])
  test('Domino must check real reservation order for tile ' + task, async (t) => {
    const { database, open } = await testSchema(t);
    const one = await createTournamentService(database, identity, sheets, [['game', 'Game']]);
    const two = await createTournamentService(open(), identity, sheets, []);
    const reserveDomino = (server, taskCode, blankCode) =>
      post(server, 'rep', '/tournaments/game/activities/game-domino/sheets', {
        teamId: 'game-team-1',
        taskCode,
        blankCode,
      });
    const first = await reserveDomino(one, '6-6', 'attempt-1');
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() - 3000 });
    const second = await reserveDomino(two, '6-5', 'attempt-1').finally(() => t.mock.timers.reset());
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    assert.ok(second.body.sheet.reservedAt < first.body.sheet.reservedAt);
    const next = await reserveDomino(one, task, 'attempt-2');
    assert.equal(next.status, expected);
    if (expected === 409) assert.equal(next.body.message, 'consecutive_attempt');
  });
