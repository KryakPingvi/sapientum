import type { SqlClient } from '../src/infrastructure/postgres.js';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { AppointFirstAdministrator, PostgresStaffStore, StaffError, StaffService } from '../src/modules/staff/index.js';
import { PostgresTeamStore, TeamError, TeamService, createTeamRoutes } from '../src/modules/teams/index.js';
import {
  PostgresTournamentRegistration,
  PostgresTournamentStore,
  TournamentError,
  TournamentService,
  createTournamentRoutes,
  readPostgresTournamentStatus,
  type TournamentTransaction,
} from '../src/modules/tournaments/index.js';
import { Tournament } from '../src/modules/tournaments/domain/tournament.js';
import { PostgresTournamentActivities } from '../src/modules/activities/index.js';
import { gate, testSchema, waitsForLock } from './database.js';

const migrations = [
  '001-staff.sql',
  '002-teams.sql',
  '005-tournaments.sql',
  '006-team-blocks.sql',
  '007-activities.sql',
  '008-activity-status.sql',
].map((name) => readFileSync(new URL(`../../migrations/${name}`, import.meta.url), 'utf8'));
const t1 = `t1-${randomUUID()}`;
const t2 = `t2-${randomUUID()}`;
const missing = `missing-${randomUUID()}`;
const tournamentActivities = (sql: SqlClient) => ({ activities: new PostgresTournamentActivities(sql) });
const runtime = { newId: randomUUID, now: () => new Date().toISOString() };
const accounts = { exists: async (id: string) => ['admin', 'leader', 'alice', 'bob'].includes(id) };
const application = {
  actorId: 'leader',
  tournamentId: t1,
  name: 'Сапиенты',
  organization: 'Школа 1',
  leaderName: 'Иван Иванов',
};
const isError = (code: TournamentError['code']) => (error: unknown) =>
  error instanceof TournamentError && error.code === code;
const isTeamError = (code: TeamError['code']) => (error: unknown) => error instanceof TeamError && error.code === code;
const forbidden = (error: unknown) => error instanceof StaffError && error.code === 'FORBIDDEN';

async function fixture(t: TestContext) {
  const { database, open } = await testSchema(t, ...migrations);
  const store = new PostgresTournamentStore(database, tournamentActivities);
  const service = new TournamentService(store, runtime);
  const staff = new StaffService(new PostgresStaffStore(database), accounts, runtime);
  const bootstrap = new AppointFirstAdministrator(new PostgresStaffStore(database), accounts, runtime);
  const administrator = await bootstrap.execute({ tournamentId: t1, userId: 'admin', actorId: 'owner' });
  await service.createDraft({ id: t1, name: 'Турнир 5 класса' });
  const version = async (tournamentId = t1) => {
    const { rows } = await database.transaction((sql) =>
      sql.query<{ version: number }>('SELECT version FROM tournaments WHERE id = $1', [tournamentId]),
    );
    return rows[0]!.version;
  };
  const move = async (status: string, actorId = 'admin') =>
    service.changeStatus({ actorId, tournamentId: t1, status, expectedVersion: await version() });
  const teams = new TeamService(
    new PostgresTeamStore(database, (sql) => ({ accounts, tournaments: new PostgresTournamentRegistration(sql) })),
    runtime,
  );
  return { database, open, store, service, staff, bootstrap, administrator, version, move, teams };
}

async function journal(database: Awaited<ReturnType<typeof fixture>>['database'], tournamentId: string) {
  return database.transaction(async (sql) => {
    const { rows } = await sql.query<{ version: number; from_status: string; to_status: string; actor_id: string }>(
      `SELECT version, from_status, to_status, actor_id FROM tournament_transitions
       WHERE tournament_id = $1 ORDER BY version`,
      [tournamentId],
    );
    return rows;
  });
}

