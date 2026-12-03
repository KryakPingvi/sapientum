import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { AppointFirstAdministrator, PostgresStaffStore, StaffError, StaffService } from '../src/modules/staff/index.js';
import {
  PostgresTeamStore,
  TeamError,
  TeamService,
  createTeamRoutes,
  listPostgresPlayingTeams,
  postgresTeamCanPlay,
} from '../src/modules/teams/index.js';
import { Team } from '../src/modules/teams/domain/team.js';
import { gate, testSchema, waitsForLock } from './database.js';

const migrations = ['001-staff.sql', '002-teams.sql', '006-team-blocks.sql'].map((name) =>
  readFileSync(new URL(`../../migrations/${name}`, import.meta.url), 'utf8'),
);
const t1 = `t1-${randomUUID()}`;
const t2 = `t2-${randomUUID()}`;
const runtime = { newId: randomUUID, now: () => new Date().toISOString() };
const accounts = { exists: async (id: string) => ['admin', 'leader', 'alice', 'bob'].includes(id) };
const application = {
  actorId: 'leader',
  tournamentId: t1,
  name: 'Сапиенты',
  organization: 'Школа 1',
  leaderName: 'Иван Иванов',
};
const isError = (code: TeamError['code']) => (error: unknown) => error instanceof TeamError && error.code === code;
const forbidden = (error: unknown) => error instanceof StaffError && error.code === 'FORBIDDEN';

async function fixture(t: TestContext) {
  const { database, open } = await testSchema(t, ...migrations);
  const dependencies = () => ({
    accounts,
    tournaments: { registration: async () => ({ open: true, finished: false }), visible: async () => true },
  });
  const store = new PostgresTeamStore(database, dependencies);
  const service = new TeamService(store, runtime);
  const staff = new StaffService(new PostgresStaffStore(database), accounts, runtime);
  const bootstrap = new AppointFirstAdministrator(new PostgresStaffStore(database), accounts, runtime);
  await bootstrap.execute({ tournamentId: t1, userId: 'admin', actorId: 'owner' });
  const confirmed = async (name: string, tournamentId = t1) => {
    const team = await service.submit({ ...application, tournamentId, name });
    return service.confirm({ actorId: 'admin', tournamentId, teamId: team.id });
  };
  const canPlay = (teamId: string, tournamentId = t1) =>
    database.transaction((sql) => postgresTeamCanPlay(sql, tournamentId, teamId));
  const playing = (limit = 100, after: string | null = null) =>
    database.transaction((sql) => listPostgresPlayingTeams(sql, t1, limit, after));
  return { database, open, dependencies, store, service, staff, bootstrap, confirmed, canPlay, playing };
}

