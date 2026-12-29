import type { SqlClient } from '../src/infrastructure/postgres.js';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { ActivityStandingDto } from '@sapientum/contracts/results';
import { acceptSheet } from '@sapientum/game-rules';
import { AppointFirstAdministrator, PostgresStaffStore, StaffError, StaffService } from '../src/modules/staff/index.js';
import {
  PostgresTournamentRegistration,
  PostgresTournamentStore,
  TournamentService,
  readPostgresTournamentStatus,
  readPostgresTournamentVisible,
} from '../src/modules/tournaments/index.js';
import { PostgresTeamStore, TeamService } from '../src/modules/teams/index.js';
import {
  ActivityService,
  PostgresActivityResults,
  PostgresActivityReviewTasks,
  PostgresActivityStore,
  PostgresTournamentActivities,
  type ActivityDependencyFactory,
} from '../src/modules/activities/index.js';
import {
  PostgresReviewQueue,
  PostgresReviewStore,
  PostgresReviewVerdicts,
  ReviewService,
  type ReviewDependencyFactory,
  type ReviewTransaction,
} from '../src/modules/reviews/index.js';
import {
  PostgresResultsStore,
  ResultsError,
  ResultsService,
  createResultsRoutes,
  postgresTeamScoring,
} from '../src/modules/results/index.js';
import type { ResultsContext } from '../src/modules/results/application/ports.js';
import { SnapshotCache } from '../src/modules/results/application/snapshot-cache.js';
import type { PostgresDatabase } from '../src/infrastructure/postgres.js';
import { gate, testSchema, waitsForLock } from './database.js';

const migrations = [
  '001-staff.sql',
  '002-teams.sql',
  '005-tournaments.sql',
  '006-team-blocks.sql',
  '007-activities.sql',
  '008-activity-status.sql',
  '009-answer-sheets.sql',
  '011-review-queue.sql',
  '012-activity-finish-bonuses.sql',
  '015-labyrinth.sql',
  '013-results.sql',
  '019-results-version.sql',
  '014-sheet-activity-finished.sql',
  '016-sheet-photo-conflict.sql',
  '022-reservation-order.sql',
  '017-task-bank.sql',
].map((name) => readFileSync(new URL(`../../migrations/${name}`, import.meta.url), 'utf8'));
const tournamentActivities = (sql: SqlClient) => ({ activities: new PostgresTournamentActivities(sql) });
const runtime = { newId: randomUUID, now: () => new Date().toISOString() };
const accounts = { exists: async () => true };
const photos = { issuePhotoReadLink: async (photoId: string) => `https://photos.test/${photoId}` };
const isError = (code: ResultsError['code']) => (error: unknown) =>
  error instanceof ResultsError && error.code === code;
const forbidden = (error: unknown) => error instanceof StaffError && error.code === 'FORBIDDEN';
const scoring: ReviewDependencyFactory = (sql) => ({
  tasks: new PostgresActivityReviewTasks(sql),
  photos,
  scoring: postgresTeamScoring(sql),
});
const activityDependencies: ActivityDependencyFactory = (sql) => ({
  bank: { list: async () => [] },
  tournaments: {
    status: (id) => readPostgresTournamentStatus(sql, id),
    visible: (id, viewerId) => readPostgresTournamentVisible(sql, id, viewerId),
  },
});