test('tournament goes forward through every status and returns only from closed to opened registration', async (t) => {
  const { database, open, service, move } = await fixture(t);
  const created = await service.getPublic(t1, 'admin');
  assert.deepEqual(created, { id: t1, name: 'Турнир 5 класса', status: 'draft', version: 1 });
  const invalid: Record<string, string[]> = {
    draft: ['draft', 'registration-closed', 'started', 'finished'],
    'registration-opened': ['draft', 'registration-opened', 'started', 'finished'],
    'registration-closed': ['draft', 'registration-closed', 'finished'],
    started: ['draft', 'registration-opened', 'registration-closed', 'started'],
    finished: ['draft', 'registration-opened', 'registration-closed', 'started', 'finished'],
  };
  const path = ['registration-opened', 'registration-closed', 'registration-opened', 'registration-closed', 'started'];
  let current = 'draft';
  for (const status of [...path, 'finished']) {
    for (const wrong of invalid[current]!) await assert.rejects(move(wrong), isError('INVALID_TRANSITION'));
    const moved = await move(status);
    assert.equal(moved.status, status);
    current = status;
  }
  for (const wrong of invalid.finished!) await assert.rejects(move(wrong), isError('INVALID_TRANSITION'));
  const restarted = new TournamentService(new PostgresTournamentStore(open(), tournamentActivities), runtime);
  assert.deepEqual(await restarted.getPublic(t1), {
    id: t1,
    name: 'Турнир 5 класса',
    status: 'finished',
    version: 7,
  });
  const statuses = ['draft', ...path, 'finished'];
  assert.deepEqual(
    await journal(database, t1),
    statuses.slice(1).map((to, index) => ({
      version: index + 2,
      from_status: statuses[index],
      to_status: to,
      actor_id: 'admin',
    })),
  );
});

test('transition records who and when, and the stored version follows the journal', async (t) => {
  const { database, version, move } = await fixture(t);
  const before = Date.now();
  const opened = await move('registration-opened');
  assert.equal(opened.version, 2);
  assert.equal(await version(), 2);
  assert.deepEqual(
    (await journal(database, t1)).map((row) => row.version),
    [2],
  );
  assert.ok(Date.parse(opened.statusChangedAt) >= before);
  assert.ok(Date.parse(opened.createdAt) <= Date.parse(opened.statusChangedAt));
  assert.throws(() => {
    (opened as { status: string }).status = 'finished';
  }, TypeError);
  const [row] = await database.transaction(
    async (sql) =>
      (await sql.query<{ at: Date; actor_id: string }>('SELECT at, actor_id FROM tournament_transitions')).rows,
  );
  assert.equal(row!.actor_id, 'admin');
  assert.equal(row!.at.toISOString(), opened.statusChangedAt);
});

test('only an active organizer of this tournament changes its status', async (t) => {
  const { service, staff, bootstrap, administrator, move } = await fixture(t);
  await staff.setRoles({
    actorId: 'admin',
    tournamentId: t1,
    memberId: administrator.id,
    roles: ['administrator', 'jury', 'author', 'representative'],
    expectedVersion: 1,
  });
  await assert.rejects(move('registration-opened'), forbidden);
  await assert.rejects(move('registration-opened', 'leader'), forbidden);
  await bootstrap.execute({ tournamentId: t2, userId: 'bob', actorId: 'owner' });
  await assert.rejects(move('registration-opened', 'bob'), forbidden);
  const organizer = await staff.add({ actorId: 'admin', tournamentId: t1, userId: 'alice', roles: ['organizer'] });
  assert.equal((await move('registration-opened', 'alice')).status, 'registration-opened');
  await staff.exclude({ actorId: 'admin', tournamentId: t1, memberId: organizer.id, expectedVersion: 1 });
  await assert.rejects(move('registration-closed', 'alice'), forbidden);
  assert.equal((await service.getPublic(t1)).status, 'registration-opened');
});