test('only an organizer of this tournament blocks a confirmed team and lifts the block, the journal keeps both', async (t) => {
  const { database, service, staff, bootstrap, confirmed } = await fixture(t);
  const team = await confirmed('Сапиенты');
  const input = { actorId: 'admin', tournamentId: t1, teamId: team.id };
  await assert.rejects(service.block({ ...input, actorId: 'leader', reason: 'gadget' }), forbidden);
  await bootstrap.execute({ tournamentId: t2, userId: 'bob', actorId: 'owner' });
  await assert.rejects(service.block({ ...input, actorId: 'bob', reason: 'gadget' }), forbidden);
  const blocked = await service.block({ ...input, reason: 'gadget' });
  assert.equal(blocked.block?.reason, 'gadget');
  assert.equal(blocked.block?.blockedBy, 'admin');
  assert.equal(blocked.status, 'confirmed');
  assert.deepEqual(await service.list({ tournamentId: t1, status: 'confirmed' }), [blocked]);
  await assert.rejects(service.unblock({ ...input, actorId: 'leader' }), forbidden);
  const organizer = await staff.add({ actorId: 'admin', tournamentId: t1, userId: 'alice', roles: ['organizer'] });
  const unblocked = await service.unblock({ ...input, actorId: 'alice' });
  assert.equal(unblocked.block, null);
  const again = await service.block({ ...input, actorId: 'alice', reason: 'violation' });
  await staff.exclude({ actorId: 'admin', tournamentId: t1, memberId: organizer.id, expectedVersion: 1 });
  await assert.rejects(service.unblock({ ...input, actorId: 'alice' }), forbidden);
  const history = await database.transaction(
    async (sql) =>
      (
        await sql.query<{ reason: string; blocked_by: string; unblocked_by: string | null; unblocked_at: Date | null }>(
          'SELECT reason, blocked_by, unblocked_by, unblocked_at FROM team_blocks WHERE team_id = $1 ORDER BY blocked_at',
          [team.id],
        )
      ).rows,
  );
  assert.deepEqual(
    history.map(({ reason, blocked_by, unblocked_by }) => ({ reason, blocked_by, unblocked_by })),
    [
      { reason: 'gadget', blocked_by: 'admin', unblocked_by: 'alice' },
      { reason: 'violation', blocked_by: 'alice', unblocked_by: null },
    ],
  );
  assert.ok(history[0]!.unblocked_at!.getTime() >= Date.parse(blocked.block!.blockedAt));
  assert.equal((await service.list({ tournamentId: t1, status: 'all' }))[0]!.block?.id, again.block?.id);
});

test('only confirmed teams can be blocked, repeated blocks and unblocks are rejected', async (t) => {
  const { service, confirmed } = await fixture(t);
  const pending = await service.submit(application);
  const input = { actorId: 'admin', tournamentId: t1 };
  await assert.rejects(service.block({ ...input, teamId: pending.id, reason: 'violation' }), isError('NOT_CONFIRMED'));
  const team = await confirmed('Другие');
  await assert.rejects(service.unblock({ ...input, teamId: team.id }), isError('NOT_BLOCKED'));
  for (const reason of [undefined, null, '', 'other', 'GADGET', 1]) {
    await assert.rejects(service.block({ ...input, teamId: team.id, reason }), isError('INVALID_INPUT'));
  }
  await service.block({ ...input, teamId: team.id, reason: 'violation' });
  await assert.rejects(service.block({ ...input, teamId: team.id, reason: 'gadget' }), isError('ALREADY_BLOCKED'));
  const foreign = await service.submit({ ...application, tournamentId: t2 });
  for (const teamId of ['missing', foreign.id]) {
    await assert.rejects(service.block({ ...input, teamId, reason: 'gadget' }), isError('NOT_FOUND'));
    await assert.rejects(service.unblock({ ...input, teamId }), isError('NOT_FOUND'));
  }
  for (const value of ['', ' ', 'x'.repeat(201)]) {
    await assert.rejects(service.block({ ...input, teamId: value, reason: 'gadget' }), isError('INVALID_INPUT'));
    await assert.rejects(service.unblock({ ...input, actorId: value, teamId: team.id }), isError('INVALID_INPUT'));
    await assert.rejects(service.unblock({ ...input, tournamentId: value, teamId: team.id }), isError('INVALID_INPUT'));
  }
  const domain = Team.restore(team);
  assert.throws(
    () => domain.block({ id: 'b', reason: 'gadget', actorId: '', at: runtime.now() }),
    isError('INVALID_INPUT'),
  );
  const blockedDomain = domain.block({ id: 'b', reason: 'gadget', actorId: 'admin', at: runtime.now() }).team;
  assert.throws(() => blockedDomain.unblock('', runtime.now()), isError('INVALID_INPUT'));
});