async function fixture(t: TestContext) {
  const { database, open } = await testSchema(t, ...migrations);
  const tournamentId = `results-${randomUUID()}`;
  const staffStore = new PostgresStaffStore(database);
  await new AppointFirstAdministrator(staffStore, accounts, runtime).execute({
    tournamentId,
    userId: 'admin',
    actorId: 'owner',
  });
  const staff = new StaffService(staffStore, accounts, runtime);
  await staff.add({ actorId: 'admin', tournamentId, userId: 'author', roles: ['author'] });
  for (const jury of ['jury', 'jury2'])
    await staff.add({ actorId: 'admin', tournamentId, userId: jury, roles: ['jury'] });
  const tournaments = new TournamentService(new PostgresTournamentStore(database, tournamentActivities), runtime);
  await tournaments.createDraft({ id: tournamentId, name: 'Турнир' });
  let version = 1;
  const move = async (status: string) => {
    version = (await tournaments.changeStatus({ actorId: 'admin', tournamentId, status, expectedVersion: version }))
      .version;
  };
  await move('registration-opened');
  const teamService = new TeamService(
    new PostgresTeamStore(database, (sql) => ({ accounts, tournaments: new PostgresTournamentRegistration(sql) })),
    runtime,
  );
  const application = (name: string) =>
    teamService.submit({ actorId: 'leader', tournamentId, name, organization: `Школа ${name}`, leaderName: 'Иванов' });
  const confirmed = async (name: string) =>
    (await teamService.confirm({ actorId: 'admin', tournamentId, teamId: (await application(name)).id })).id;
  const teams = { a: await confirmed('Альфа'), b: await confirmed('Бета'), c: await confirmed('Гамма') };
  const pending = (await application('Заявка')).id;
  await move('registration-closed');
  await move('started');
  const activities = new ActivityService(new PostgresActivityStore(database, activityDependencies), runtime);
  const reviewsOn = (store: ReviewTransaction) => new ReviewService(store, runtime);
  const reviews = reviewsOn(new PostgresReviewStore(database, scoring));
  const results = new ResultsService(new PostgresResultsStore(database));

  const runningActivity = async (type: string, bonuses?: unknown) => {
    const created = await activities.create({ actorId: 'admin', tournamentId, name: `Игра ${type}`, type });
    const target = { tournamentId, activityId: created.id };
    for (const task of created.tasks) {
      const content = { statement: `Задача ${task.code}`, answer: `Ответ ${task.code}`, expectedVersion: 1 };
      await activities.writeTask({ ...target, actorId: 'author', code: task.code, ...content });
    }
    if (bonuses) await activities.setBonuses({ ...target, actorId: 'author', bonuses });
    await activities.changeStatus({ ...target, actorId: 'author', status: 'planned' });
    await activities.changeStatus({ ...target, actorId: 'admin', status: 'running' });
    return created.id;
  };
  const finish = (activityId: string, service = activities) =>
    service.changeStatus({ actorId: 'admin', tournamentId, activityId, status: 'finished' });
  let submitted = 0;
  const submit = (activityId: string, teamId: string, blankCode: string, taskCode: string) =>
    database.transaction(async (sql) => {
      const state = (await new PostgresActivityResults(sql).hold(tournamentId, activityId))!;
      assert.equal(state.status, 'running');
      const previous = await new PostgresReviewVerdicts(sql).forTeam({ tournamentId, activityId, teamId });
      assert.deepEqual(acceptSheet(state.type, state.config, previous, { blankCode, taskCode }), { ok: true });
      const sheetId = randomUUID();
      const at = new Date(Date.UTC(2026, 11, 3, 10, 0, submitted));
      await sql.query(
        `INSERT INTO answer_sheets (id, tournament_id, activity_id, team_id, blank_code, task_code, requested_by, state,
           reserved_at, expires_at, photo_id, submitted_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'rep', 'submitted', $7, $7::timestamptz + interval '10 minutes', $8, $7)`,
        [sheetId, tournamentId, activityId, teamId, blankCode, taskCode, at, sheetId],
      );
      await new PostgresReviewQueue(sql).enqueue({
        sheetId,
        tournamentId,
        activityId,
        teamId,
        blankCode,
        taskCode,
        photoId: randomUUID(),
        submittedAt: new Date(Date.UTC(2026, 11, 3, 10, 0, submitted++)).toISOString(),
      });
      return sheetId;
    });
  const lease = async (service: ReviewService, actorId: string, teamId: string, taskCode: string) => {
    const { card } = await service.next({
      actorId,
      tournamentId,
      activityId: null,
      teamIds: [teamId],
      taskCodes: [taskCode],
    });
    assert.ok(card, `no sheet ${taskCode} of ${teamId} in the queue`);
    return card.sheetId;
  };
  const verdict = (service: ReviewService, actorId: string, sheetId: string, value: string) =>
    service.checkAndTakeNext({
      actorId,
      tournamentId,
      sheetId,
      verdict: value,
      activityId: null,
      teamIds: ['nobody'],
      taskCodes: undefined,
    });
  const judge = async (teamId: string, taskCode: string, value: string, service = reviews, actorId = 'jury') =>
    verdict(service, actorId, await lease(service, actorId, teamId, taskCode), value);
  const table = async (activityId: string) => results.activityTable({ tournamentId, activityId, viewerId: null });
  const standings = async (activityId: string) =>
    (await table(activityId)).items.map(({ teamId, points, place, rating }) => ({ teamId, points, place, rating }));
  const tournamentResults = async () => (await results.tournamentResults({ tournamentId, viewerId: null })).items;
  return {
    database,
    open,
    tournamentId,
    teams,
    pending,
    teamService,
    activities,
    reviews,
    reviewsOn,
    results,
    runningActivity,
    finish,
    submit,
    lease,
    verdict,
    judge,
    table,
    standings,
    tournamentResults,
  };
}

function pausedStore(database: PostgresDatabase) {
  const scored = gate();
  const release = gate();
  const store = new PostgresReviewStore(database, (sql) => ({
    tasks: new PostgresActivityReviewTasks(sql),
    photos,
    scoring: {
      sheetChecked: async (sheet) => {
        await postgresTeamScoring(sql).sheetChecked(sheet);
        scored.open();
        await release.opened;
      },
    },
  }));
  return Object.assign(store, { scored: scored.opened, release: release.open });
}

const tasksOf = (row: ActivityStandingDto | undefined) =>
  Object.fromEntries(row!.tasks.map((task) => [task.taskCode, task.points]));