test('concurrent duplicate transitions are serialized by the tournament row lock', async (t) => {
  const { database, open, store, service, move } = await fixture(t);
  const locked = gate();
  const release = gate();
  const paused = new TournamentService(
    {
      run: (operation) =>
        store.run((context) =>
          operation({
            ...context,
            journal: {
              append: async (transition) => {
                await context.journal.append(transition);
                locked.open();
                await release.opened;
              },
            },
          }),
        ),
    },
    runtime,
  );
  const name = `second-${randomUUID()}`;
  const second = new TournamentService(
    new PostgresTournamentStore(open({ application_name: name }), tournamentActivities),
    runtime,
  );
  const first = paused.changeStatus({
    actorId: 'admin',
    tournamentId: t1,
    status: 'registration-opened',
    expectedVersion: 1,
  });
  const firstResult = Promise.allSettled([first]);
  await locked.opened;
  const duplicate = second.changeStatus({
    actorId: 'admin',
    tournamentId: t1,
    status: 'registration-opened',
    expectedVersion: 1,
  });
  const duplicateResult = Promise.allSettled([duplicate]);
  try {
    assert.equal(await waitsForLock(database, name), true, 'second transition must wait for the row lock');
  } finally {
    release.open();
    await Promise.all([firstResult, duplicateResult]);
  }
  assert.equal((await first).version, 2);
  await assert.rejects(duplicate, isError('VERSION_CONFLICT'));
  assert.equal((await journal(database, t1)).length, 1);
  assert.equal((await service.getPublic(t1)).status, 'registration-opened');
  await move('registration-closed');
});

test('closing registration waits for an admitted team application, later applications are rejected', async (t) => {
  const { database, open, version, move, teams } = await fixture(t);
  await assert.rejects(teams.submit(application), isTeamError('REGISTRATION_CLOSED'));
  await assert.rejects(teams.submit({ ...application, tournamentId: missing }), isTeamError('TOURNAMENT_NOT_FOUND'));
  await move('registration-opened');
  const teamStore = new PostgresTeamStore(database, (sql) => ({
    accounts,
    tournaments: new PostgresTournamentRegistration(sql),
  }));
  const admitted = gate();
  const release = gate();
  const paused = new TeamService(
    {
      run: (operation) =>
        teamStore.run((context) =>
          operation({
            ...context,
            tournaments: {
              visible: (id, viewerId) => context.tournaments.visible(id, viewerId),
              registration: async (id) => {
                const state = await context.tournaments.registration(id);
                admitted.open();
                await release.opened;
                return state;
              },
            },
          }),
        ),
    },
    runtime,
  );
  const submission = paused.submit(application);
  const submissionResult = Promise.allSettled([submission]);
  await admitted.opened;
  const name = `closing-${randomUUID()}`;
  const organizer = new TournamentService(
    new PostgresTournamentStore(open({ application_name: name }), tournamentActivities),
    runtime,
  );
  const closing = organizer.changeStatus({
    actorId: 'admin',
    tournamentId: t1,
    status: 'registration-closed',
    expectedVersion: await version(),
  });
  const closingResult = Promise.allSettled([closing]);
  try {
    assert.equal(await waitsForLock(database, name), true, 'closing must wait for the admitted application');
  } finally {
    release.open();
    await Promise.all([submissionResult, closingResult]);
  }
  assert.equal((await submission).status, 'pending');
  assert.equal((await closing).status, 'registration-closed');
  await assert.rejects(teams.submit({ ...application, name: 'Поздние' }), isTeamError('REGISTRATION_CLOSED'));
  await move('registration-opened');
  assert.equal((await teams.submit({ ...application, name: 'Поздние' })).status, 'pending');
  assert.equal((await teams.list({ tournamentId: t1, status: 'all' })).length, 2);
});

