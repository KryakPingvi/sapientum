import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { PRINT_BATCH_SHEETS, type PrintDocument, type PrintedBlankDto } from '@sapientum/contracts/printing';
import type { UploadTicketResponse } from '@sapientum/contracts/sheets';
import { printedBlanks, taskCodes } from '@sapientum/game-rules';
import { BrowserPrinter, PostgresPrintStore, PrintService, createPrintRoutes } from '../src/modules/printing/index.js';
import { AppointFirstAdministrator, PostgresStaffStore, StaffService } from '../src/modules/staff/index.js';
import {
  PostgresSubmissionStore,
  SubmissionService,
  createSubmissionRoutes,
} from '../src/modules/submissions/index.js';
import type { PostgresDatabase } from '../src/infrastructure/postgres.js';
import { testSchema } from './database.js';
import { blockTeam, playingDependencies, reviewItems, seedPlay, sheetMigrations } from './playing-world.js';
import { cut, everyBatch } from './print-sheets.js';

const tournamentId = 'cup';
const organizer = { userId: 'organizer' };
const teamId = 'team-2/ёж+6';
const path = (id: string) => `/tournaments/${tournamentId}/activities/${id}/print/blanks`;
const request = { method: 'POST', url: path('bonuses'), principal: organizer, body: {} };

async function fixture(t: TestContext) {
  const { database } = await testSchema(t, ...sheetMigrations);
  await seedPlay(database, tournamentId, {
    activities: {
      bonuses: ['bonuses', 'running'],
      domino: ['domino', 'running'],
      crosses: ['crosses', 'running'],
      labyrinth: ['labyrinth', 'running'],
      custom: ['bonuses', 'planned'],
      draft: ['domino', 'draft'],
      finished: ['labyrinth', 'finished'],
    },
    teams: { 'team-1': 'confirmed', [teamId]: 'confirmed', waiting: 'pending', blocked: 'confirmed' },
  });
  await seedPlay(database, 'other', {
    activities: { elsewhere: ['crosses', 'running'] },
    teams: { foreign: 'confirmed' },
  });
  await blockTeam(database, 'blocked');
  await database.transaction(async (sql) => {
    await sql.query('UPDATE teams SET name = $1 WHERE id = $2', ['Гипотеза', teamId]);
    await sql.query("UPDATE activities SET bonuses = $1 WHERE id = 'custom'", [
      JSON.stringify([{ operation: 'multiply', value: 7, count: 2 }]),
    ]);
  });
  const staff = new PostgresStaffStore(database);
  const accounts = { exists: async () => true };
  const runtime = { newId: randomUUID, now: () => new Date().toISOString() };
  const actorId = organizer.userId;
  await new AppointFirstAdministrator(staff, accounts, runtime).execute({
    tournamentId,
    actorId: 'owner',
    userId: actorId,
  });
  const members = new StaffService(staff, accounts, runtime);
  await members.add({ tournamentId, actorId, userId: 'rep', roles: ['representative'] });
  await members.add({ tournamentId, actorId, userId: 'author', roles: ['author'] });
  const routes = createPrintRoutes(new PrintService(new PostgresPrintStore(database), new BrowserPrinter()));
  const print = async (id: string, body: { teamId?: string; after?: string }) => {
    const response = await routes({ ...request, url: path(id), body });
    assert.equal(response.status, 200);
    return response.body as PrintDocument<PrintedBlankDto>;
  };
  return { database, routes, print };
}