test('bonuses end to end: sheets, verdicts, public table, bonus balance for the jury, finish and rating', async (t) => {
  const {
    tournamentId,
    teams,
    pending,
    runningActivity,
    submit,
    judge,
    table,
    standings,
    finish,
    results,
    lease,
    verdict,
    reviews,
  } = await fixture(t);
  const activity = await runningActivity('bonuses');
  const sheetA = await submit(activity, teams.a, '+2/1', '3-1');
  await submit(activity, teams.a, 'x2/1', '4-1');
  await submit(activity, teams.a, '+2/2', '5-1');
  await submit(activity, teams.b, 'x4/1', '5-2');
  await submit(activity, teams.c, '+3/1', '3-3');
  await judge(teams.a, '3-1', 'correct');
  await judge(teams.a, '4-1', 'correct');
  const heldA = await lease(reviews, 'jury', teams.a, '5-1');
  const balance = await results.bonusBalance({ actorId: 'jury', tournamentId, sheetId: heldA });
  assert.deepEqual(
    balance.map(({ bonus, text }) => `${bonus} ${text}`),
    ['+2 4 из 6', '+3 4 из 4', '+4 2 из 2', 'x2 5 из 6', 'x3 4 из 4', 'x4 2 из 2'],
  );
  await assert.rejects(results.bonusBalance({ actorId: 'author', tournamentId, sheetId: heldA }), forbidden);
  await verdict(reviews, 'jury', heldA, 'wrong');
  const heldC = await lease(reviews, 'jury', teams.c, '3-3');
  const unchecked = await results.bonusBalance({ actorId: 'jury', tournamentId, sheetId: heldC });
  assert.equal(unchecked.find((item) => item.bonus === '+3')?.text, '3 из 4');
  await verdict(reviews, 'jury', heldC, 'wrong');
  await judge(teams.b, '5-2', 'correct');
  const running = await table(activity);
  assert.equal(running.status, 'running');
  assert.equal(running.taskCodes.length, 24);
  assert.deepEqual(await standings(activity), [
    { teamId: teams.b, points: 20, place: 1, rating: null },
    { teamId: teams.a, points: 13, place: 2, rating: null },
    { teamId: teams.c, points: 0, place: 3, rating: null },
  ]);
  assert.ok(!running.items.some((row) => row.teamId === pending));
  assert.deepEqual(tasksOf(running.items[1]), { '3-1': 5, '4-1': 8, '5-1': 0 });
  assert.deepEqual(Object.keys(running.items[0]!).sort(), [
    'name',
    'organization',
    'place',
    'points',
    'rating',
    'tasks',
    'teamId',
  ]);
  assert.equal(JSON.stringify(running).includes('Задача'), false);
  assert.equal(JSON.stringify(running).includes('Ответ'), false);
  await assert.rejects(
    results.bonusBalance({ actorId: 'jury', tournamentId, sheetId: sheetA }),
    isError('LEASE_NOT_HELD'),
  );
  await finish(activity);
  const finished = await table(activity);
  assert.equal(finished.status, 'finished');
  assert.deepEqual(
    finished.items.map(({ place, rating }) => ({ place, rating })),
    [
      { place: 1, rating: 100 },
      { place: 2, rating: 98 },
      { place: 3, rating: 96 },
    ],
  );
  const total = await results.tournamentResults({ tournamentId, viewerId: null });
  assert.deepEqual(
    total.items.map(({ teamId, rating, place, activities }) => ({ teamId, rating, place, activities })),
    [
      { teamId: teams.b, rating: 100, place: 1, activities: [{ activityId: activity, rating: 100 }] },
      { teamId: teams.a, rating: 98, place: 2, activities: [{ activityId: activity, rating: 98 }] },
      { teamId: teams.c, rating: 96, place: 3, activities: [{ activityId: activity, rating: 96 }] },
    ],
  );
  assert.equal(total.items[0]!.name, 'Бета');
  assert.equal(total.items[0]!.organization, 'Школа Бета');
});

test('the bonus set chosen by the author defines the blanks, the points and the balance', async (t) => {
  const { tournamentId, teams, runningActivity, submit, judge, standings, results, lease, verdict, reviews } =
    await fixture(t);
  const activity = await runningActivity('bonuses', [
    { operation: 'multiply', value: 5, count: 1 },
    { operation: 'add', value: 1, count: 2 },
  ]);
  await submit(activity, teams.a, 'x5/1', '5-8');
  await submit(activity, teams.a, '+1/1', '3-8');
  await judge(teams.a, '5-8', 'correct');
  const sheet = await lease(reviews, 'jury', teams.a, '3-8');
  const balance = await results.bonusBalance({ actorId: 'jury', tournamentId, sheetId: sheet });
  await verdict(reviews, 'jury', sheet, 'correct');
  assert.equal((await standings(activity))[0]!.points, 29);
  assert.deepEqual(
    balance.map(({ bonus, left, total, text }) => ({ bonus, left, total, text })),
    [
      { bonus: 'x5', left: 0, total: 1, text: '0 из 1' },
      { bonus: '+1', left: 1, total: 2, text: '1 из 2' },
    ],
  );
});

test('domino end to end: equal activity ratings are ordered by the domino tie-break', async (t) => {
  const { teams, runningActivity, submit, judge, standings, finish, tournamentResults, table } = await fixture(t);
  const activity = await runningActivity('domino');
  await submit(activity, teams.a, 'attempt-1', '0-0');
  await submit(activity, teams.b, 'attempt-1', '6-4');
  await submit(activity, teams.c, 'attempt-1', '6-6');
  await submit(activity, teams.c, 'attempt-1', '5-1');
  await judge(teams.a, '0-0', 'correct');
  await judge(teams.b, '6-4', 'correct');
  await judge(teams.c, '6-6', 'wrong');
  await submit(activity, teams.c, 'attempt-2', '6-6');
  await judge(teams.c, '5-1', 'wrong');
  await judge(teams.c, '6-6', 'wrong');
  assert.deepEqual(tasksOf((await table(activity)).items[2]), { '6-6': -6, '5-1': 0 });
  assert.deepEqual((await table(activity)).taskCodes.slice(0, 3), ['0-0', '6-6', '6-5']);
  await finish(activity);
  assert.deepEqual(await standings(activity), [
    { teamId: [teams.a, teams.b].sort()[0], points: 10, place: 1, rating: 100 },
    { teamId: [teams.a, teams.b].sort()[1], points: 10, place: 1, rating: 100 },
    { teamId: teams.c, points: -6, place: 3, rating: 96 },
  ]);
  assert.deepEqual(
    (await tournamentResults()).map(({ teamId, rating, place }) => ({ teamId, rating, place })),
    [
      { teamId: teams.a, rating: 100, place: 1 },
      { teamId: teams.b, rating: 100, place: 2 },
      { teamId: teams.c, rating: 96, place: 3 },
    ],
  );
});