test('rating sees only confirmed teams without an active block, in bounded pages', async (t) => {
  const { service, bootstrap, confirmed, canPlay, playing } = await fixture(t);
  await bootstrap.execute({ tournamentId: t2, userId: 'admin', actorId: 'owner' });
  const pending = await service.submit({ ...application, name: 'Ожидающие' });
  const first = await confirmed('Первые');
  const second = await confirmed('Вторые');
  const third = await confirmed('Третьи');
  const foreign = await confirmed('Чужие', t2);
  const input = { actorId: 'admin', tournamentId: t1 };
  await service.block({ ...input, teamId: second.id, reason: 'gadget' });
  await service.block({ ...input, teamId: third.id, reason: 'violation' });
  await service.unblock({ ...input, teamId: third.id });
  const expected = [first, third].map(({ id, name, organization }) => ({ id, name, organization }));
  expected.sort((a, b) => (a.id < b.id ? -1 : 1));
  assert.deepEqual(await playing(), expected);
  const page = await playing(1);
  assert.deepEqual(page, expected.slice(0, 1));
  assert.deepEqual(await playing(1, page[0]!.id), expected.slice(1));
  assert.deepEqual(await playing(1000, expected[1]!.id), []);
  assert.equal(await canPlay(first.id), true);
  assert.equal(await canPlay(third.id), true);
  assert.equal(await canPlay(second.id), false);
  assert.equal(await canPlay(pending.id), false);
  assert.equal(await canPlay('missing'), false);
  assert.equal(await canPlay(foreign.id), false);
  assert.equal(await canPlay(foreign.id, t2), true);
  for (const limit of [0, -1, 1.5, 1001, Number.NaN]) await assert.rejects(playing(limit), isError('INVALID_INPUT'));
});

test('blocking waits for an admitted answer submission that checked the team', async (t) => {
  const { database, open, dependencies, confirmed, canPlay } = await fixture(t);
  const team = await confirmed('Сапиенты');
  const checked = gate();
  const release = gate();
  const submission = database.transaction(async (sql) => {
    const allowed = await postgresTeamCanPlay(sql, t1, team.id);
    checked.open();
    await release.opened;
    return allowed;
  });
  const submissionResult = Promise.allSettled([submission]);
  await checked.opened;
  const name = `blocking-${randomUUID()}`;
  const organizer = new TeamService(new PostgresTeamStore(open({ application_name: name }), dependencies), runtime);
  const blocking = organizer.block({ actorId: 'admin', tournamentId: t1, teamId: team.id, reason: 'gadget' });
  const blockingResult = Promise.allSettled([blocking]);
  try {
    assert.equal(await waitsForLock(database, name), true, 'blocking must wait for the admitted submission');
  } finally {
    release.open();
    await Promise.all([submissionResult, blockingResult]);
  }
  assert.equal(await submission, true);
  assert.equal((await blocking).block?.reason, 'gadget');
  assert.equal(await canPlay(team.id), false);
});

test('a submission check waits for an uncommitted block and then sees the team blocked', async (t) => {
  const { database, open, store, confirmed } = await fixture(t);
  const team = await confirmed('Сапиенты');
  const inserted = gate();
  const release = gate();
  const blocking = store.run(async ({ teams }) => {
    const before = (await teams.findForUpdate(t1, team.id))!;
    const { team: after, block } = before.block({ id: 'b1', reason: 'violation', actorId: 'admin', at: runtime.now() });
    await teams.insertBlock(after, block);
    inserted.open();
    await release.opened;
  });
  const blockingResult = Promise.allSettled([blocking]);
  await inserted.opened;
  const name = `submission-${randomUUID()}`;
  const other = open({ application_name: name });
  const check = other.transaction((sql) => postgresTeamCanPlay(sql, t1, team.id));
  const checkResult = Promise.allSettled([check]);
  try {
    assert.equal(await waitsForLock(database, name), true, 'submission check must wait for the block');
  } finally {
    release.open();
    await Promise.all([blockingResult, checkResult]);
  }
  await blocking;
  assert.equal(await check, false);
});