test('cutting eight slots per page keeps each eligible team together with unique, stable, readable blank numbers', async (t) => {
  const { print } = await fixture(t);
  const seen = new Set<string>();
  for (const [game, count] of [
    ['bonuses', 24],
    ['domino', 55],
    ['crosses', 25],
    ['labyrinth', 25],
  ] as const) {
    const all = await print(game, {});
    assert.deepEqual(all.activity, { id: game, name: game, type: game, status: 'running' });
    assert.equal(all.pages.length, Math.ceil((2 * count) / 8));
    assert.deepEqual(all.batch, { from: 1, to: 2, total: 2, next: null });
    const cards = cut(all, 8);
    assert.equal(cards.length, count * 2);
    for (const [index, card] of cards.entries()) {
      assert.equal(card.teamId, index < count ? 'team-1' : teamId);
      assert.equal(card.teamName, index < count ? 'team-1' : 'Гипотеза');
      assert.equal(card.number, (index % count) + 1);
      assert.match(card.qr, /^[\x20-\x7e]+$/);
      assert.deepEqual(JSON.parse(card.qr), [
        'sap1',
        tournamentId,
        game,
        card.teamId,
        card.blankCode,
        card.taskCode,
        card.number,
      ]);
      assert.ok(!seen.has(card.qr));
      seen.add(card.qr);
    }
    const selected = cut(await print(game, { teamId }), 8);
    assert.deepEqual(selected, cards.slice(count));
    if (game === 'bonuses') {
      assert.ok(selected.every((card) => card.taskCode === null));
      assert.deepEqual(
        selected.map((card) => card.blankCode),
        ['+', 'x'].flatMap((sign) =>
          [6, 4, 2].flatMap((quantity, i) => Array.from({ length: quantity }, (_, j) => `${sign}${i + 2}/${j + 1}`)),
        ),
      );
    } else if (game === 'domino') {
      assert.deepEqual(
        selected.map((card) => [card.taskCode, card.blankCode]),
        taskCodes('domino').flatMap((tile) =>
          tile === '0-0'
            ? [[tile, 'attempt-1']]
            : [
                [tile, 'attempt-1'],
                [tile, 'attempt-2'],
              ],
        ),
      );
    } else {
      assert.deepEqual(
        selected.map((card) => card.taskCode),
        [...'ABCDE'].flatMap((row) => [1, 2, 3, 4, 5].map((n) => row + n)),
      );
      assert.ok(selected.every((card) => card.blankCode === 'answer'));
    }
  }
  const custom = cut(await print('custom', { teamId }), 8);
  assert.deepEqual(
    custom.map((card) => card.blankCode),
    ['x7/1', 'x7/2'],
  );
});

async function addTeams(database: PostgresDatabase, count: number) {
  await database.transaction((sql) =>
    sql.query(
      `INSERT INTO teams (id, tournament_id, leader_id, name, organization, leader_name, status, submitted_at,
         confirmed_at, confirmed_by)
       SELECT 'load-' || lpad(n::text, 4, '0'), $1, 'leader', 'Команда ' || n, 'Школа', 'Иванов', 'confirmed', now(),
         now(), 'admin'
       FROM generate_series(1, $2::int) AS n`,
      [tournamentId, count],
    ),
  );
}

test('blanks of 50, 200 and 500 teams come in bounded batches that join into one stack in team order', async (t) => {
  const { database, print } = await fixture(t);
  await database.transaction((sql) => sql.query("DELETE FROM teams WHERE id IN ('team-1', $1)", [teamId]));
  for (const count of [50, 200, 500]) {
    await database.transaction((sql) => sql.query("DELETE FROM teams WHERE id LIKE 'load-%'"));
    await addTeams(database, count);
    for (const game of ['bonuses', 'domino', 'crosses'] as const) {
      const batches = await everyBatch<PrintedBlankDto>((after) => print(game, after === undefined ? {} : { after }));
      const set = printedBlanks(game, {});
      const perBatch = Math.floor((PRINT_BATCH_SHEETS * 8) / set.length);
      assert.equal(batches.length, Math.ceil(count / perBatch));
      for (const batch of batches) {
        assert.ok(batch.pages.length <= PRINT_BATCH_SHEETS);
        assert.ok(JSON.stringify(batch).length < 150_000);
      }
      const cards = batches.flatMap((batch) => cut(batch, 8));
      assert.deepEqual(
        cards.map((card) => [card.teamId, card.number, card.blankCode, card.taskCode]),
        Array.from({ length: count }, (_, team) =>
          set.map(({ blankCode, taskCode }, index) => [
            `load-${String(team + 1).padStart(4, '0')}`,
            index + 1,
            blankCode,
            taskCode,
          ]),
        ).flat(),
      );
    }
  }
});

