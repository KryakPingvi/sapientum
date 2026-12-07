import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { MAX_SHEET_PHOTO_BYTES } from '@sapientum/contracts/sheets';
import {
  DEFAULT_DELIVERY_POLICY,
  HttpTournamentSheets,
  IntakeError,
  IntakeService,
  JoseIntakeTokens,
  OutboxDispatcher,
  PostgresIntakeStore,
  createIntakeRoutes,
} from '../src/modules/intake/index.js';
import type { IntakeHttpRequest, TournamentSheets } from '../src/modules/intake/index.js';
import {
  JoseUploadTickets,
  PHOTO_LINK_MS,
  PhotoReadLinks,
  PostgresSubmissionStore,
  SubmissionError,
  SubmissionService,
  createInternalSheetRoutes,
} from '../src/modules/submissions/index.js';
import { AppointFirstAdministrator, PostgresStaffStore, StaffService } from '../src/modules/staff/index.js';
import { testSchema } from './database.js';
import { blockTeam, playingDependencies, reviewItems, seedPlay, sheetMigrations } from './playing-world.js';

const read = (name: string) => readFileSync(new URL(`../../migrations/${name}`, import.meta.url), 'utf8');
const key = randomBytes(32);
const issuer = 'sapientum-tournament';
const serviceKey = 's'.repeat(40);
const jpeg = (size = 64, fill = 7) => {
  const bytes = Buffer.alloc(size, fill);
  bytes.set([0xff, 0xd8, 0xff], 0);
  return bytes;
};
const isError = (code: IntakeError['code']) => (error: unknown) => error instanceof IntakeError && error.code === code;

async function* chunks(bytes: Uint8Array, size = 64 * 1024) {
  for (let offset = 0; offset < bytes.byteLength; offset += size) yield bytes.subarray(offset, offset + size);
}

function trackedBody(bytes: Uint8Array, size = 64 * 1024) {
  const seen = { chunks: 0 };
  return {
    seen,
    body: (async function* () {
      for await (const chunk of chunks(bytes, size)) {
        seen.chunks++;
        yield chunk;
      }
    })(),
  };
}

async function intakeFixture(t: TestContext) {
  const { database, open } = await testSchema(t, read('010-intake.sql'));
  const clock = { now: new Date('2026-12-03T10:00:00.000Z') };
  const tick = (ms = 1000) => {
    clock.now = new Date(clock.now.getTime() + ms);
  };
  const now = () => new Date(clock.now);
  const runtime = { newId: randomUUID, now };
  const tokens = new JoseIntakeTokens(key, issuer);
  const store = new PostgresIntakeStore(database);
  const service = new IntakeService(store, tokens, runtime);
  const routes = createIntakeRoutes(service);
  const tickets = new JoseUploadTickets(key, issuer);
  const ticketFor = (sheetId: string, ttl = 10 * 60 * 1000) =>
    tickets.issue(sheetId, clock.now, new Date(clock.now.getTime() + ttl));
  const upload = async (sheetId: string, bytes: Uint8Array = jpeg(), ticket?: string) =>
    routes({
      method: 'PUT',
      url: `/sheets/${encodeURIComponent(sheetId)}/photo`,
      authorization: `Bearer ${ticket ?? (await ticketFor(sheetId))}`,
      body: chunks(bytes),
    });
  const query = async <T extends object>(text: string, values: unknown[] = []) =>
    (await database.transaction((sql) => sql.query<T & Record<string, unknown>>(text, values))).rows;
  return { database, open, clock, tick, now, runtime, tokens, store, service, routes, ticketFor, upload, query };
}

function recordingTournament(outcome: (sheetId: string) => Promise<'accepted' | 'rejected'>) {
  const calls: string[] = [];
  const sent: Date[] = [];
  const tournament: TournamentSheets = {
    photoReady: async (sheetId, _photoId, _uploadedAt, sentAt) => {
      calls.push(sheetId);
      sent.push(sentAt);
      return outcome(sheetId);
    },
  };
  return { calls, sent, tournament };
}