test('crosses end to end: verdicts in any order rescore neighbouring cells retroactively', async (t) => {
  const { teams, runningActivity, submit, judge, table, finish, standings } = await fixture(t);
  const activity = await runningActivity('crosses');
  for (const cell of ['A1', 'A2', 'B1', 'C3']) await submit(activity, teams.a, 'answer', cell);
  for (const cell of ['A1', 'A2']) await submit(activity, teams.b, 'answer', cell);
  const cells = async (teamId: string) => tasksOf((await table(activity)).items.find((row) => row.teamId === teamId));
  await judge(teams.a, 'B1', 'correct');
  assert.deepEqual(await cells(teams.a), { A1: 0, A2: 0, B1: 1, C3: 0 });
  await judge(teams.a, 'A2', 'correct');
  assert.deepEqual(await cells(teams.a), { A1: 0, A2: 1, B1: 1, C3: 0 });
  await judge(teams.a, 'A1', 'correct');
  assert.deepEqual(await cells(teams.a), { A1: 3, A2: 2, B1: 2, C3: 0 });
  await judge(teams.a, 'C3', 'wrong');
  await judge(teams.b, 'A2', 'correct');
  await judge(teams.b, 'A1', 'wrong');
  assert.deepEqual(await cells(teams.b), { A1: 0, A2: 1 });
  await finish(activity);
  assert.deepEqual(
    (await standings(activity)).map(({ points, rating }) => ({ points, rating })),
    [
      { points: 7, rating: 100 },
      { points: 1, rating: 98 },
      { points: 0, rating: 96 },
    ],
  );
});

test('tournament results sum the ratings of finished activities only', async (t) => {
  const { teams, runningActivity, submit, judge, finish, tournamentResults } = await fixture(t);
  const bonuses = await runningActivity('bonuses');
  const crosses = await runningActivity('crosses');
  await submit(bonuses, teams.c, 'x4/1', '5-1');
  await judge(teams.c, '5-1', 'correct');
  await submit(crosses, teams.a, 'answer', 'C3');
  await judge(teams.a, 'C3', 'correct');
  await finish(bonuses);
  const firstGame = await tournamentResults();
  assert.deepEqual(
    firstGame.map(({ teamId, rating }) => ({ teamId, rating })),
    [
      { teamId: teams.c, rating: 100 },
      { teamId: [teams.a, teams.b].sort()[0], rating: 98 },
      { teamId: [teams.a, teams.b].sort()[1], rating: 98 },
    ],
  );
  await finish(crosses);
  const both = await tournamentResults();
  const byTeam = Object.fromEntries(both.map((row) => [row.teamId, row]));
  assert.equal(byTeam[teams.a]!.rating, 98 + 100);
  assert.equal(byTeam[teams.c]!.rating, 100 + 98);
  assert.equal(byTeam[teams.b]!.rating, 98 + 98);
  assert.equal(byTeam[teams.b]!.place, 3);
  assert.deepEqual(
    byTeam[teams.a]!.activities.map((item) => item.rating),
    [bonuses, crosses].sort().map((id) => (id === bonuses ? 98 : 100)),
  );
});

test('blocked and unconfirmed teams are left out of the table and the rating', async (t) => {
  const {
    teams,
    pending,
    teamService,
    tournamentId,
    runningActivity,
    submit,
    judge,
    standings,
    finish,
    tournamentResults,
  } = await fixture(t);
  const activity = await runningActivity('bonuses');
  await submit(activity, teams.a, 'x4/1', '5-1');
  await submit(activity, teams.b, '+2/1', '3-1');
  await judge(teams.a, '5-1', 'correct');
  await judge(teams.b, '3-1', 'correct');
  await teamService.block({ actorId: 'admin', tournamentId, teamId: teams.a, reason: 'gadget' });
  await finish(activity);
  const withoutA = await standings(activity);
  assert.deepEqual(withoutA, [
    { teamId: teams.b, points: 5, place: 1, rating: 100 },
    { teamId: teams.c, points: 0, place: 2, rating: 98 },
  ]);
  assert.ok(!withoutA.some((row) => row.teamId === pending));
  assert.deepEqual(
    (await tournamentResults()).map(({ teamId, place }) => ({ teamId, place })),
    [
      { teamId: teams.b, place: 1 },
      { teamId: teams.c, place: 2 },
    ],
  );
  await teamService.unblock({ actorId: 'admin', tournamentId, teamId: teams.a });
  assert.deepEqual((await standings(activity))[0], { teamId: teams.a, points: 20, place: 1, rating: 100 });
});

test('a verdict after the finish still changes the points and the rating', async (t) => {
  const { teams, runningActivity, submit, judge, finish, standings } = await fixture(t);
  const activity = await runningActivity('bonuses');
  await submit(activity, teams.b, '+2/1', '3-1');
  await judge(teams.b, '3-1', 'correct');
  await submit(activity, teams.a, 'x2/1', '5-1');
  await judge(teams.a, '5-1', 'correct');
  await submit(activity, teams.b, 'x4/1', '5-2');
  await finish(activity);
  assert.deepEqual(await standings(activity), [
    { teamId: teams.a, points: 10, place: 1, rating: 100 },
    { teamId: teams.b, points: 5, place: 2, rating: 98 },
    { teamId: teams.c, points: 0, place: 3, rating: 96 },
  ]);
  await judge(teams.b, '5-2', 'correct');
  assert.deepEqual((await standings(activity)).slice(0, 2), [
    { teamId: teams.b, points: 25, place: 1, rating: 100 },
    { teamId: teams.a, points: 10, place: 2, rating: 98 },
  ]);
});

