import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import { PRINT_BATCH_SHEETS, type PrintDocument, type PrintedTaskDto } from '@sapientum/contracts/printing';
import { taskCodes } from '@sapientum/game-rules';
import { ActivityService, PostgresActivityStore, demoTaskBank } from '../src/modules/activities/index.js';
import {
  BrowserPrinter,
  PostgresPrintStore,
  PrintService,
  createPrintRoutes,
  type PrintJob,
} from '../src/modules/printing/index.js';
import { AppointFirstAdministrator, PostgresStaffStore, StaffService } from '../src/modules/staff/index.js';
import { readPostgresTournamentStatus, readPostgresTournamentVisible } from '../src/modules/tournaments/index.js';
import { testSchema } from './database.js';
import { seedPlay, sheetMigrations } from './playing-world.js';
import { cut, everyBatch } from './print-sheets.js';

const tournamentId = 'print';
const actorId = 'organizer';
const runtime = { newId: randomUUID, now: () => new Date().toISOString() };
const accounts = { exists: async () => true };
const author = { userId: 'author' };
const path = (id: string) => `/tournaments/${tournamentId}/activities/${id}/print/tasks`;
const request = { method: 'POST', url: path('missing'), principal: author, body: { copies: 1 } };

async function fixture(t: TestContext) {
  const migration = readFileSync(new URL('../../migrations/017-task-bank.sql', import.meta.url), 'utf8');
  const { database } = await testSchema(t, ...sheetMigrations, migration);
  await seedPlay(database, tournamentId, { activities: { incomplete: ['domino', 'planned'] }, teams: {} });
  await seedPlay(database, 'other', { activities: { foreign: ['crosses', 'running'] }, teams: {} });
  const staff = new PostgresStaffStore(database);
  await new AppointFirstAdministrator(staff, accounts, runtime).execute({
    tournamentId,
    actorId: 'owner',
    userId: actorId,
  });
  await new StaffService(staff, accounts, runtime).add({ tournamentId, actorId, userId: 'author', roles: ['author'] });
  const store = new PostgresPrintStore(database);
  const routes = createPrintRoutes(new PrintService(store, new BrowserPrinter()));
  const activities = new ActivityService(
    new PostgresActivityStore(database, (sql) => ({
      bank: demoTaskBank,
      tournaments: {
        status: (id) => readPostgresTournamentStatus(sql, id),
        visible: (id, viewerId) => readPostgresTournamentVisible(sql, id, viewerId),
      },
    })),
    runtime,
  );
  return { store, activities, routes };
}

test('cutting the stack gives complete task sets in game order without answers, only while planned or running', async (t) => {
  const { activities, routes, store } = await fixture(t);
  const game = await activities.create({ actorId, tournamentId, name: 'Лабиринт', type: 'labyrinth' });
  const target = { actorId: author.userId, tournamentId, activityId: game.id };
  const print = (copies: number, after?: string) =>
    routes({ ...request, url: path(game.id), body: after === undefined ? { copies } : { copies, after } });
  assert.equal((await print(2)).status, 409);
  const expected = taskCodes('labyrinth').map((code) => ({ code, statement: `Условие ${code}` }));
  for (const task of expected)
    await activities.writeTask({ ...target, ...task, answer: 'Не печатать', expectedVersion: 1 });
  const planned = await activities.changeStatus({ ...target, status: 'planned' });
  const result = await print(2);
  assert.equal(result.status, 200);
  const document = result.body as PrintDocument<PrintedTaskDto>;
  assert.deepEqual(document.activity, planned);
  assert.equal(document.pages.length, 13);
  assert.equal(document.pages.flat().filter((card) => card === null).length, 2);
  assert.deepEqual(cut(document, 4), [...expected, ...expected]);
  assert.ok(!JSON.stringify(document).includes('Не печатать'));

  const jobs: PrintJob[] = [];
  const stub = new PrintService(store, { print: (job) => jobs.push(job) });
  await stub.tasks({ ...target, copies: 1 });
  const batch = { from: 1, to: 1, total: 1, next: null };
  assert.deepEqual(jobs, [{ activity: planned, batch, cards: expected, perPage: 4 }]);
  await activities.changeStatus({ ...target, actorId, status: 'running' });
  const batches = await everyBatch<PrintedTaskDto>(async (after) => {
    const response = await print(200, after);
    assert.equal(response.status, 200);
    return response.body as PrintDocument<PrintedTaskDto>;
  });
  assert.deepEqual(
    batches.map(({ batch }) => [batch.from, batch.to, batch.total]),
    Array.from({ length: 25 }, (_, index) => [index * 8 + 1, index * 8 + 8, 200]),
  );
  assert.ok(batches.every((batch) => batch.pages.length <= PRINT_BATCH_SHEETS));
  const stack = batches.flatMap((batch) => cut(batch, 4));
  assert.deepEqual(stack, Array.from({ length: 200 }, () => expected).flat());
  for (const after of ['0', '200', '-1', '1.5', 'next', '']) assert.equal((await print(200, after)).status, 400);
  await activities.changeStatus({ ...target, actorId, status: 'finished' });
  await assert.rejects(stub.tasks({ ...target, copies: 1 }), { code: 'ACTIVITY_NOT_PRINTABLE' });
  assert.equal(jobs.length, 1);
});

test('only an author of this tournament can print a complete task set', async (t) => {
  const { routes } = await fixture(t);
  assert.equal((await routes({ ...request, principal: null })).status, 401);
  for (const userId of [actorId, 'absent']) {
    assert.equal((await routes({ ...request, principal: { userId } })).status, 403);
  }
  assert.equal((await routes({ ...request, url: '/tournaments/other/activities/foreign/print/tasks' })).status, 403);
  assert.equal((await routes({ ...request, url: path('foreign') })).status, 404);
  const incomplete = await routes({ ...request, url: path('incomplete') });
  assert.equal(incomplete.status, 409);
  assert.equal((incomplete.body as { code: string }).code, 'TASKS_INCOMPLETE');
});

test('print routes reject malformed identifiers, forged attribution and invalid copy counts, and propagate failures', async () => {
  const error = new Error('Storage unavailable');
  const routes = createPrintRoutes(
    new PrintService(
      {
        run: async () => {
          throw error;
        },
      },
      new BrowserPrinter(),
    ),
  );
  assert.equal((await routes({ ...request, url: '/elsewhere' })).status, 404);
  assert.equal((await routes({ ...request, method: 'GET' })).status, 405);
  for (const id of ['%', '%20', 'a'.repeat(201), '%00'])
    assert.equal((await routes({ ...request, url: path(id) })).status, 400);
  for (const body of [null, [], false, {}, { actorId: 'author', copies: 1 }])
    assert.equal((await routes({ ...request, body })).status, 400);
  for (const copies of [null, '1', 0, 1.5, 201])
    assert.equal((await routes({ ...request, body: { copies } })).status, 400);
  await assert.rejects(routes(request), error);
});
