import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import { databaseClock } from '../src/infrastructure/postgres.js';
import { JoseIntakeTokens } from '../src/modules/intake/index.js';
import {
  createInternalSheetRoutes,
  JoseUploadTickets,
  PostgresSubmissionStore,
  SubmissionService,
} from '../src/modules/submissions/index.js';
import { testSchema } from './database.js';
import { finishActivity, playingDependencies, reviewItems, seedPlay, sheetMigrations } from './playing-world.js';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const tournamentGate = read('../../../../scripts/stand/check-tournament-upgrade.sql');
const intakeGate = read('../../../../scripts/stand/check-intake-upgrade.sql');

async function legacyGame(t: TestContext) {
  const migration = read('../../migrations/022-reservation-order.sql');
  const { database, open } = await testSchema(t, ...sheetMigrations.filter((sql) => sql !== migration));
  await seedPlay(database, 'cup', {
    activities: { fast: ['crosses', 'running'], slow: ['crosses', 'running'] },
    teams: { team: 'confirmed' },
  });
  await database.migrate(`INSERT INTO staff_members (id, tournament_id, user_id, status, roles, added_at, added_by, version)
    VALUES ('member', 'cup', 'rep', 'active', ARRAY['representative'], now(), 'admin', 1)`);

  const oldKey = randomBytes(32);

  const oldTickets = new JoseUploadTickets(oldKey, 'cup');
  const actual = (await database.read(databaseClock)).getTime() - 3_600_000;
  const reserve = new Date(actual - 30_000);
  const attempts = [];
  for (const [id, skew] of [
    ['fast', 3000],
    ['slow', -3000],
  ] as const) {
    const expires = new Date(reserve.getTime() + 600_000);
    await database.transaction((sql) =>
      sql.query(
        `INSERT INTO answer_sheets (id, tournament_id, activity_id, team_id, blank_code, task_code, requested_by,
           state, reserved_at, expires_at)
         VALUES ($1, 'cup', $1, 'team', 'answer', 'A1', 'rep', 'awaiting-photo', $2, $3)`,
        [id, reserve, expires],
      ),
    );
    // Pre-#41 wrote the finishing process's clock. Both example uploads would be judged incorrectly.
    await finishActivity(database, id, new Date(actual + skew));
    const uploadedAt = new Date(actual + Math.sign(skew) * 2000);
    const ticket = await oldTickets.issue(id, reserve, expires);
    assert.equal(await new JoseIntakeTokens(oldKey, 'cup').verifyUpload(ticket, uploadedAt), id);
    attempts.push({ id, ticket, uploadedAt });
  }
  return { database, open, migration, actual, attempts, oldTickets };
}

test('an offline upgrade waits for ticket expiry and fences old requests on the same DB for both legacy finish offsets', async (t) => {
  const { database, open, migration, attempts } = await legacyGame(t);
  const newKey = randomBytes(32);
  for (const { id } of attempts) {
    // Replay the preflight with a still-open ticket, rolling the simulated window back on failure.
    await assert.rejects(
      database.transaction(async (sql) => {
        await sql.query("UPDATE answer_sheets SET expires_at = now() + interval '1 minute' WHERE id = $1", [id]);
        await sql.query(tournamentGate);
      }),
      /Upload window still open/,
    );
  }
  await database.migrate(tournamentGate);
  await database.migrate(migration);
  const service = new SubmissionService(
    new PostgresSubmissionStore(open(), playingDependencies),
    new JoseUploadTickets(newKey, 'cup'),
    { newId: randomUUID, now: () => new Date() },
  );
  const internal = createInternalSheetRoutes(service, 'n'.repeat(40));
  for (const { id, ticket, uploadedAt } of attempts) {
    // Even replayed at the original time (before expiry), an old ticket or request cannot cross the cutover.
    await assert.rejects(new JoseIntakeTokens(newKey, 'cup').verifyUpload(ticket, uploadedAt), {
      code: 'INVALID_TICKET',
    });
    const reply = await internal({
      method: 'POST',
      serviceKey: 'o'.repeat(40),
      url: `/internal/sheets/${id}/photo`,
      body: { photoId: id, uploadedAt: uploadedAt.toISOString() },
    });
    assert.equal(reply.status, 403);
    await assert.rejects(
      service.requestTicket({
        actorId: 'rep',
        tournamentId: 'cup',
        activityId: id,
        teamId: 'team',
        blankCode: 'answer',
        taskCode: 'A1',
      }),
      { code: 'ACTIVITY_NOT_RUNNING' },
    );
  }
  assert.deepEqual(await reviewItems(database), []);
  const { rows } = await database.read((sql) => sql.query('SELECT state FROM answer_sheets'));
  assert.deepEqual(
    rows.map((r) => r.state),
    ['awaiting-photo', 'awaiting-photo'],
  );
});

test('offline upgrade refuses pending, stalled and in-flight work, including schemas without upload markers', async (t) => {
  const { database } = await testSchema(
    t,
    read('../../migrations/010-intake.sql'),
    read('../../migrations/018-intake-stalled.sql'),
  );
  await database.migrate(intakeGate);
  await database.migrate(`INSERT INTO intake_photos (id, sheet_id, bytes, state, uploaded_at)
     VALUES ('photo','sheet',decode('ffd8ff','hex'),'pending',now())`);
  await assert.rejects(database.migrate(intakeGate), /Unsettled photo deliveries/);
  await database.migrate(`INSERT INTO intake_outbox (photo_id, sheet_id, uploaded_at, next_attempt_at, stalled_at)
     VALUES ('photo','sheet',now(),now(),now())`);
  await assert.rejects(database.migrate(intakeGate), /Unsettled photo deliveries/);
  await database.migrate(read('../../migrations/021-intake-uploads.sql'));
  await database.migrate("INSERT INTO intake_uploads VALUES ('put','another-sheet',now() + interval '1 minute')");
  await assert.rejects(database.migrate(intakeGate), /Unfinished uploads/);
});

test('after manual verification the delayed early photo counts and the late one does not, despite opposite legacy offsets', async (t) => {
  const { database, actual, attempts, oldTickets } = await legacyGame(t);
  const service = new SubmissionService(new PostgresSubmissionStore(database, playingDependencies), oldTickets, {
    newId: randomUUID,
    now: () => new Date(),
  });
  for (const { id, uploadedAt } of attempts) {
    const {
      rows: [entry],
    } = await database.read((sql) =>
      sql.query("SELECT at, seq FROM activity_journal WHERE activity_id=$1 AND to_status='finished'", [id]),
    );
    const timely = uploadedAt.getTime() < actual;
    assert.equal(uploadedAt < entry.at, !timely);
    // Use an independently verified finish, never the old process's skew or the migration time.
    const corrected = await database.transaction((sql) =>
      sql.query(
        "UPDATE activity_journal SET at=$1 WHERE activity_id=$2 AND seq=$3 AND at=$4 AND to_status='finished'",
        [new Date(actual), id, entry.seq, entry.at],
      ),
    );
    assert.equal(corrected.rowCount, 1);
    const result = await service.photoReady({ sheetId: id, photoId: id, uploadedAt: uploadedAt.toISOString() });
    assert.equal(result.state, timely ? 'submitted' : 'rejected');
    assert.equal(result.rejectReason, timely ? null : 'activity-finished');
  }
  assert.deepEqual(
    (await reviewItems(database)).map((row) => row.sheetId),
    ['slow'],
  );
});