test('status reader for other modules holds the status until commit and reports missing tournaments', async (t) => {
  const { database, open, version, move } = await fixture(t);
  assert.equal(await database.transaction((sql) => readPostgresTournamentStatus(sql, missing)), null);
  assert.deepEqual(
    await database.transaction((sql) => new PostgresTournamentRegistration(sql).registration(missing)),
    null,
  );
  for (const status of ['registration-opened', 'registration-closed', 'started']) await move(status);
  const read = gate();
  const release = gate();
  const reading = database.transaction(async (sql) => {
    const status = await readPostgresTournamentStatus(sql, t1);
    read.open();
    await release.opened;
    return status;
  });
  const readingResult = Promise.allSettled([reading]);
  await read.opened;
  const name = `finishing-${randomUUID()}`;
  const organizer = new TournamentService(
    new PostgresTournamentStore(open({ application_name: name }), tournamentActivities),
    runtime,
  );
  const finishing = organizer.changeStatus({
    actorId: 'admin',
    tournamentId: t1,
    status: 'finished',
    expectedVersion: await version(),
  });
  const finishingResult = Promise.allSettled([finishing]);
  try {
    assert.equal(await waitsForLock(database, name), true, 'finishing must wait for the status reader');
  } finally {
    release.open();
    await Promise.all([readingResult, finishingResult]);
  }
  assert.equal(await reading, 'started');
  assert.equal((await finishing).status, 'finished');
  assert.equal(await database.transaction((sql) => readPostgresTournamentStatus(sql, t1)), 'finished');
});

test('drafts validate name and identifier, transitions validate input and missing tournaments', async (t) => {
  const { service, bootstrap, move } = await fixture(t);
  for (const name of [undefined, null, 42, '', '  ', 'x'.repeat(201), 'a\0b']) {
    await assert.rejects(service.createDraft({ id: 't9', name }), isError('INVALID_INPUT'));
  }
  for (const id of [undefined, 42, '', ' ', 'x'.repeat(201), 'a\0b']) {
    await assert.rejects(service.createDraft({ id, name: 'Турнир' }), isError('INVALID_INPUT'));
    await assert.rejects(service.getPublic(id as string), isError('INVALID_INPUT'));
    await assert.rejects(
      service.changeStatus({ actorId: 'admin', tournamentId: id as string, status: 'started', expectedVersion: 1 }),
      isError('INVALID_INPUT'),
    );
    await assert.rejects(
      service.changeStatus({ actorId: id as string, tournamentId: t1, status: 'started', expectedVersion: 1 }),
      isError('INVALID_INPUT'),
    );
  }
  assert.equal((await service.createDraft({ id: 't9', name: ' Турнир 6 класса ' })).name, 'Турнир 6 класса');
  await assert.rejects(service.createDraft({ id: t1, name: 'Повтор' }), isError('ALREADY_EXISTS'));
  for (const status of [undefined, null, 'opened', 'DRAFT', 3]) {
    await assert.rejects(move(status as string), isError('INVALID_INPUT'));
  }
  await assert.rejects(service.getPublic(missing), isError('NOT_FOUND'));
  await bootstrap.execute({ tournamentId: missing, userId: 'admin', actorId: 'owner' });
  await assert.rejects(
    service.changeStatus({
      actorId: 'admin',
      tournamentId: missing,
      status: 'registration-opened',
      expectedVersion: 1,
    }),
    isError('NOT_FOUND'),
  );
  const draft = Tournament.draft({ id: 'domain', name: 'Турнир', at: runtime.now() });
  assert.throws(() => draft.moveTo('registration-opened', 1, '', runtime.now()), isError('INVALID_INPUT'));
  for (const expectedVersion of [undefined, null, '1', 0, 1.5, -1]) {
    assert.throws(
      () => draft.moveTo('registration-opened', expectedVersion, 'admin', runtime.now()),
      isError('INVALID_INPUT'),
    );
  }
});

test('storage rejects stale versions, failures roll back the status and unrelated SQL errors stay intact', async (t) => {
  const { database, store, service } = await fixture(t);
  const draft = (await store.run(({ tournaments }) => tournaments.find(t1)))!;
  const { tournament } = draft.moveTo('registration-opened', 1, 'admin', runtime.now());
  await assert.rejects(
    store.run(({ tournaments }) => tournaments.update(tournament, 7)),
    isError('VERSION_CONFLICT'),
  );
  await assert.rejects(
    store.run(async ({ tournaments }) => {
      await tournaments.update(tournament, 1);
      throw new Error('failure after update');
    }),
    /failure after update/,
  );
  assert.equal((await service.getPublic(t1, 'admin')).status, 'draft');
  await database.migrate("ALTER TABLE tournaments ADD CONSTRAINT reject_name CHECK (name <> 'Rejected')");
  await assert.rejects(
    service.createDraft({ id: 't3', name: 'Rejected' }),
    (error: unknown) => (error as { code: string }).code === '23514',
  );
  await database.migrate('CREATE UNIQUE INDEX tournaments_name ON tournaments (name)');
  await assert.rejects(
    service.createDraft({ id: 't4', name: 'Турнир 5 класса' }),
    (error: unknown) => (error as { code: string }).code === '23505' && !(error instanceof TournamentError),
  );
  await assert.rejects(
    store.run(({ journal }) =>
      journal.append({
        tournamentId: t1,
        version: 2,
        from: 'draft',
        to: 'finished',
        actorId: 'admin',
        at: runtime.now(),
      }),
    ),
    (error: unknown) => (error as { code: string }).code === '23514',
  );
});

