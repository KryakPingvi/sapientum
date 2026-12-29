import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  ClockWatch,
  createIntakeRoutes,
  IntakeService,
  JoseIntakeTokens,
  OutboxDispatcher,
  PostgresIntakeStore,
} from '../src/modules/intake/index.js';
import { JoseUploadTickets, PostgresSubmissionStore, SubmissionService } from '../src/modules/submissions/index.js';
import { gate, testSchema, waitsForLock } from './database.js';
import { finishActivity, playingDependencies, reviewItems, seedPlay, sheetMigrations } from './playing-world.js';

const migrations = ['010-intake', '018-intake-stalled', '020-intake-claims', '021-intake-uploads'].map((name) =>
  readFileSync(new URL(`../../migrations/${name}.sql`, import.meta.url), 'utf8'),
);

test('a late retry cannot displace a timely PUT waiting for the only connection on another replica', async (t) => {
  const { database: game } = await testSchema(t, ...sheetMigrations);
  const { database, open } = await testSchema(t, ...migrations);
  await seedPlay(game, 'cup', { activities: { board: ['crosses', 'running'] }, teams: { team: 'confirmed' } });
  await game.migrate(`INSERT INTO staff_members (id, tournament_id, user_id, status, roles, added_at, added_by, version)
    VALUES ('member', 'cup', 'rep', 'active', ARRAY['representative'], now(), 'admin', 1)`);
  const finish = Date.parse('2026-12-28T12:00:00Z');
  let time = finish - 1000;
  const now = () => new Date(time);
  const runtime = { now, newId: randomUUID };
  const key = randomBytes(32);
  const tournament = new SubmissionService(
    new PostgresSubmissionStore(game, playingDependencies),
    new JoseUploadTickets(key, 'cup'),
    runtime,
  );
  const { sheet, ticket } = await tournament.requestTicket({
    actorId: 'rep',
    tournamentId: 'cup',
    activityId: 'board',
    teamId: 'team',
    taskCode: 'A1',
    blankCode: 'answer',
  });

  const busy = open({ max: 1 });
  const first = new PostgresIntakeStore(busy, async () => now());
  const second = new PostgresIntakeStore(database, async () => now());
  const tokens = new JoseIntakeTokens(key, 'cup');
  const clock = { earliest: (at: Date) => new Date(at.getTime() - 7) };
  const registered = gate();
  const put = (store: PostgresIntakeStore) => {
    const routes = createIntakeRoutes(new IntakeService(store, tokens, runtime, clock));
    return routes({
      method: 'PUT',
      url: `/sheets/${sheet.id}/photo`,
      authorization: `Bearer ${ticket}`,
      body: (async function* () {
        yield Buffer.from([0xff, 0xd8, 0xff, 7]);
        if (store === first) registered.open();
      })(),
    });
  };
  const dispatcher = new OutboxDispatcher(second, {
    budgetMs: 3000,
    async photoReady({ sheetId, photoId, uploadedAt, earliestUploadedAt }) {
      const result = await tournament.photoReady({
        sheetId,
        photoId,
        uploadedAt: uploadedAt.toISOString(),
        earliestUploadedAt: earliestUploadedAt?.toISOString(),
      });
      return result.state === 'submitted' ? 'accepted' : 'rejected';
    },
  });

  time = finish - 100;
  const timely = now();
  // Hold the first replica's only application connection through the retry and a delivery cycle.
  const { earlier, retry } = await busy.transaction(async () => {
    const earlier = put(first);
    await Promise.race([registered.opened, earlier.then(() => assert.fail('first PUT did not read its body'))]);
    await finishActivity(game, 'board', new Date(finish));
    time = finish + 200;
    const retry = await put(second);
    assert.equal(retry.status, 201);
    await dispatcher.dispatchOnce();
    return { earlier, retry };
  });
  const receipt = await earlier;
  assert.equal(receipt.status, 200);
  assert.deepEqual(receipt.body, retry.body);
  const stored = await database.read((sql) =>
    sql.query(`SELECT p.uploaded_at AS saved, o.uploaded_at AS queued, o.earliest_uploaded_at AS earliest, o.attempts
               FROM intake_photos p JOIN intake_outbox o ON o.photo_id = p.id`),
  );
  assert.deepEqual(stored.rows, [{ saved: timely, queued: timely, earliest: clock.earliest(timely), attempts: 0 }]);
  assert.equal((await dispatcher.dispatchOnce()).accepted, 1);
  const items = await reviewItems(game);
  assert.deepEqual(
    items.map((item) => [item.sheetId, item.submittedAt]),
    [[sheet.id, timely.toISOString()]],
  );
});

for (const expired of [false, true]) {
  test(`a blocked registration uses the admission time and ${expired ? 'refuses an expired ticket' : 'keeps the time through a slow body'}`, async (t) => {
    const { database, open } = await testSchema(t, ...migrations);
    const name = randomUUID();
    const store = new PostgresIntakeStore(open({ application_name: name }));
    const key = randomBytes(32);
    const start = Date.parse('2026-12-28T12:00:00Z');
    let time = start;
    const service = new IntakeService(
      store,
      new JoseIntakeTokens(key, 'cup'),
      { now: () => new Date(time), newId: randomUUID },
      { earliest: (at) => at },
    );
    const ticket = await new JoseUploadTickets(key, 'cup').issue('sheet', new Date(start), new Date(start + 5000));
    let read = false;
    const { result } = await database.transaction(async (sql) => {
      await sql.query("SELECT pg_advisory_xact_lock(hashtext('intake-upload'), hashtext('sheet'))");
      const result = service.upload({
        ticket,
        sheetId: 'sheet',
        body: async () => {
          read = true;
          time += 10000;
          return Buffer.from([0xff, 0xd8, 0xff]);
        },
      });
      assert.ok(await waitsForLock(database, name));
      time += expired ? 5000 : 300;
      return { result };
    });
    if (expired) {
      await assert.rejects(result, { code: 'INVALID_TICKET' });
      assert.equal(read, false);
      assert.deepEqual(await store.findBySheet('sheet'), null);
    } else {
      assert.ok((await result).created);
      const [photo] = await store.claim(1, 1000);
      assert.equal(photo?.uploadedAt.getTime(), start + 300);
      assert.equal(photo?.earliestUploadedAt?.getTime(), start + 300);
    }
    assert.deepEqual((await database.read((sql) => sql.query('SELECT * FROM intake_uploads'))).rows, []);
  });
}

test('a fast replica returns a retryable clock error even if its own clock says the ticket expired', async (t) => {
  const { database } = await testSchema(t, ...migrations);
  const now = () => new Date('2026-12-28T12:00:03Z');
  const watch = new ClockWatch({ read: async () => [{ offsetMs: -3000, errorMs: 0 }] }, now);
  await watch.check();
  const key = randomBytes(32);
  const ticket = await new JoseUploadTickets(key, 'cup').issue(
    'sheet',
    new Date('2026-12-28T12:00:00Z'),
    new Date('2026-12-28T12:00:02Z'),
  );
  const handle = createIntakeRoutes(
    new IntakeService(
      new PostgresIntakeStore(database),
      new JoseIntakeTokens(key, 'cup'),
      { now, newId: randomUUID },
      watch,
    ),
  );
  const result = await handle({
    method: 'PUT',
    url: '/sheets/sheet/photo',
    authorization: `Bearer ${ticket}`,
    body: (async function* () {
      assert.fail('unexpected body read');
    })(),
  });
  assert.equal(result.status, 503);
  assert.equal((result.body as { code: string }).code, 'CLOCK_SKEW');
});
