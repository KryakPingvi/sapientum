import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { PostgresDatabase } from '../../apps/api/dist/src/infrastructure/postgres.js';
import { GAMES, createTournamentService } from './tournament-service.mjs';

const url = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/sapientum_test';
const filledActivity = `a.id || ':' || a.type || ':' || a.status || ':' ||
  (SELECT count(*) FROM activity_tasks k WHERE k.activity_id = a.id AND k.statement IS NOT NULL) || ':' ||
  (SELECT count(*) FROM activity_journal j WHERE j.activity_id = a.id)`;

async function admin(sql) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

test('two tournament replicas starting together on an empty database both come up with one open demo tournament, one committee and running Bonuses, Domino, Crosses and Labyrinth with filled tasks', async (t) => {
  const schema = `stand_${randomUUID().replaceAll('-', '')}`;
  await admin(`CREATE SCHEMA ${schema}`);
  const replicas = [1, 2].map(
    () => new PostgresDatabase({ connectionString: url, options: `-c search_path=${schema}` }),
  );
  t.after(async () => {
    await Promise.all(replicas.map((database) => database.close()));
    await admin(`DROP SCHEMA ${schema} CASCADE`);
  });
  const identity = {
    accounts: { exists: async (id) => ['organizer', 'jury', 'author', 'leader', 'rep'].includes(id) },
    authenticator: { authenticate: async () => ({ userId: 'organizer' }) },
  };
  const sheets = { sheetKey: randomBytes(32), intakeServiceKey: 'i'.repeat(40) };
  const started = await Promise.allSettled(
    replicas.map((database) => createTournamentService(database, identity, sheets)),
  );
  assert.deepEqual(
    started.map((result) => (result.status === 'rejected' ? String(result.reason) : 'started')),
    ['started', 'started'],
  );
  const service = started[0].value;
  const viewerPath = '/tournaments/demo/viewer';
  const viewer = service.find(viewerPath);
  assert.deepEqual((await viewer({ method: 'GET', url: viewerPath })).body, { userId: null, roles: [] });
  const result = await viewer({ method: 'GET', url: viewerPath, accessToken: 'test' });
  assert.equal(result.body.userId, 'organizer');
  assert.deepEqual([...result.body.roles].sort(), ['administrator', 'organizer']);
  assert.equal((await viewer({ method: 'POST', url: viewerPath })).status, 405);
  const { rows } = await replicas[0].transaction((sql) =>
    sql.query(
      `SELECT (SELECT status FROM tournaments WHERE id = 'demo') AS status,
        (SELECT count(*)::int FROM tournament_transitions WHERE tournament_id = 'demo') AS transitions,
        (SELECT count(*)::int FROM staff_members WHERE tournament_id = 'demo') AS members`,
    ),
  );
  assert.deepEqual(rows[0], { status: 'registration-opened', transitions: 1, members: 3 });
  const game = await replicas[0].transaction((sql) =>
    sql.query(
      `SELECT (SELECT status FROM tournaments WHERE id = 'game') AS status,
        (SELECT count(*)::int FROM tournament_transitions WHERE tournament_id = 'game') AS transitions,
        (SELECT string_agg(user_id || ':' || array_to_string(roles, ','), ' ' ORDER BY user_id)
          FROM staff_members WHERE tournament_id = 'game' AND excluded_at IS NULL) AS members,
        (SELECT string_agg(id || ':' || status, ' ' ORDER BY id) FROM teams WHERE tournament_id = 'game') AS teams,
        (SELECT string_agg(${filledActivity}, ' ' ORDER BY a.id) FROM activities a WHERE a.tournament_id = 'game') AS activities`,
    ),
  );
  assert.deepEqual(game.rows[0], {
    status: 'started',
    transitions: 3,
    members: 'author:author jury:jury organizer:administrator,organizer rep:representative',
    teams: 'game-team-1:confirmed game-team-2:confirmed game-team-3:confirmed',
    activities:
      'game-bonuses:bonuses:running:24:2 game-crosses:crosses:running:25:2 game-domino:domino:running:28:2 game-labyrinth:labyrinth:running:25:2',
  });
  const check = await replicas[0].transaction((sql) =>
    sql.query(
      `SELECT t.status, string_agg(${filledActivity}, ' ' ORDER BY a.id) AS activities,
        (SELECT count(*)::int FROM teams WHERE tournament_id = 'check-game' AND status = 'confirmed') AS teams
       FROM tournaments t JOIN activities a ON a.tournament_id = t.id WHERE t.id = 'check-game' GROUP BY t.status`,
    ),
  );
  assert.deepEqual(check.rows, [
    {
      status: 'started',
      activities:
        'check-game-bonuses:bonuses:running:24:2 check-game-crosses:crosses:running:25:2 check-game-domino:domino:running:28:2 check-game-labyrinth:labyrinth:running:25:2',
      teams: 3,
    },
  ]);
  const again = await createTournamentService(replicas[1], identity, sheets, [
    ...GAMES,
    ['check-run-0123abcd', 'Прогон'],
  ]);
  const run = await replicas[0].transaction((sql) =>
    sql.query(
      `SELECT string_agg(${filledActivity}, ' ' ORDER BY a.id) AS activities,
        (SELECT count(*)::int FROM teams WHERE tournament_id = 'check-run-0123abcd' AND status = 'confirmed') AS teams
       FROM activities a WHERE a.tournament_id = 'check-run-0123abcd'`,
    ),
  );
  assert.deepEqual(run.rows, [
    {
      activities:
        'check-run-0123abcd-bonuses:bonuses:running:24:2 check-run-0123abcd-crosses:crosses:running:25:2 check-run-0123abcd-domino:domino:running:28:2 check-run-0123abcd-labyrinth:labyrinth:running:25:2',
      teams: 3,
    },
  ]);
  assert.equal(typeof again.find, 'function');
  assert.equal(typeof again.internal('/internal/sheets/s1/photo'), 'function');
  assert.equal(again.internal('/internal/other'), null);
});