test('two jurors checking neighbouring cells of one team at once both count in the score', async (t) => {
  const { database, open, teams, runningActivity, submit, lease, verdict, reviewsOn, table, judge } = await fixture(t);
  const activity = await runningActivity('crosses');
  await submit(activity, teams.a, 'answer', 'C5');
  await judge(teams.a, 'C5', 'wrong');
  await submit(activity, teams.a, 'answer', 'A1');
  await submit(activity, teams.a, 'answer', 'A2');
  const paused = pausedStore(database);
  const first = reviewsOn(paused);
  const second = reviewsOn(new PostgresReviewStore(open({ application_name: 'second-juror' }), scoring));
  const one = await lease(first, 'jury', teams.a, 'A1');
  const two = await lease(second, 'jury2', teams.a, 'A2');
  const checkingOne = verdict(first, 'jury', one, 'correct');
  const doneOne = Promise.allSettled([checkingOne]);
  await paused.scored;
  const checkingTwo = verdict(second, 'jury2', two, 'correct');
  const doneTwo = Promise.allSettled([checkingTwo]);
  try {
    assert.equal(await waitsForLock(database, 'second-juror'), true, 'second verdict must wait for the team score');
  } finally {
    paused.release();
    await Promise.all([doneOne, doneTwo]);
  }
  await checkingOne;
  await checkingTwo;
  const row = (await table(activity)).items.find((item) => item.teamId === teams.a);
  assert.deepEqual(tasksOf(row), { C5: 0, A1: 2, A2: 2 });
  assert.equal(row!.points, 4);
});

test('scoring runs inside the verdict transaction and needs an existing activity', async (t) => {
  const { database, tournamentId, teams, runningActivity, submit, reviewsOn, lease, verdict, judge, standings } =
    await fixture(t);
  const activity = await runningActivity('bonuses');
  await submit(activity, teams.a, '+2/1', '3-1');
  const failing = reviewsOn(
    new PostgresReviewStore(database, (sql) => ({
      tasks: new PostgresActivityReviewTasks(sql),
      photos,
      scoring: {
        sheetChecked: async () => {
          throw new Error('scoring failed');
        },
      },
    })),
  );
  await assert.rejects(
    verdict(failing, 'jury', await lease(failing, 'jury', teams.a, '3-1'), 'correct'),
    /scoring failed/,
  );
  assert.equal((await standings(activity))[0]!.points, 0);
  await judge(teams.a, '3-1', 'correct');
  assert.equal((await standings(activity))[0]!.points, 5);
  await assert.rejects(
    database.transaction((sql) =>
      postgresTeamScoring(sql).sheetChecked({ tournamentId, activityId: 'missing', teamId: teams.a }),
    ),
    isError('NOT_FOUND'),
  );
});

test('tables and tournament results return every playing team in one answer', async (t) => {
  const { database, results, tournamentId, runningActivity, teams, submit, lease, reviews } = await fixture(t);
  const big = `results-big-${randomUUID()}`;
  await database.transaction(async (sql) => {
    await sql.query(
      `INSERT INTO tournaments (id, name, status, version, created_at, status_changed_at)
       VALUES ($1, 'Большой', 'started', 1, now(), now())`,
      [big],
    );
    await sql.query(
      `INSERT INTO teams (id, tournament_id, leader_id, name, organization, leader_name, status, submitted_at,
         confirmed_at, confirmed_by)
       SELECT 'team-' || lpad(n::text, 4, '0'), $1, 'leader', 'Команда ' || n, 'Школа', 'Иванов', 'confirmed', now(),
         now(), 'admin'
       FROM generate_series(1, 520) AS n`,
      [big],
    );
    await sql.query(
      `INSERT INTO activities (id, tournament_id, name, type, status, created_at, created_by)
       SELECT 'activity-' || lpad(n::text, 4, '0'), $1, 'Домино ' || n, 'domino', 'finished', now(), 'admin'
       FROM generate_series(1, 101) AS n`,
      [big],
    );
  });
  const total = await results.tournamentResults({ tournamentId: big, viewerId: null });
  assert.equal(total.items.length, 520);
  assert.deepEqual(Object.keys(total), ['items']);
  assert.equal(total.items[0]!.activities.length, 101);
  assert.ok(total.items.every((item) => item.place === 1 && item.rating === 10100));
  assert.equal(total.items[519]!.teamId, 'team-0520');
  const table = await results.activityTable({ tournamentId: big, activityId: 'activity-0001', viewerId: null });
  assert.equal(table.items.length, 520);
  assert.equal('nextCursor' in table, false);
  const activity = await runningActivity('domino');
  await assert.rejects(
    results.activityTable({ tournamentId, activityId: 'missing', viewerId: null }),
    isError('NOT_FOUND'),
  );
  await assert.rejects(
    results.activityTable({ tournamentId: big, activityId: activity, viewerId: null }),
    isError('NOT_FOUND'),
  );
  for (const id of ['', ' ', 'x'.repeat(201)]) {
    await assert.rejects(
      results.activityTable({ tournamentId, activityId: id, viewerId: null }),
      isError('INVALID_INPUT'),
    );
    await assert.rejects(results.tournamentResults({ tournamentId: id, viewerId: null }), isError('INVALID_INPUT'));
    await assert.rejects(
      results.bonusBalance({ actorId: 'jury', tournamentId, sheetId: id }),
      isError('INVALID_INPUT'),
    );
  }
  await submit(activity, teams.a, 'attempt-1', '0-0');
  const dominoSheet = await lease(reviews, 'jury', teams.a, '0-0');
  await assert.rejects(
    results.bonusBalance({ actorId: 'jury', tournamentId, sheetId: dominoSheet }),
    isError('INVALID_INPUT'),
  );
  await assert.rejects(
    results.bonusBalance({ actorId: 'jury', tournamentId, sheetId: 'missing' }),
    isError('NOT_FOUND'),
  );
  const noFinished = await results.tournamentResults({ tournamentId, viewerId: null });
  assert.deepEqual(
    noFinished.items.map(({ place, rating, activities }) => ({ place, rating, activities })),
    Array(3).fill({ place: 1, rating: 0, activities: [] }),
  );
});