test('storage rejects a stale unblock and a second active block', async (t) => {
  const { store, service, confirmed } = await fixture(t);
  const team = await confirmed('Сапиенты');
  const blocked = await service.block({ actorId: 'admin', tournamentId: t1, teamId: team.id, reason: 'gadget' });
  const { team: after, release } = Team.restore(blocked).unblock('admin', runtime.now());
  await service.unblock({ actorId: 'admin', tournamentId: t1, teamId: team.id });
  await assert.rejects(
    store.run(({ teams }) => teams.closeBlock(after, release)),
    isError('NOT_BLOCKED'),
  );
  await service.block({ actorId: 'admin', tournamentId: t1, teamId: team.id, reason: 'violation' });
  const duplicate = Team.restore(team).block({ id: 'dup', reason: 'gadget', actorId: 'admin', at: runtime.now() });
  await assert.rejects(
    store.run(({ teams }) => teams.insertBlock(duplicate.team, duplicate.block)),
    (error: unknown) => (error as { constraint?: string }).constraint === 'team_blocks_active',
  );
});

test('public list shows that a team is blocked but never why', async (t) => {
  const { service, confirmed } = await fixture(t);
  const routes = createTeamRoutes(service);
  const team = await confirmed('Сапиенты');
  await confirmed('Другие');
  await service.block({ actorId: 'admin', tournamentId: t1, teamId: team.id, reason: 'gadget' });
  const response = await routes({ method: 'GET', url: `/tournaments/${t1}/teams?status=confirmed`, principal: null });
  const items = (response.body as { items: { id: string; blocked: boolean }[] }).items;
  assert.deepEqual(
    items.map(({ id, blocked }) => ({ id, blocked })).sort((a, b) => (a.id < b.id ? -1 : 1)),
    items.map(({ id }) => ({ id, blocked: id === team.id })).sort((a, b) => (a.id < b.id ? -1 : 1)),
  );
  assert.equal(items.length, 2);
  assert.doesNotMatch(JSON.stringify(response.body), /gadget|violation|admin|reason/);
});

test('HTTP block and unblock trust only the session principal and map errors', async (t) => {
  const { service, confirmed } = await fixture(t);
  const routes = createTeamRoutes(service);
  const team = await confirmed('Сапиенты');
  const block = { method: 'POST', url: `/tournaments/${t1}/teams/${team.id}/block`, body: { reason: 'gadget' } };
  const unblock = { method: 'POST', url: `/tournaments/${t1}/teams/${team.id}/unblock` };
  assert.equal((await routes({ ...block, principal: null })).status, 401);
  assert.equal((await routes({ ...unblock, principal: null })).status, 401);
  const spoofed = await routes({
    ...block,
    principal: { userId: 'leader' },
    body: { reason: 'gadget', actorId: 'admin' },
  });
  assert.equal(spoofed.status, 403);
  for (const body of [undefined, null, [], 'gadget', {}, { reason: 'other' }]) {
    assert.equal((await routes({ ...block, principal: { userId: 'admin' }, body })).status, 400);
  }
  assert.equal((await routes({ ...unblock, principal: { userId: 'admin' } })).status, 409);
  const blocked = await routes({ ...block, principal: { userId: 'admin' } });
  assert.equal(blocked.status, 200);
  assert.equal((blocked.body as { block: { blockedBy: string } }).block.blockedBy, 'admin');
  assert.equal((await routes({ ...block, principal: { userId: 'admin' } })).status, 409);
  assert.equal((await routes({ ...unblock, principal: { userId: 'admin' } })).status, 200);
  assert.equal((await routes({ ...block, method: 'GET', principal: null })).status, 405);
  assert.equal(
    (await routes({ ...block, url: `/tournaments/${t1}/teams/%XX/block`, principal: { userId: 'admin' } })).status,
    400,
  );
  assert.equal(
    (await routes({ ...block, url: `/tournaments/${t1}/teams/missing/block`, principal: { userId: 'admin' } })).status,
    404,
  );
  const pending = await service.submit({ ...application, name: 'Ожидающие' });
  const pendingBlock = {
    ...block,
    url: `/tournaments/${t1}/teams/${pending.id}/block`,
    principal: { userId: 'admin' },
  };
  assert.equal((await routes(pendingBlock)).status, 409);
  assert.equal(
    (await routes({ ...block, url: `/tournaments/${t1}/teams/${team.id}/other`, principal: null })).status,
    404,
  );
});