test('public HTTP status needs no session and transitions trust only the session principal', async (t) => {
  const { database, service } = await fixture(t);
  const routes = createTournamentRoutes(service);
  const draftFor = (principal: { userId: string } | null) =>
    routes({ method: 'GET', url: `/tournaments/${t1}`, principal });
  assert.equal((await draftFor(null)).status, 404);
  assert.equal((await draftFor({ userId: 'leader' })).status, 404);
  assert.deepEqual(await draftFor({ userId: 'admin' }), {
    status: 200,
    body: { id: t1, name: 'Турнир 5 класса', status: 'draft', version: 1 },
  });
  const base = {
    method: 'POST',
    url: `/tournaments/${t1}/status`,
    body: { status: 'registration-opened', expectedVersion: 1 },
  };
  assert.equal((await routes({ ...base, principal: null })).status, 401);
  const spoofed = await routes({ ...base, principal: { userId: 'leader' }, body: { ...base.body, actorId: 'admin' } });
  assert.equal(spoofed.status, 403);
  const moved = await routes({ ...base, principal: { userId: 'admin' } });
  assert.equal(moved.status, 200);
  assert.equal((moved.body as { status: string; version: number }).version, 2);
  assert.equal((await routes({ ...base, principal: { userId: 'admin' } })).status, 409);
  await service.createDraft({ id: t2, name: 'Черновик' });
  await database.transaction((sql) => sql.query('ALTER TABLE staff_members RENAME TO staff_members_moved'));
  await assert.rejects(service.getPublic(t2, 'admin'), /staff_members/);
  await database.transaction((sql) => sql.query('ALTER TABLE staff_members_moved RENAME TO staff_members'));
  const after = await routes({ method: 'GET', url: `/tournaments/${t1}`, principal: null });
  assert.deepEqual(after.body, { id: t1, name: 'Турнир 5 класса', status: 'registration-opened', version: 2 });
});

test('tournament HTTP adapter maps validation and domain errors and rethrows infrastructure failures', async (t) => {
  const { service } = await fixture(t);
  const routes = createTournamentRoutes(service);
  const base = { method: 'POST', url: `/tournaments/${t1}/status`, principal: { userId: 'admin' }, body: {} };
  const bodies = [
    undefined,
    null,
    [],
    'text',
    42,
    {},
    { status: 'unknown', expectedVersion: 1 },
    { status: 'registration-opened' },
    { status: 'registration-opened', expectedVersion: '1' },
  ];
  for (const body of bodies) {
    assert.equal((await routes({ ...base, body })).status, 400);
  }
  for (const url of ['/tournaments/%XX', '/tournaments/%XX/status', '/tournaments/%20', '/tournaments/%00']) {
    assert.equal((await routes({ ...base, method: 'GET', url })).status, 400);
  }
  assert.equal((await routes({ ...base, method: 'GET', url: '/tournaments/missing' })).status, 404);
  assert.equal((await routes({ ...base, url: '/other' })).status, 404);
  assert.equal((await routes({ ...base, url: `/tournaments/${t1}/teams` })).status, 404);
  assert.equal((await routes({ ...base, url: `/tournaments/${t1}` })).status, 405);
  assert.equal((await routes({ ...base, method: 'GET' })).status, 405);
  assert.equal((await routes({ ...base, method: 'PUT' })).status, 405);
  const fail: TournamentTransaction = {
    run: async () => {
      throw new Error('database unavailable');
    },
  };
  await assert.rejects(createTournamentRoutes(new TournamentService(fail, runtime))(base), /database unavailable/);
  const badStaff: TournamentTransaction = {
    run: async () => {
      throw new StaffError('INVALID_INPUT', 'broken integration');
    },
  };
  await assert.rejects(createTournamentRoutes(new TournamentService(badStaff, runtime))(base), /broken integration/);
});