test('one replica imports from the stand bank and another exports the saved tasks', async (t) => {
  const schema = `stand_${randomUUID().replaceAll('-', '')}`;
  await admin(`CREATE SCHEMA ${schema}`);
  const replicas = [1, 2].map(
    () => new PostgresDatabase({ connectionString: url, options: `-c search_path=${schema}` }),
  );
  t.after(async () => {
    await Promise.all(replicas.map((database) => database.close()));
    await admin(`DROP SCHEMA ${schema} CASCADE`);
  });
  const identity = {
    accounts: { exists: async (id) => ['organizer', 'jury', 'author'].includes(id) },
    authenticator: { authenticate: async (userId) => ({ userId }) },
  };
  const sheets = { sheetKey: randomBytes(32), intakeServiceKey: 'i'.repeat(40) };
  const request = (service, accessToken, url, body) =>
    service.find(url)({ method: body ? 'POST' : 'GET', url, accessToken, body });
  const writer = await createTournamentService(replicas[0], identity, sheets, []);
  const path = '/tournaments/demo/activities';
  const created = await request(writer, 'organizer', path, { type: 'domino', name: 'Домино' });
  assert.equal(created.status, 201);
  const target = `${path}/${created.body.id}`;
  const bank = await request(writer, 'author', `${target}/bank`);
  assert.equal(bank.status, 200);
  const [task] = bank.body.items;
  const saved = await request(writer, 'author', `${target}/import`, {
    items: [{ code: '6-6', bankTaskId: task.id, expectedVersion: 1 }],
  });
  assert.equal(saved.status, 200);
  const reader = await createTournamentService(replicas[1], identity, sheets, []);
  assert.equal((await request(reader, 'organizer', `${target}/export`)).status, 403);
  const exported = await request(reader, 'author', `${target}/export`);
  assert.equal(exported.status, 200);
  assert.deepEqual(exported.body.tasks[1], { code: '6-6', statement: task.statement, answer: task.answer });
  const available = await request(reader, 'author', `${target}/bank`);
  assert.deepEqual(available.body.items, bank.body.items.slice(1));
});