test('only an organizer of this tournament reads active blocks with reason, author and time, page by page', async (t) => {
  const { service, staff, confirmed } = await fixture(t);
  const routes = createTeamRoutes(service);
  const teams = [];
  for (const name of ['Альфа', 'Бета', 'Гамма']) teams.push(await confirmed(name));
  await confirmed('Без блокировки');
  for (const [index, team] of teams.entries()) {
    await service.block({
      actorId: 'admin',
      tournamentId: t1,
      teamId: team.id,
      reason: index ? 'violation' : 'gadget',
    });
  }
  await service.unblock({ actorId: 'admin', tournamentId: t1, teamId: teams[2]!.id });
  const url = `/tournaments/${t1}/teams/blocks`;
  const first = await routes({ method: 'GET', url: `${url}?limit=1`, principal: { userId: 'admin' } });
  assert.equal(first.status, 200);
  const page = first.body as {
    items: { teamId: string; teamName: string; reason: string; blockedBy: string }[];
    nextCursor: string;
  };
  const expected = teams.slice(0, 2).sort((a, b) => (a.id < b.id ? -1 : 1));
  assert.equal(page.items[0]!.teamId, expected[0]!.id);
  assert.equal(page.items[0]!.blockedBy, 'admin');
  const rest = await routes({
    method: 'GET',
    url: `${url}?limit=1&after=${encodeURIComponent(page.nextCursor)}`,
    principal: { userId: 'admin' },
  });
  assert.deepEqual(
    (rest.body as { items: { teamId: string }[]; nextCursor: string | null }).items.map((item) => item.teamId),
    [expected[1]!.id],
  );
  assert.equal((rest.body as { nextCursor: string | null }).nextCursor, null);
  const all = (await service.activeBlocks({ actorId: 'admin', tournamentId: t1, limit: null, after: null })).items;
  assert.deepEqual(all.map(({ teamName, reason }) => [teamName, reason]).sort(), [
    ['Альфа', 'gadget'],
    ['Бета', 'violation'],
  ]);
  await staff.add({ actorId: 'admin', tournamentId: t1, userId: 'alice', roles: ['jury'] });
  for (const userId of ['leader', 'alice', 'bob']) {
    assert.equal((await routes({ method: 'GET', url, principal: { userId } })).status, 403);
  }
  assert.equal((await routes({ method: 'GET', url, principal: null })).status, 401);
  assert.equal((await routes({ method: 'POST', url, principal: { userId: 'admin' } })).status, 405);
  for (const query of ['?limit=0', '?limit=101', '?after=%20']) {
    assert.equal((await routes({ method: 'GET', url: url + query, principal: { userId: 'admin' } })).status, 400);
  }
});

test('an unblock stamped earlier than the block by a lagging replica clock is still recorded', async (t) => {
  const { database, store, confirmed } = await fixture(t);
  const team = await confirmed('Сапиенты');
  const ahead = new TeamService(store, { newId: randomUUID, now: () => new Date(Date.now() + 60000).toISOString() });
  const behind = new TeamService(store, { newId: randomUUID, now: () => new Date(Date.now() - 60000).toISOString() });
  await ahead.block({ actorId: 'admin', tournamentId: t1, teamId: team.id, reason: 'gadget' });
  assert.equal((await behind.unblock({ actorId: 'admin', tournamentId: t1, teamId: team.id })).block, null);
  const { rows } = await database.transaction((sql) =>
    sql.query<{ early: boolean }>('SELECT unblocked_at < blocked_at AS early FROM team_blocks WHERE team_id = $1', [
      team.id,
    ]),
  );
  assert.deepEqual(rows, [{ early: true }]);
});