test('upload stores one JPEG per ticket together with its outbox row, answers a repeat without reading it, also from two copies at once', async (t) => {
  const { upload, query, open, tokens, runtime, ticketFor, routes, store, now } = await intakeFixture(t);
  const first = await upload('sheet-1', jpeg(100, 1));
  assert.equal(first.status, 201);
  const photo = first.body as { photoId: string; sheetId: string; state: 'pending' };
  assert.deepEqual(photo, { photoId: photo.photoId, sheetId: 'sheet-1', state: 'pending' });
  const repeated = trackedBody(jpeg(200, 2));
  const again = await routes({
    method: 'PUT',
    url: '/sheets/sheet-1/photo',
    authorization: `Bearer ${await ticketFor('sheet-1')}`,
    body: repeated.body,
  });
  assert.deepEqual(again, { status: 200, body: photo });
  assert.equal(repeated.seen.chunks, 0);
  assert.deepEqual(await store.save({ id: randomUUID(), sheetId: 'sheet-1', bytes: jpeg(), at: now() }), {
    ...photo,
    created: false,
  });
  const stored = await query<{ id: string; bytes: Buffer }>('SELECT id, bytes FROM intake_photos');
  assert.equal(stored.length, 1);
  assert.deepEqual(stored[0]!.bytes, jpeg(100, 1));
  assert.deepEqual(await query('SELECT photo_id, sheet_id, attempts FROM intake_outbox'), [
    { photo_id: photo.photoId, sheet_id: 'sheet-1', attempts: 0 },
  ]);
  const copies = [0, 1].map(() =>
    createIntakeRoutes(new IntakeService(new PostgresIntakeStore(open()), tokens, runtime)),
  );
  const ticket = await ticketFor('sheet-2');
  const both = await Promise.all(
    copies.map((routes, index) =>
      routes({
        method: 'PUT',
        url: '/sheets/sheet-2/photo',
        authorization: `Bearer ${ticket}`,
        body: chunks(jpeg(50, index)),
      }),
    ),
  );
  assert.deepEqual(both.map((response) => response.status).sort(), [200, 201]);
  assert.equal(new Set(both.map((response) => (response.body as { photoId: string }).photoId)).size, 1);
  assert.equal((await query('SELECT * FROM intake_photos WHERE sheet_id = $1', ['sheet-2'])).length, 1);
  assert.equal((await query('SELECT * FROM intake_outbox')).length, 2);
});

test('upload refuses missing, foreign, expired and mistyped tickets before reading the body', async (t) => {
  const { routes, ticketFor, tick, query, clock } = await intakeFixture(t);
  const foreignKey = new JoseUploadTickets(randomBytes(32), issuer);
  const foreignIssuer = new JoseUploadTickets(key, 'someone-else');
  const link = new PhotoReadLinks(key, issuer, () => clock.now);
  const expiry = new Date(clock.now.getTime() + 60_000);
  const shortTicket = await ticketFor('sheet-1', 1000);
  const authorizations = [
    null,
    '',
    `Basic ${await ticketFor('sheet-1')}`,
    `Bearer ${await ticketFor('sheet-2')}`,
    `Bearer ${await foreignKey.issue('sheet-1', clock.now, expiry)}`,
    `Bearer ${await foreignIssuer.issue('sheet-1', clock.now, expiry)}`,
    `Bearer ${new URL(await link.issuePhotoReadLink('sheet-1'), 'http://intake.test').searchParams.get('access')}`,
    'Bearer not-a-token',
  ];
  tick(1000);
  authorizations.push(`Bearer ${shortTicket}`);
  for (const authorization of authorizations) {
    const tracked = trackedBody(jpeg());
    const response = await routes({ method: 'PUT', url: '/sheets/sheet-1/photo', authorization, body: tracked.body });
    assert.equal(response.status, 401, String(authorization));
    assert.equal((response.body as { code: string }).code, 'INVALID_TICKET');
    assert.equal(tracked.seen.chunks, 0);
  }
  assert.deepEqual(await query('SELECT * FROM intake_photos'), []);
});

