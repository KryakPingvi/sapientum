import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import type { PrintDocument, PrintedBlankDto } from '@sapientum/contracts/printing';
import type { UploadTicketResponse } from '@sapientum/contracts/sheets';
import { taskCodes } from '@sapientum/game-rules';
import { BrowserPrinter, PostgresPrintStore, PrintService, createPrintRoutes } from '../src/modules/printing/index.js';
import { AppointFirstAdministrator, PostgresStaffStore, StaffService } from '../src/modules/staff/index.js';
import {
  PostgresSubmissionStore,
  SubmissionService,
  createSubmissionRoutes,
} from '../src/modules/submissions/index.js';
import { testSchema } from './database.js';
import { blockTeam, playingDependencies, reviewItems, seedPlay, sheetMigrations } from './playing-world.js';
import { cut } from './print-sheets.js';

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
  const print = async (id: string, body: { teamId?: string }) => {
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

test('only an organizer can print blanks, and a bad team selection never falls back to printing everyone', async (t) => {
  const { database, routes } = await fixture(t);
  assert.equal((await routes({ ...request, principal: null })).status, 401);
  for (const userId of ['author', 'rep'])
    assert.equal((await routes({ ...request, principal: { userId } })).status, 403);
  assert.equal((await routes({ ...request, url: '/tournaments/other/activities/elsewhere/print/blanks' })).status, 403);
  assert.equal((await routes({ ...request, url: path('elsewhere') })).status, 404);
  for (const id of ['draft', 'finished']) assert.equal((await routes({ ...request, url: path(id) })).status, 409);
  for (const body of [null, { team: teamId }, { teamId: null }, { teamId: 1 }, { teamId: '' }])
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
    await service.photoReady({ sheetId: sheet.id, photoId: 'photo-' + game, uploadedAt: at, sentAt: at });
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