test('HTTP adapter publishes tables and results and keeps bonus balance for the jury', async (t) => {
  const { results, tournamentId, teams, runningActivity, submit, lease, verdict, reviews } = await fixture(t);
  const routes = createResultsRoutes(results);
  const activity = await runningActivity('bonuses');
  await submit(activity, teams.a, '+2/1', '3-1');
  const sheet = await lease(reviews, 'jury', teams.a, '3-1');
  const base = `/tournaments/${tournamentId}`;
  const get = (url: string, principal: { userId: string } | null = null) => routes({ method: 'GET', url, principal });
  const bonuses = `${base}/results/sheets/${sheet}/bonuses`;
  const balance = await get(bonuses, { userId: 'jury' });
  assert.equal(balance.status, 200);
  assert.equal((balance.body as { text: string }[])[0]!.text, '5 из 6');
  assert.equal((await get(bonuses, { userId: 'jury2' })).status, 409);
  await verdict(reviews, 'jury', sheet, 'correct');
  const tablePage = await get(`${base}/activities/${activity}/results`);
  assert.equal(tablePage.status, 200);
  const body = tablePage.body as { items: { teamId: string; points: number }[] };
  assert.deepEqual(body.items[0], { ...body.items[0], teamId: teams.a, points: 5 });
  assert.equal(body.items.length, 3);
  assert.equal(JSON.stringify(tablePage.body).includes('Ответ'), false);
  assert.equal((await get(`${base}/results`)).status, 200);
  assert.equal((await get(bonuses)).status, 401);
  assert.equal((await get(bonuses, { userId: 'author' })).status, 403);
  assert.equal((await get(`${base}/activities/missing/results`)).status, 404);
  assert.equal((await get(`${base}/activities/%XX/results`)).status, 400);
  assert.equal((await get(`${base}/other`)).status, 404);
  assert.equal((await routes({ method: 'POST', url: `${base}/results`, principal: null })).status, 405);
  const broken = {
    visibleVersion: async () => 1,
    run: async () => {
      throw new Error('database unavailable');
    },
  };
  await assert.rejects(
    createResultsRoutes(new ResultsService(broken))({ method: 'GET', url: `${base}/results`, principal: null }),
    /database unavailable/,
  );
  const badStaff = {
    visibleVersion: async () => 1,
    run: async () => {
      throw new StaffError('INVALID_INPUT', 'broken integration');
    },
  };
  await assert.rejects(
    createResultsRoutes(new ResultsService(badStaff))({ method: 'GET', url: bonuses, principal: { userId: 'jury' } }),
    /broken integration/,
  );
});

test('a draft tournament hides its table and results from guests and shows them to its organizer', async (t) => {
  const { database, results, tournamentId, runningActivity } = await fixture(t);
  const activity = await runningActivity('crosses');
  await database.transaction((sql) =>
    sql.query("UPDATE tournaments SET status = 'draft' WHERE id = $1", [tournamentId]),
  );
  for (const viewerId of [null, 'jury']) {
    await assert.rejects(results.activityTable({ tournamentId, activityId: activity, viewerId }), isError('NOT_FOUND'));
    await assert.rejects(results.tournamentResults({ tournamentId, viewerId }), isError('NOT_FOUND'));
  }
  assert.equal(
    (await results.activityTable({ tournamentId, activityId: activity, viewerId: 'admin' })).items.length,
    3,
  );
  assert.equal((await results.tournamentResults({ tournamentId, viewerId: 'admin' })).items.length, 3);
  const routes = createResultsRoutes(results);
  const url = `/tournaments/${tournamentId}/results`;
  assert.equal((await routes({ method: 'GET', url, principal: null })).status, 404);
  assert.equal((await routes({ method: 'GET', url, principal: { userId: 'admin' } })).status, 200);
});