test('upload stops reading past 3 MB, accepts exactly 3 MB and checks the JPEG signature', async (t) => {
  const { routes, upload, ticketFor, query, service } = await intakeFixture(t);
  const oversized = trackedBody(jpeg(MAX_SHEET_PHOTO_BYTES * 2), 256 * 1024);
  const tooLarge = await routes({
    method: 'PUT',
    url: '/sheets/big/photo',
    authorization: `Bearer ${await ticketFor('big')}`,
    body: oversized.body,
  });
  assert.equal(tooLarge.status, 413);
  assert.equal(oversized.seen.chunks, 13);
  assert.equal((await upload('limit', jpeg(MAX_SHEET_PHOTO_BYTES))).status, 201);
  assert.equal((await upload('over', jpeg(MAX_SHEET_PHOTO_BYTES + 1))).status, 413);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  for (const bytes of [png, Buffer.alloc(0), Buffer.from([0xff, 0xd8]), Buffer.from([0xff, 0xd8, 0x00, 0x00])]) {
    const response = await upload('wrong', bytes);
    assert.equal(response.status, 415);
    assert.equal((response.body as { code: string }).code, 'NOT_JPEG');
  }
  await assert.rejects(
    service.upload({
      ticket: await ticketFor('direct'),
      sheetId: 'direct',
      body: async () => jpeg(MAX_SHEET_PHOTO_BYTES + 1),
    }),
    isError('TOO_LARGE'),
  );
  assert.deepEqual(
    (await query<{ sheet_id: string }>('SELECT sheet_id FROM intake_photos')).map((row) => row.sheet_id),
    ['limit'],
  );
});

test('a signed photo link names no intake copy, serves the JPEG privately and expires after five minutes', async (t) => {
  const { routes, upload, tick, clock, service, ticketFor } = await intakeFixture(t);
  const bytes = jpeg(500, 9);
  const { photoId } = (await upload('sheet-1', bytes)).body as { photoId: string };
  const links = new PhotoReadLinks(key, issuer, () => clock.now);
  const path = await links.issuePhotoReadLink(photoId);
  assert.ok(path.startsWith(`/photos/${photoId}?access=`), path);
  const link = new URL(path, 'http://intake.test');
  const get = (url: string): IntakeHttpRequest => ({
    method: 'GET',
    url,
    authorization: null,
    body: chunks(Buffer.alloc(0)),
  });
  const served = await routes(get(link.pathname + link.search));
  assert.equal(served.status, 200);
  assert.deepEqual(served.headers, {
    'Content-Type': 'image/jpeg',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, max-age=300',
  });
  assert.deepEqual(Buffer.from(served.body as Uint8Array), bytes);
  assert.equal((await routes(get(`/photos/${photoId}`))).status, 401);
  assert.equal((await routes(get(`/photos/other${link.search}`))).status, 401);
  const ticketAsLink = await ticketFor(photoId);
  assert.equal((await routes(get(`/photos/${photoId}?access=${ticketAsLink}`))).status, 401);
  const ghost = new URL(await links.issuePhotoReadLink('ghost'), 'http://intake.test');
  assert.equal((await routes(get(ghost.pathname + ghost.search))).status, 404);
  tick(PHOTO_LINK_MS);
  assert.equal((await routes(get(link.pathname + link.search))).status, 401);
  await assert.rejects(links.issuePhotoReadLink(''), (error: unknown) => error instanceof SubmissionError);
  await assert.rejects(service.read({ photoId: ' ', access: null }), isError('INVALID_INPUT'));
});

test('intake HTTP adapter rejects unknown routes, methods, bad encoding and rethrows storage failures', async (t) => {
  const { routes, tokens, runtime, ticketFor } = await intakeFixture(t);
  const base: IntakeHttpRequest = { method: 'PUT', url: '/sheets/s/photo', authorization: null, body: chunks(jpeg()) };
  assert.equal((await routes({ ...base, url: '/other' })).status, 404);
  assert.equal((await routes({ ...base, method: 'POST' })).status, 405);
  assert.equal((await routes({ ...base, method: 'PUT', url: '/photos/p' })).status, 405);
  assert.equal((await routes({ ...base, url: '/sheets/%XX/photo' })).status, 400);
  assert.equal((await routes({ ...base, url: '/sheets/%20/photo' })).status, 400);
  const broken = createIntakeRoutes(
    new IntakeService(
      {
        findBySheet: async () => null,
        save: async () => {
          throw new Error('database unavailable');
        },
        read: async () => null,
      },
      tokens,
      runtime,
    ),
  );
  await assert.rejects(broken({ ...base, authorization: `Bearer ${await ticketFor('s')}` }), /database unavailable/);
  assert.throws(() => new JoseIntakeTokens(randomBytes(31), issuer), isError('INVALID_INPUT'));
  assert.throws(() => new JoseIntakeTokens(key, ' '), isError('INVALID_INPUT'));
  assert.throws(() => new JoseUploadTickets(randomBytes(31), issuer), SubmissionError);
  assert.throws(() => new PhotoReadLinks(key, ''), SubmissionError);
  const live = new URL(await new PhotoReadLinks(key, issuer).issuePhotoReadLink('p 1'), 'http://intake.test');
  assert.equal(live.pathname, '/photos/p%201');
  assert.equal(await tokens.verifyRead(live.searchParams.get('access')!, new Date()), 'p 1');
});