test('a second start does not run an applied migration again', async (t) => {
  const schema = `stand_${randomUUID().replaceAll('-', '')}`;
  await admin(`CREATE SCHEMA ${schema}`);
  const database = new PostgresDatabase({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await database.close();
    await admin(`DROP SCHEMA ${schema} CASCADE`);
  });
  const identity = {
    accounts: { exists: async (id) => ['organizer', 'jury', 'author', 'leader', 'rep'].includes(id) },
    authenticator: { authenticate: async () => ({ userId: 'organizer' }) },
  };
  const sheets = { sheetKey: randomBytes(32), intakeServiceKey: 'i'.repeat(40) };
  await createTournamentService(database, identity, sheets);
  const constraint = () =>
    database.transaction(async (sql) => {
      const { rows } = await sql.query(
        "SELECT count(*)::int AS n FROM pg_constraint WHERE conname = 'activities_status' AND connamespace = $1::regnamespace",
        [schema],
      );
      return rows[0].n;
    });
  assert.equal(await constraint(), 1);
  await database.transaction((sql) => sql.query('ALTER TABLE activities DROP CONSTRAINT activities_status'));
  await createTournamentService(database, identity, sheets);
  assert.equal(await constraint(), 0, 'a repeated 008 would add the constraint back');
  const { rows } = await database.transaction((sql) => sql.query('SELECT name FROM stand_migrations ORDER BY name'));
  assert.ok(rows.some((row) => row.name === '008-activity-status.sql'));
});

test('a stand starts over a game the organizer has finished and leaves an existing game as it is', async (t) => {
  const schema = `stand_${randomUUID().replaceAll('-', '')}`;
  await admin(`CREATE SCHEMA ${schema}`);
  const database = new PostgresDatabase({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await database.close();
    await admin(`DROP SCHEMA ${schema} CASCADE`);
  });
  const identity = {
    accounts: { exists: async (id) => ['organizer', 'jury', 'author', 'leader', 'rep'].includes(id) },
    authenticator: { authenticate: async () => ({ userId: 'organizer' }) },
  };
  const sheets = { sheetKey: randomBytes(32), intakeServiceKey: 'i'.repeat(40) };
  await createTournamentService(database, identity, sheets);
  const games = () =>
    database.transaction(async (sql) => {
      const { rows } = await sql.query(
        `SELECT t.id, t.status, t.version,
           (SELECT count(*)::int FROM activities a WHERE a.tournament_id = t.id) AS activities,
           (SELECT count(*)::int FROM teams m WHERE m.tournament_id = t.id) AS teams
         FROM tournaments t WHERE t.id IN ('game', 'check-game') ORDER BY t.id`,
      );
      return rows;
    });
  await database.transaction(async (sql) => {
    await sql.query("UPDATE tournaments SET status = 'finished', version = version + 1 WHERE id = 'game'");
    await sql.query("DELETE FROM activity_journal WHERE activity_id LIKE 'check-game-%'");
    await sql.query("DELETE FROM activity_tasks WHERE activity_id LIKE 'check-game-%'");
    await sql.query("DELETE FROM activities WHERE tournament_id = 'check-game'");
  });
  const before = await games();
  assert.deepEqual(
    before.map(({ id, status, activities, teams }) => [id, status, activities, teams]),
    [
      ['check-game', 'started', 0, 3],
      ['game', 'finished', 4, 3],
    ],
  );
  await createTournamentService(database, identity, sheets);
  assert.deepEqual(await games(), before);
});