test('bonus balance is shown only to the juror holding the sheet and counts reservations waiting for a photo', async (t) => {
  const { database, tournamentId, teams, runningActivity, submit, lease, verdict, reviews, results } = await fixture(t);
  const activity = await runningActivity('bonuses');
  await submit(activity, teams.a, '+2/1', '3-1');
  await database.transaction(async (sql) => {
    const reserve = (id: string, blankCode: string, taskCode: string, state: string, reason: string | null) =>
      sql.query(
        `INSERT INTO answer_sheets (id, tournament_id, activity_id, team_id, blank_code, task_code, requested_by, state,
           reserved_at, expires_at, rejected_at, reject_reason)
         VALUES ($1, $2, $3, $4, $5, $6, 'rep', $7, now(), now() + interval '10 minutes',
           CASE WHEN $8::text IS NULL THEN NULL ELSE now() END, $8)`,
        [id, tournamentId, activity, teams.a, blankCode, taskCode, state, reason],
      );
    await reserve(randomUUID(), '+2/2', '4-1', 'awaiting-photo', null);
    await reserve(randomUUID(), '+2/3', '4-2', 'rejected', 'reservation-expired');
  });
  const sheet = await lease(reviews, 'jury', teams.a, '3-1');
  const balance = await results.bonusBalance({ actorId: 'jury', tournamentId, sheetId: sheet });
  assert.equal(balance.find((item) => item.bonus === '+2')?.text, '4 из 6');
  await assert.rejects(
    results.bonusBalance({ actorId: 'jury2', tournamentId, sheetId: sheet }),
    isError('LEASE_NOT_HELD'),
  );
  const later = new ResultsService(new PostgresResultsStore(database), {
    now: () => new Date(Date.now() + 60 * 60_000).toISOString(),
  });
  await assert.rejects(
    later.bonusBalance({ actorId: 'jury', tournamentId, sheetId: sheet }),
    isError('LEASE_NOT_HELD'),
  );
  await verdict(reviews, 'jury', sheet, 'correct');
  await assert.rejects(
    results.bonusBalance({ actorId: 'jury', tournamentId, sheetId: sheet }),
    isError('LEASE_NOT_HELD'),
  );
});

class CountedResultsStore extends PostgresResultsStore {
  builds = 0;
  beforeRead: () => Promise<void> = async () => {};
  afterRead: () => Promise<void> = async () => {};

  override async run<T>(operation: (context: ResultsContext) => Promise<T>): Promise<T> {
    this.builds++;
    await this.beforeRead();
    return super.run(async (context) => {
      const built = await operation(context);
      await this.afterRead();
      return built;
    });
  }
}

test('viewers share one build of the table and the totals until the data changes, and every change is seen by the next request', async (t) => {
  const { database, tournamentId, teams, pending, teamService, activities, runningActivity, submit, judge, finish } =
    await fixture(t);
  const activityId = await runningActivity('crosses');
  const draft = await activities.create({ actorId: 'admin', tournamentId, name: 'Черновик', type: 'bonuses' });
  await submit(activityId, teams.a, 'answer', 'A1');
  const store = new CountedResultsStore(database);
  const service = new ResultsService(store);
  const table = () => service.activityTable({ tournamentId, activityId, viewerId: null });
  const totals = () => service.tournamentResults({ tournamentId, viewerId: null });
  const views = await Promise.all(Array.from({ length: 30 }, () => Promise.all([table(), totals()])));
  assert.equal(store.builds, 2);
  assert.equal(new Set(views.map((view) => JSON.stringify(view))).size, 1);

  const member = { actorId: 'admin', tournamentId, teamId: teams.b };
  const names = async () => (await table()).items.map((item) => item.name).sort();
  const changes: [() => Promise<unknown>, () => Promise<void>][] = [
    [
      () => judge(teams.a, 'A1', 'correct'),
      async () => assert.equal((await table()).items.find((item) => item.teamId === teams.a)!.points, 1),
    ],
    [
      () => teamService.block({ ...member, reason: 'gadget' }),
      async () => assert.deepEqual(await names(), ['Альфа', 'Гамма']),
    ],
    [() => teamService.unblock(member), async () => assert.deepEqual(await names(), ['Альфа', 'Бета', 'Гамма'])],
    [
      () => teamService.confirm({ ...member, teamId: pending }),
      async () => assert.deepEqual(await names(), ['Альфа', 'Бета', 'Гамма', 'Заявка']),
    ],
    [() => finish(activityId), async () => assert.equal((await table()).items[0]!.rating, 100)],
    [
      () => database.transaction((sql) => sql.query('DELETE FROM teams WHERE id = $1', [pending])),
      async () => assert.deepEqual(await names(), ['Альфа', 'Бета', 'Гамма']),
    ],
  ];
  for (const [change, seen] of changes) {
    const before: number = store.builds;
    await change();
    await seen();
    await Promise.all([table(), totals(), table(), totals()]);
    assert.equal(store.builds, before + 2);
  }
  const settled = store.builds;
  await activities.setBonuses({
    actorId: 'author',
    tournamentId,
    activityId: draft.id,
    bonuses: [{ operation: 'add', value: 5, count: 1 }],
  });
  await assert.rejects(
    database.transaction(async (sql) => {
      await sql.query('UPDATE team_scores SET points = 99');
      throw new Error('rolled back');
    }),
    /rolled back/,
  );
  await Promise.all([table(), totals()]);
  assert.equal(store.builds, settled);
  await assert.rejects(
    service.activityTable({ tournamentId, activityId: 'missing', viewerId: null }),
    isError('NOT_FOUND'),
  );
  const empty = `empty-${randomUUID()}`;
  await new TournamentService(new PostgresTournamentStore(database, tournamentActivities), runtime).createDraft({
    id: empty,
    name: 'Пустой',
  });
  await database.transaction((sql) => sql.query("UPDATE tournaments SET status = 'started' WHERE id = $1", [empty]));
  assert.deepEqual(await service.tournamentResults({ tournamentId: empty, viewerId: null }), { items: [] });
});