test('a ticket whose subject is not a sheet id is refused', async (t) => {
  const { routes } = await intakeFixture(t);
  const { SignJWT } = await import('jose');
  const token = await new SignJWT({ sub: 42 } as unknown as Record<string, unknown>)
    .setProtectedHeader({ alg: 'HS256', typ: 'sheet-upload+jwt' })
    .setIssuer(issuer)
    .setAudience('sapientum-intake')
    .setJti(randomUUID())
    .setIssuedAt(Math.floor(Date.parse('2026-12-03T10:00:00.000Z') / 1000))
    .setExpirationTime(Math.floor(Date.parse('2026-12-03T10:05:00.000Z') / 1000))
    .sign(key);
  const response = await routes({
    method: 'PUT',
    url: '/sheets/42/photo',
    authorization: `Bearer ${token}`,
    body: chunks(jpeg()),
  });
  assert.equal(response.status, 401);
});

test('two dispatcher copies deliver every outbox row at least once and the tournament takes each once', async (t) => {
  const { upload, open, now, query } = await intakeFixture(t);
  for (let i = 0; i < 30; i++) await upload(`sheet-${i}`);
  const { calls, tournament } = recordingTournament(async () => {
    await delay(5);
    return 'accepted';
  });
  const copies = [0, 1].map(
    () =>
      new OutboxDispatcher(new PostgresIntakeStore(open()), tournament, now, { ...DEFAULT_DELIVERY_POLICY, batch: 8 }),
  );
  const reports = [];
  for (let round = 0; round < 3; round++)
    reports.push(...(await Promise.all(copies.map((copy) => copy.dispatchOnce()))));
  assert.equal(
    reports.reduce((sum, report) => sum + report.accepted, 0),
    30,
  );
  assert.ok(reports.every((report) => report.failed === 0 && report.rejected === 0));
  assert.equal(calls.length, 30);
  assert.equal(new Set(calls).size, 30);
  assert.deepEqual(await query('SELECT * FROM intake_outbox'), []);
  assert.deepEqual(await query("SELECT * FROM intake_photos WHERE state <> 'accepted'"), []);
});

test('a dispatcher skips an outbox row locked by another copy instead of waiting for it', async (t) => {
  const { upload, open, now, query } = await intakeFixture(t);
  await upload('locked');
  await upload('free');
  const { calls, sent, tournament } = recordingTournament(async () => 'accepted');
  const dispatcher = new OutboxDispatcher(new PostgresIntakeStore(open()), tournament, now);
  const holder = open({ max: 1 });
  const locked = deferred();
  const release = deferred();
  const holding = holder.transaction(async (sql) => {
    await sql.query("SELECT * FROM intake_outbox WHERE sheet_id = 'locked' FOR UPDATE");
    locked.resolve();
    await release.promise;
  });
  await locked.promise;
  try {
    const report = await Promise.race([
      dispatcher.dispatchOnce(),
      delay(3000).then(() => {
        throw new Error('dispatcher waited for a locked outbox row');
      }),
    ]);
    assert.deepEqual(report, { accepted: 1, rejected: 0, failed: 0, errors: [] });
    assert.deepEqual(calls, ['free']);
    assert.deepEqual(sent, [now()]);
  } finally {
    release.resolve();
    await holding;
  }
  assert.deepEqual(await dispatcher.dispatchOnce(), { accepted: 1, rejected: 0, failed: 0, errors: [] });
  assert.deepEqual(calls, ['free', 'locked']);
  assert.deepEqual(await query('SELECT * FROM intake_outbox'), []);
});