test('a stale click cannot repeat a transition after the status went round the open and closed cycle', async (t) => {
  const { database, service, move } = await fixture(t);
  await move('registration-opened');
  const seen = (await service.getPublic(t1)).version;
  await move('registration-closed');
  await move('registration-opened');
  await assert.rejects(
    service.changeStatus({ actorId: 'admin', tournamentId: t1, status: 'registration-closed', expectedVersion: seen }),
    isError('VERSION_CONFLICT'),
  );
  assert.equal((await service.getPublic(t1)).status, 'registration-opened');
  assert.equal((await journal(database, t1)).length, 3);
});

test('organizer confirms teams until the tournament finishes, not after', async (t) => {
  const { move, teams } = await fixture(t);
  await move('registration-opened');
  const early = await teams.submit(application);
  const late = await teams.submit({ ...application, name: 'Опоздавшие' });
  const confirm = (teamId: string) => teams.confirm({ actorId: 'admin', tournamentId: t1, teamId });
  await move('registration-closed');
  await move('started');
  assert.equal((await confirm(early.id)).status, 'confirmed');
  await move('finished');
  await assert.rejects(confirm(late.id), isTeamError('TOURNAMENT_FINISHED'));
});

test('public team lists check the tournament without locking its row', async (t) => {
  const { open, move, teams } = await fixture(t);
  await move('registration-opened');
  await teams.submit(application);
  const held = gate();
  const release = gate();
  const holder = open().transaction(async (sql) => {
    await sql.query('SELECT id FROM tournaments WHERE id = $1 FOR NO KEY UPDATE', [t1]);
    held.open();
    await release.opened;
  });
  const holderResult = Promise.allSettled([holder]);
  await held.opened;
  try {
    const page = await Promise.race([
      teams.listPublic({ tournamentId: t1, status: 'all', limit: null, after: null, viewerId: null }),
      new Promise((resolve) => setTimeout(resolve, 3000, 'blocked')),
    ]);
    assert.notEqual(page, 'blocked', 'a public list must not wait for a status change');
    await assert.rejects(
      teams.listPublic({ tournamentId: missing, status: 'all', limit: null, after: null, viewerId: null }),
      isTeamError('TOURNAMENT_NOT_FOUND'),
    );
  } finally {
    release.open();
    await holderResult;
  }
});

test('a draft is hidden from guests in the tournament and its team list, and shown to its organizer', async (t) => {
  const { service, staff, move, teams } = await fixture(t);
  await staff.add({ actorId: 'admin', tournamentId: t1, userId: 'alice', roles: ['author'] });
  const routes = { tournament: createTournamentRoutes(service), teams: createTeamRoutes(teams) };
  const read = async (principal: { userId: string } | null) => [
    (await routes.tournament({ method: 'GET', url: `/tournaments/${t1}`, principal })).status,
    (await routes.teams({ method: 'GET', url: `/tournaments/${t1}/teams`, principal })).status,
  ];
  for (const principal of [null, { userId: 'leader' }, { userId: 'alice' }]) {
    assert.deepEqual(await read(principal), [404, 404]);
  }
  assert.deepEqual(await read({ userId: 'admin' }), [200, 200]);
  await assert.rejects(
    teams.listPublic({ tournamentId: missing, status: 'all', limit: null, after: null, viewerId: 'admin' }),
    isTeamError('TOURNAMENT_NOT_FOUND'),
  );
  await move('registration-opened');
  assert.deepEqual(await read(null), [200, 200]);
});