test('a verdict committed while the table is being built is not hidden by that older snapshot', async (t) => {
  const { database, tournamentId, teams, runningActivity, submit, judge } = await fixture(t);
  const activityId = await runningActivity('crosses');
  await submit(activityId, teams.a, 'answer', 'A1');
  const store = new CountedResultsStore(database);
  const service = new ResultsService(store);
  const points = async () =>
    (await service.activityTable({ tournamentId, activityId, viewerId: null })).items.find(
      (item) => item.teamId === teams.a,
    )!.points;
  const read = gate();
  const release = gate();
  store.afterRead = async () => {
    read.open();
    await release.opened;
  };
  const early = points();
  await read.opened;
  store.afterRead = async () => {};
  await judge(teams.a, 'A1', 'correct');
  assert.equal(await points(), 1);
  release.open();
  assert.equal(await early, 0);
  assert.equal(await points(), 1);
  assert.equal(store.builds, 2);
});

test('a verdict committed between reading the version and building the table is built once and seen by both viewers', async (t) => {
  const { database, tournamentId, teams, runningActivity, submit, judge } = await fixture(t);
  const activityId = await runningActivity('crosses');
  for (const [held, taskCode, expected] of [
    ['afterRead', 'A1', 1],
    ['beforeRead', 'B2', 2],
  ] as const) {
    await submit(activityId, teams.a, 'answer', taskCode);
    const store = new CountedResultsStore(database);
    const service = new ResultsService(store);
    const points = async () =>
      (await service.activityTable({ tournamentId, activityId, viewerId: null })).items.find(
        (item) => item.teamId === teams.a,
      )!.points;
    const versionRead = gate();
    const committed = gate();
    const building = gate();
    const release = gate();
    store.beforeRead = async () => {
      versionRead.open();
      await committed.opened;
      if (held === 'beforeRead') await release.opened;
    };
    store.afterRead = async () => {
      building.open();
      if (held === 'afterRead') await release.opened;
    };
    const first = points();
    await versionRead.opened;
    await judge(teams.a, taskCode, 'correct');
    committed.open();
    if (held === 'afterRead') await building.opened;
    const second = points();
    await store.visibleVersion(tournamentId, null);
    await delay(100);
    release.open();
    assert.deepEqual(await Promise.all([first, second]), [expected, expected]);
    assert.equal(store.builds, 1);
  }
});

test('a snapshot cache keeps the most recently read tables only, serves a newer build and forgets a failed one', async () => {
  const cache = new SnapshotCache<string>(2);
  const built: string[] = [];
  const read = (key: string, version: number, actual = version) =>
    cache.get(key, version, async (versionRead) => {
      built.push(key + version);
      versionRead(actual);
      return `${key}@${actual}`;
    });
  assert.equal(await read('a', 1, 3), 'a@3');
  assert.equal(await read('a', 2), 'a@3');
  assert.equal(await read('a', 3), 'a@3');
  await read('b', 1);
  await read('a', 3);
  await read('c', 1);
  await read('a', 3);
  await read('b', 1);
  assert.deepEqual(built, ['a1', 'b1', 'c1', 'b1']);
  const failing = () => cache.get('d', 1, () => Promise.reject(new Error('database unavailable')));
  await assert.rejects(failing(), /database unavailable/);
  assert.equal(await read('d', 1), 'd@1');
  const first = gate();
  const stale = cache.get('d', 2, async (versionRead) => {
    versionRead(2);
    await first.opened;
    throw new Error('late failure');
  });
  assert.equal(await read('d', 3), 'd@3');
  first.open();
  await assert.rejects(stale, /late failure/);
  assert.equal(await read('d', 3), 'd@3');
  assert.deepEqual(built.slice(4), ['d1', 'd3']);
});

test('a table still being built is not pushed out of the cache by other tables', async () => {
  const cache = new SnapshotCache<string>(1);
  const slow = gate();
  let builds = 0;
  const table = () =>
    cache.get('table', 1, async (versionRead) => {
      builds++;
      versionRead(1);
      await slow.opened;
      return 'table';
    });
  const other = (key: string) => cache.get(key, 1, async () => key);
  const first = table();
  await other('b');
  await other('c');
  const second = table();
  slow.open();
  assert.deepEqual(await Promise.all([first, second]), ['table', 'table']);
  assert.equal(builds, 1);
});

test('requests for a newer version wait for the running build to name its version, then share it or start one build together', async () => {
  const cache = new SnapshotCache<string>();
  const builds: { name: (version: number) => void; finish: (value: string) => void; fail: () => void }[] = [];
  const read = (version: number) =>
    cache.get(
      'table',
      version,
      (name) =>
        new Promise((finish, reject) => {
          builds.push({ name, finish, fail: () => reject(new Error('database unavailable')) });
        }),
    );
  const oldest = read(1);
  const newer = [read(2), read(2), read(2)];
  await delay(0);
  assert.equal(builds.length, 1);
  builds[0]!.name(1);
  await delay(0);
  assert.equal(builds.length, 2);
  builds[1]!.name(3);
  newer.push(read(3));
  builds[1]!.finish('three');
  builds[0]!.finish('one');
  assert.equal(await oldest, 'one');
  assert.deepEqual(await Promise.all(newer), ['three', 'three', 'three', 'three']);
  assert.equal(await read(3), 'three');
  assert.equal(builds.length, 2);

  const broken = read(4);
  const waiting = [read(5), read(5)];
  await delay(0);
  assert.equal(builds.length, 3);
  builds[2]!.fail();
  await assert.rejects(broken, /database unavailable/);
  await delay(0);
  assert.equal(builds.length, 4);
  builds[3]!.name(5);
  builds[3]!.finish('five');
  assert.deepEqual(await Promise.all(waiting), ['five', 'five']);
});