test('tournament outage keeps the photo and retries it with a growing, capped delay', async (t) => {
  const { upload, store, tick, now, query, clock } = await intakeFixture(t);
  await upload('sheet-1');
  let down = true;
  const { calls, tournament } = recordingTournament(async () => {
    if (down) throw new Error('connect ECONNREFUSED');
    return 'accepted';
  });
  const dispatcher = new OutboxDispatcher(store, tournament, now, { ...DEFAULT_DELIVERY_POLICY, jitter: 0 });
  const due = async () =>
    (await query<{ attempts: number; next_attempt_at: Date; last_error: string }>('SELECT * FROM intake_outbox'))[0]!;
  const delays: number[] = [];
  for (let attempt = 1; attempt <= 3; attempt++) {
    assert.deepEqual(await dispatcher.dispatchOnce(), { accepted: 0, rejected: 0, failed: 1, errors: [] });
    const row = await due();
    assert.equal(row.attempts, attempt);
    assert.equal(row.last_error, 'connect ECONNREFUSED');
    delays.push(row.next_attempt_at.getTime() - clock.now.getTime());
    tick(delays.at(-1)! - 1);
    assert.deepEqual(await dispatcher.dispatchOnce(), { accepted: 0, rejected: 0, failed: 0, errors: [] });
    tick(1);
  }
  assert.deepEqual(delays, [2000, 4000, 8000]);
  await query('UPDATE intake_outbox SET attempts = 5000');
  assert.deepEqual(await dispatcher.dispatchOnce(), { accepted: 0, rejected: 0, failed: 1, errors: [] });
  assert.equal((await due()).attempts, 5001);
  assert.equal((await due()).next_attempt_at.getTime() - clock.now.getTime(), 60_000);
  const nonError: TournamentSheets = {
    photoReady: async () => {
      throw 'socket hang up';
    },
  };
  tick(60_000);
  await new OutboxDispatcher(store, nonError, now).dispatchOnce();
  assert.equal((await due()).last_error, 'socket hang up');
  assert.deepEqual(await query<{ state: string }>('SELECT state FROM intake_photos'), [{ state: 'pending' }]);
  down = false;
  tick(60_000);
  assert.deepEqual(await dispatcher.dispatchOnce(), { accepted: 1, rejected: 0, failed: 0, errors: [] });
  assert.equal(calls.length, 5);
  assert.deepEqual(await query('SELECT * FROM intake_outbox'), []);
  const [photo] = await query<{ state: string; settled_at: Date }>('SELECT state, settled_at FROM intake_photos');
  assert.equal(photo!.state, 'accepted');
  assert.equal(photo!.settled_at.getTime(), clock.now.getTime());
});

test('retry delays are spread below the capped exponential delay, also after thousands of attempts', async (t) => {
  const { upload, store, tick, now, query, clock } = await intakeFixture(t);
  for (let i = 0; i < 40; i++) await upload(`sheet-${i}`);
  const { tournament } = recordingTournament(async () => {
    throw new Error('connect ECONNREFUSED');
  });
  const dispatcher = new OutboxDispatcher(store, tournament, now, { ...DEFAULT_DELIVERY_POLICY, batch: 40 });
  const delays = async () =>
    (await query<{ next_attempt_at: Date }>('SELECT next_attempt_at FROM intake_outbox')).map(
      (row) => row.next_attempt_at.getTime() - clock.now.getTime(),
    );
  assert.equal((await dispatcher.dispatchOnce()).failed, 40);
  const first = await delays();
  assert.ok(first.every((ms) => ms >= 1500 && ms <= 2000));
  assert.ok(new Set(first).size > 1);
  await query('UPDATE intake_outbox SET attempts = 5000');
  tick(2000);
  assert.equal((await dispatcher.dispatchOnce()).failed, 40);
  const capped = await delays();
  assert.ok(capped.every((ms) => ms >= 45_000 && ms <= 60_000));
  assert.ok(new Set(capped).size > 1);
});