test('a team blocked or confirmed between batches neither repeats nor drops the blanks of the others', async (t) => {
  const { database, print } = await fixture(t);
  await addTeams(database, 40);
  const first = await print('domino', {});
  const last = first.batch.next!;
  await blockTeam(database, 'load-0002');
  await blockTeam(database, last);
  await database.transaction((sql) =>
    sql.query(
      "UPDATE teams SET status = 'confirmed', confirmed_at = now(), confirmed_by = 'admin' WHERE id = 'waiting'",
    ),
  );
  const rest = await everyBatch<PrintedBlankDto>((after) => print('domino', { after: after ?? last }));
  const teamsOf = (batch: PrintDocument<PrintedBlankDto>) => [...new Set(cut(batch, 8).map((card) => card.teamId))];
  const printed = [first, ...rest].flatMap(teamsOf);
  assert.equal(new Set(printed).size, printed.length);
  assert.equal(printed.length, 43);
  assert.equal(printed.at(-1), 'waiting');
  assert.equal(rest.at(-1)!.batch.to, 41);
});

test('only an organizer can print blanks, and a bad team selection never falls back to printing everyone', async (t) => {
  const { database, routes } = await fixture(t);
  assert.equal((await routes({ ...request, principal: null })).status, 401);
  for (const userId of ['author', 'rep'])
    assert.equal((await routes({ ...request, principal: { userId } })).status, 403);
  assert.equal((await routes({ ...request, url: '/tournaments/other/activities/elsewhere/print/blanks' })).status, 403);
  assert.equal((await routes({ ...request, url: path('elsewhere') })).status, 404);
  for (const id of ['draft', 'finished']) assert.equal((await routes({ ...request, url: path(id) })).status, 409);
  for (const body of [
    null,
    { team: teamId },
    { teamId: null },
    { teamId: 1 },
    { teamId: '' },
    { after: 1 },
    { after: '' },
  ])
    assert.equal((await routes({ ...request, body })).status, 400);
  for (const id of ['waiting', 'blocked', 'foreign', 'missing']) {
    const denied = await routes({ ...request, body: { teamId: id } });
    assert.equal(denied.status, 409);
    assert.equal((denied.body as { code: string }).code, 'TEAM_NOT_ELIGIBLE');
  }
  await blockTeam(database, 'team-1');
  await blockTeam(database, teamId);
  const empty = await routes(request);
  assert.equal(empty.status, 409);
  assert.equal((empty.body as { code: string }).code, 'NO_PLAYING_TEAMS');
});

test('all printed Domino attempts and the other games use the manual submission codes, with a separate task for Bonuses', async (t) => {
  const { database, print } = await fixture(t);
  let time = Date.parse('2026-12-20T12:00:00Z');
  const service = new SubmissionService(
    new PostgresSubmissionStore(database, playingDependencies),
    { issue: async (id) => id },
    { newId: randomUUID, now: () => new Date(time++) },
  );
  const submit = createSubmissionRoutes(service);
  const reserve = (game: string, card: PrintedBlankDto, taskCode = card.taskCode) =>
    submit({
      method: 'POST',
      url: `/tournaments/${tournamentId}/activities/${game}/sheets`,
      principal: { userId: 'rep' },
      body: { teamId: card.teamId, blankCode: card.blankCode, taskCode },
    });
  const domino = cut(await print('domino', { teamId }), 8);
  assert.equal((await reserve('domino', domino[2]!)).status, 409);
  for (const attempt of ['attempt-1', 'attempt-2']) {
    for (const card of domino.filter((card) => card.blankCode === attempt))
      assert.equal((await reserve('domino', card)).status, 201);
  }
  for (const game of ['bonuses', 'crosses', 'labyrinth']) {
    const card = cut(await print(game, { teamId }), 8).at(-1)!;
    if (game === 'bonuses') assert.equal((await reserve(game, card)).status, 400);
    const task = card.taskCode ?? '3-7';
    const result = await reserve(game, card, task);
    assert.equal(result.status, 201);
    const { sheet } = result.body as UploadTicketResponse;
    const at = new Date(time).toISOString();
    await service.photoReady({ sheetId: sheet.id, photoId: 'photo-' + game, uploadedAt: at });
  }
  const queue = await reviewItems(database);
  assert.deepEqual(
    queue.map((row) => [row.teamId, row.activityId, row.blankCode, row.taskCode]),
    [
      [teamId, 'bonuses', 'x4/2', '3-7'],
      [teamId, 'crosses', 'answer', 'E5'],
      [teamId, 'labyrinth', 'answer', 'E5'],
    ],
  );
  const used = cut(await print('crosses', { teamId }), 8).at(-1)!;
  assert.equal((await reserve('crosses', used)).status, 409);
});