test('one failing settlement does not abort the other deliveries of the batch', async (t) => {
  const { upload, store, now, query } = await intakeFixture(t);
  await upload('good');
  await upload('broken');
  const { tournament } = recordingTournament(async () => 'accepted');
  const ids = Object.fromEntries(
    (await query<{ id: string; sheet_id: string }>('SELECT id, sheet_id FROM intake_photos')).map((row) => [
      row.sheet_id,
      row.id,
    ]),
  );
  const outbox = {
    claim: store.claim.bind(store),
    postpone: store.postpone.bind(store),
    settle: async (photoId: string, outcome: 'accepted' | 'rejected', at: Date) => {
      if (photoId === ids.broken) throw new Error('connection terminated');
      await store.settle(photoId, outcome, at);
    },
  };
  assert.deepEqual(await new OutboxDispatcher(outbox, tournament, now).dispatchOnce(), {
    accepted: 1,
    rejected: 0,
    failed: 1,
    errors: ['connection terminated'],
  });
  assert.deepEqual(
    (await query<{ sheet_id: string }>('SELECT sheet_id FROM intake_outbox')).map((row) => row.sheet_id),
    ['broken'],
  );
});

test('a tournament refusal marks the photo rejected, stops retrying and keeps the photo', async (t) => {
  const { upload, store, now, query, tick } = await intakeFixture(t);
  await upload('refused');
  const { calls, tournament } = recordingTournament(async () => 'rejected');
  const dispatcher = new OutboxDispatcher(store, tournament, now);
  assert.deepEqual(await dispatcher.dispatchOnce(), { accepted: 0, rejected: 1, failed: 0, errors: [] });
  tick(120_000);
  assert.deepEqual(await dispatcher.dispatchOnce(), { accepted: 0, rejected: 0, failed: 0, errors: [] });
  assert.equal(calls.length, 1);
  assert.deepEqual(await query<{ state: string }>('SELECT state FROM intake_photos'), [{ state: 'rejected' }]);
  await store.settle((await query<{ id: string }>('SELECT id FROM intake_photos'))[0]!.id, 'accepted', now());
  assert.deepEqual(await query<{ state: string }>('SELECT state FROM intake_photos'), [{ state: 'rejected' }]);
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function serve(handler: (request: IncomingMessage, response: ServerResponse) => void) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return { url, close };
}

test('photo delivery reaches the tournament over HTTP, moves to the next replica on a network failure or 5xx, keeps the upload time through a long outage and a repeated request, and is not queued twice', async (t) => {
  const tournamentDb = await testSchema(t, ...sheetMigrations);
  const { upload, store, now, query, tick } = await intakeFixture(t);
  const tournamentId = `t-${randomUUID()}`;
  await seedPlay(tournamentDb.database, tournamentId, {
    activities: { a1: ['bonuses', 'running'] },
    teams: { 'team-a': 'confirmed', 'team-b': 'confirmed' },
  });
  const staffRuntime = { newId: randomUUID, now: () => new Date().toISOString() };
  const accounts = { exists: async () => true };
  const staffStore = new PostgresStaffStore(tournamentDb.database);
  await new AppointFirstAdministrator(staffStore, accounts, staffRuntime).execute({
    tournamentId,
    userId: 'admin',
    actorId: 'owner',
  });
  await new StaffService(staffStore, accounts, staffRuntime).add({
    actorId: 'admin',
    tournamentId,
    userId: 'rep',
    roles: ['representative'],
  });
  const submissions = new SubmissionService(
    new PostgresSubmissionStore(tournamentDb.database, playingDependencies),
    new JoseUploadTickets(key, issuer),
    { newId: randomUUID, now },
  );
  const internal = createInternalSheetRoutes(submissions, serviceKey);
  let mode: 'ok' | 'unavailable' | 'hang' = 'ok';
  const tournamentServer = await serve(async (request, response) => {
    if (mode === 'hang') return;
    if (mode === 'unavailable') {
      response.writeHead(503).end();
      return;
    }
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(part as Buffer);
    const result = await internal({
      method: request.method!,
      url: request.url!,
      body: JSON.parse(Buffer.concat(parts).toString('utf8')),
      serviceKey: (request.headers['x-service-key'] as string | undefined) ?? null,
    });
    response.writeHead(result.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(result.body));
  });
  t.after(tournamentServer.close);
  const reserve = (teamId: string, blankCode: string) =>
    submissions.requestTicket({
      actorId: 'rep',
      tournamentId,
      activityId: 'a1',
      teamId,
      blankCode,
      taskCode: '3-1',
    });
  const accepted = await reserve('team-a', '+2/1');
  const refused = await reserve('team-b', '+2/2');
  await blockTeam(tournamentDb.database, 'team-b');
  assert.equal((await upload(accepted.sheet.id, jpeg(), accepted.ticket)).status, 201);
  assert.equal((await upload(refused.sheet.id, jpeg(), refused.ticket)).status, 201);

  const deliver = (client: TournamentSheets) => new OutboxDispatcher(store, client, now).dispatchOnce();
  const retryNow = () => query('UPDATE intake_outbox SET next_attempt_at = $1', [now()]);
  const down = await serve(() => {});
  await down.close();
  let busyHits = 0;
  const busy = await serve((_request, response) => {
    busyHits++;
    response.writeHead(503).end();
  });
  t.after(busy.close);
  assert.deepEqual(await deliver(new HttpTournamentSheets([down.url], serviceKey)), {
    accepted: 0,
    rejected: 0,
    failed: 2,
    errors: [],
  });
  await retryNow();
  assert.equal((await deliver(new HttpTournamentSheets([tournamentServer.url, busy.url], 'w'.repeat(40)))).failed, 2);
  assert.equal(busyHits, 0);
  mode = 'unavailable';
  await retryNow();
  assert.equal((await deliver(new HttpTournamentSheets([tournamentServer.url, down.url], serviceKey))).failed, 2);
  mode = 'hang';
  await retryNow();
  assert.equal((await deliver(new HttpTournamentSheets([busy.url, tournamentServer.url], serviceKey, 100))).failed, 2);
  busyHits = 0;
  const errors = await query<{ last_error: string }>('SELECT last_error FROM intake_outbox');
  assert.ok(errors.every((row) => /aborted|timeout/i.test(row.last_error)));
  assert.deepEqual(await query<{ state: string }>("SELECT state FROM intake_photos WHERE state <> 'pending'"), []);

  tick(30 * 60 * 1000);
  const again = await reserve('team-a', '+2/1');
  assert.equal(again.sheet.id, accepted.sheet.id);
  assert.equal(again.sheet.expiresAt, '2026-12-03T10:40:00.000Z');
  const repeated = await upload(again.sheet.id, jpeg(64, 9), again.ticket);
  assert.equal(repeated.status, 200);
  assert.equal((repeated.body as { state: string }).state, 'pending');
  mode = 'ok';
  await retryNow();
  const client = new HttpTournamentSheets([down.url, busy.url, `${tournamentServer.url}/`], serviceKey);
  assert.deepEqual(await deliver(client), { accepted: 1, rejected: 1, failed: 0, errors: [] });
  assert.equal(busyHits, 2);
  const states = await query<{ sheet_id: string; state: string }>('SELECT sheet_id, state FROM intake_photos');
  assert.deepEqual(
    new Map(states.map((row) => [row.sheet_id, row.state])),
    new Map([
      [accepted.sheet.id, 'accepted'],
      [refused.sheet.id, 'rejected'],
    ]),
  );
  const [photo] = await query<{ id: string; uploaded_at: Date }>(
    'SELECT id, uploaded_at FROM intake_photos WHERE sheet_id = $1',
    [accepted.sheet.id],
  );
  const submitted = await tournamentDb.database.transaction((sql) =>
    sql.query<{ submitted_at: Date }>('SELECT submitted_at FROM answer_sheets WHERE id = $1', [accepted.sheet.id]),
  );
  assert.equal(photo!.uploaded_at.toISOString(), '2026-12-03T10:00:00.000Z');
  assert.equal(submitted.rows[0]!.submitted_at.toISOString(), photo!.uploaded_at.toISOString());
  assert.equal(now().toISOString(), '2026-12-03T10:30:00.000Z');
  assert.equal(await client.photoReady(accepted.sheet.id, photo!.id, photo!.uploaded_at, now()), 'accepted');
  assert.equal(await client.photoReady(refused.sheet.id, 'any', photo!.uploaded_at, now()), 'rejected');
  assert.equal(busyHits, 2);
  assert.deepEqual(
    (await reviewItems(tournamentDb.database)).map((item) => [item.sheetId, item.photoId, item.submittedAt]),
    [[accepted.sheet.id, photo!.id, '2026-12-03T10:00:00.000Z']],
  );
  assert.throws(() => new HttpTournamentSheets([tournamentServer.url], 'short'), /at least 32/);
  assert.throws(() => new HttpTournamentSheets([], serviceKey), /At least one tournament address/);
});
