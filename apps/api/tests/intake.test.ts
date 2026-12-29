import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { MAX_SHEET_PHOTO_BYTES } from '@sapientum/contracts/sheets';
import {
  ClockWatch,
  DEFAULT_DELIVERY_POLICY,
  DeliveryControl,
  DeliveryRefused,
  HttpTournamentClocks,
  HttpTournamentSheets,
  IntakeError,
  IntakeService,
  JoseIntakeTokens,
  OutboxDispatcher,
  PostgresIntakeStore,
  TournamentClient,
  createIntakeRoutes,
  createInternalDeliveryRoutes,
} from '../src/modules/intake/index.js';
import type {
  ClockStatus,
  DispatchReport,
  IntakeHttpRequest,
  OutboxClaim,
  PhotoOutbox,
  ReadyPhoto,
  TournamentSheets,
} from '../src/modules/intake/index.js';
import {
  JoseUploadTickets,
  PHOTO_LINK_MS,
  PhotoReadLinks,
  PostgresSubmissionStore,
  SubmissionError,
  SubmissionService,
  createInternalClockRoute,
  createInternalSheetRoutes,
} from '../src/modules/submissions/index.js';
import { AppointFirstAdministrator, PostgresStaffStore, StaffService } from '../src/modules/staff/index.js';
import { testSchema } from './database.js';
import {
  blockTeam,
  finishActivity,
  playingDependencies,
  reviewItems,
  seedPlay,
  sheetMigrations,
} from './playing-world.js';

const read = (name: string) => readFileSync(new URL(`../../migrations/${name}`, import.meta.url), 'utf8');
const key = randomBytes(32);
const issuer = 'sapientum-tournament';
const serviceKey = 's'.repeat(40);
const jpeg = (size = 64, fill = 7) => {
  const bytes = Buffer.alloc(size, fill);
  bytes.set([0xff, 0xd8, 0xff], 0);
  return bytes;
};
const inSync = { earliest: (at: Date) => at };
const report = (counts: Partial<DispatchReport> = {}): DispatchReport => ({
  accepted: 0,
  rejected: 0,
  failed: 0,
  stalled: 0,
  superseded: 0,
  errors: [],
  ...counts,
});
const dispatch = (outbox: PhotoOutbox, tournament: TournamentSheets) =>
  new OutboxDispatcher(outbox, tournament).dispatchOnce();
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
  const { database, open } = await testSchema(
    t,
    read('010-intake.sql'),
    read('018-intake-stalled.sql'),
    read('020-intake-claims.sql'),
    read('021-intake-uploads.sql'),
  );
  const clock = { now: new Date('2026-12-03T10:00:00.000Z') };
  const tick = (ms = 1000) => {
    clock.now = new Date(clock.now.getTime() + ms);
  };
  const now = () => new Date(clock.now);
  const runtime = { newId: randomUUID, now };
  const tokens = new JoseIntakeTokens(key, issuer);
  const store = new PostgresIntakeStore(database, async () => now());
  const service = new IntakeService(store, tokens, runtime, inSync);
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
  const tournament: TournamentSheets = {
    budgetMs: 3000,
    photoReady: async ({ sheetId }) => {
      calls.push(sheetId);
      return outcome(sheetId);
    },
  };
  return { calls, tournament };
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
  assert.deepEqual(
    await store.save({ id: randomUUID(), sheetId: 'sheet-1', bytes: jpeg(), at: now(), earliestAt: now() }),
    {
      ...photo,
      created: false,
    },
  );
  const stored = await query<{ id: string; bytes: Buffer }>('SELECT id, bytes FROM intake_photos');
  assert.equal(stored.length, 1);
  assert.deepEqual(stored[0]!.bytes, jpeg(100, 1));
  assert.deepEqual(await query('SELECT photo_id, sheet_id, attempts FROM intake_outbox'), [
    { photo_id: photo.photoId, sheet_id: 'sheet-1', attempts: 0 },
  ]);
  const copies = [0, 1].map(() =>
    createIntakeRoutes(new IntakeService(new PostgresIntakeStore(open(), async () => now()), tokens, runtime, inSync)),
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

test('only identical JPEGs share a timestamp and a crashed reader delays only its own sheet', async (t) => {
  const { store, upload, tick, now, query } = await intakeFixture(t);
  const earlier = now();
  await store.beginUpload('slow', 'different');
  await store.beginUpload('crashed', 'retry');
  tick(200);
  const later = now();
  await upload('different', jpeg(64, 2));
  await upload('retry');
  await upload('unrelated');
  const claim = () => store.claim(10, 600_000);
  assert.deepEqual(
    (await claim()).map((row) => row.sheetId),
    ['unrelated'],
  );
  const duplicate = await store.save({
    id: 'slow',
    sheetId: 'different',
    bytes: jpeg(64, 1),
    at: earlier,
    earliestAt: earlier,
  });
  assert.equal(duplicate.created, false);
  const [different] = await claim();
  assert.equal(different!.sheetId, 'different');
  assert.deepEqual(different!.earliestUploadedAt, later);
  assert.deepEqual(different!.uploadedAt, later);
  assert.deepEqual(await store.read(duplicate.photoId), jpeg(64, 2));
  tick(6 * 60_000 - 201);
  assert.deepEqual(await claim(), []);
  tick(1);
  const [retry] = await claim();
  assert.equal(retry!.sheetId, 'retry');
  assert.deepEqual(retry!.earliestUploadedAt, later);
  assert.deepEqual(await query('SELECT * FROM intake_uploads'), []);
});

test('aborting a body releases the pending retry without waiting for its lease', async (t) => {
  const { service, ticketFor, upload, store, query } = await intakeFixture(t);
  const sheetId = 'aborted';
  const ticket = await ticketFor(sheetId);
  await assert.rejects(
    service.upload({
      sheetId,
      ticket,
      body: async () => {
        assert.equal((await upload(sheetId, jpeg(), ticket)).status, 201);
        assert.deepEqual(await store.claim(1, 1000), []);
        throw new Error('upload aborted');
      },
    }),
    /upload aborted/,
  );
  assert.deepEqual(await query('SELECT * FROM intake_uploads'), []);
  assert.equal((await store.claim(1, 1000)).length, 1);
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
  assert.deepEqual(await query('SELECT * FROM intake_uploads'), []);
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
        beginUpload: async () => null,
        cancelUpload: async () => {},
        save: async () => {
          throw new Error('database unavailable');
        },
        read: async () => null,
      },
      tokens,
      runtime,
      inSync,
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
      new OutboxDispatcher(new PostgresIntakeStore(open(), async () => now()), tournament, {
        ...DEFAULT_DELIVERY_POLICY,
        batch: 8,
      }),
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
  const { upload, open, now, query, store, tick } = await intakeFixture(t);
  await store.beginUpload('expired-reader', 'other-sheet');
  await upload('locked');
  tick(6 * 60_000);
  await upload('free');
  const { calls, tournament } = recordingTournament(async () => 'accepted');
  const dispatcher = new OutboxDispatcher(new PostgresIntakeStore(open(), async () => now()), tournament);
  const holder = open({ max: 1 });
  const locked = deferred();
  const release = deferred();
  const holding = holder.transaction(async (sql) => {
    await sql.query("SELECT * FROM intake_uploads WHERE id = 'expired-reader' FOR UPDATE");
    await sql.query("SELECT * FROM intake_outbox WHERE sheet_id = 'locked' FOR UPDATE");
    locked.resolve();
    await release.promise;
  });
  await locked.promise;
  try {
    const sent = await Promise.race([
      dispatcher.dispatchOnce(),
      delay(3000).then(() => {
        throw new Error('dispatcher waited for a locked outbox row');
      }),
    ]);
    assert.deepEqual(sent, report({ accepted: 1 }));
    assert.deepEqual(calls, ['free']);
  } finally {
    release.resolve();
    await holding;
  }
  assert.deepEqual(await dispatcher.dispatchOnce(), report({ accepted: 1 }));
  assert.deepEqual(calls, ['free', 'locked']);
  assert.deepEqual(await query('SELECT * FROM intake_uploads'), []);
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
  const dispatcher = new OutboxDispatcher(store, tournament, { ...DEFAULT_DELIVERY_POLICY, jitter: 0 });
  const due = async () =>
    (await query<{ attempts: number; next_attempt_at: Date; last_error: string }>('SELECT * FROM intake_outbox'))[0]!;
  const delays: number[] = [];
  for (let attempt = 1; attempt <= 3; attempt++) {
    assert.deepEqual(await dispatcher.dispatchOnce(), report({ failed: 1 }));
    const row = await due();
    assert.equal(row.attempts, attempt);
    assert.equal(row.last_error, 'connect ECONNREFUSED');
    delays.push(row.next_attempt_at.getTime() - clock.now.getTime());
    tick(delays.at(-1)! - 1);
    assert.deepEqual(await dispatcher.dispatchOnce(), report());
    tick(1);
  }
  assert.deepEqual(delays, [2000, 4000, 8000]);
  await query('UPDATE intake_outbox SET attempts = 5000');
  assert.deepEqual(await dispatcher.dispatchOnce(), report({ failed: 1 }));
  assert.equal((await due()).attempts, 5001);
  assert.equal((await due()).next_attempt_at.getTime() - clock.now.getTime(), 60_000);
  const nonError: TournamentSheets = {
    budgetMs: 3000,
    photoReady: async () => {
      throw 'socket hang up';
    },
  };
  tick(60_000);
  await new OutboxDispatcher(store, nonError).dispatchOnce();
  assert.equal((await due()).last_error, 'socket hang up');
  assert.deepEqual(await query<{ state: string }>('SELECT state FROM intake_photos'), [{ state: 'pending' }]);
  down = false;
  tick(60_000);
  assert.deepEqual(await dispatcher.dispatchOnce(), report({ accepted: 1 }));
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
  const dispatcher = new OutboxDispatcher(store, tournament, { ...DEFAULT_DELIVERY_POLICY, batch: 40 });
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
    stall: store.stall.bind(store),
    settle: async (claim: OutboxClaim, outcome: 'accepted' | 'rejected') => {
      if (claim.photoId === ids.broken) throw new Error('connection terminated');
      return store.settle(claim, outcome);
    },
  };
  assert.deepEqual(
    await new OutboxDispatcher(outbox, tournament).dispatchOnce(),
    report({ accepted: 1, failed: 1, errors: ['connection terminated'] }),
  );
  assert.deepEqual(
    (await query<{ sheet_id: string }>('SELECT sheet_id FROM intake_outbox')).map((row) => row.sheet_id),
    ['broken'],
  );
});

test('a tournament refusal marks the photo rejected, stops retrying and keeps the photo', async (t) => {
  const { upload, store, now, query, tick } = await intakeFixture(t);
  await upload('refused');
  const { calls, tournament } = recordingTournament(async () => 'rejected');
  const dispatcher = new OutboxDispatcher(store, tournament);
  assert.deepEqual(await dispatcher.dispatchOnce(), report({ rejected: 1 }));
  tick(120_000);
  assert.deepEqual(await dispatcher.dispatchOnce(), report());
  assert.equal(calls.length, 1);
  assert.deepEqual(await query<{ state: string }>('SELECT state FROM intake_photos'), [{ state: 'rejected' }]);
  const [{ id: photoId }] = (await query<{ id: string }>('SELECT id FROM intake_photos')) as [{ id: string }];
  assert.equal(await store.settle({ photoId, claimId: randomUUID() }, 'accepted'), false);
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

const sheetsVia = (urls: string[], timeoutMs?: number, key = serviceKey, clock = () => new Date()) =>
  new HttpTournamentSheets(new TournamentClient(urls, key, timeoutMs), clock);
const ready = (sheetId: string, photoId = 'photo-1', uploadedAt = new Date()): ReadyPhoto => ({
  sheetId,
  photoId,
  uploadedAt,
  earliestUploadedAt: uploadedAt,
});
const submitted = (sheetId: string) => JSON.stringify({ sheetId, state: 'submitted' });

async function deliveryWorld(t: TestContext) {
  const tournamentDb = await testSchema(t, ...sheetMigrations);
  const intake = await intakeFixture(t);
  const { now } = intake;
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
  const clockRoute = createInternalClockRoute(now, serviceKey);
  const reserve = (teamId: string, blankCode: string, taskCode = '3-1') =>
    submissions.requestTicket({ actorId: 'rep', tournamentId, activityId: 'a1', teamId, blankCode, taskCode });
  const answer = async (request: IncomingMessage, before: number) => {
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(part as Buffer);
    const text = Buffer.concat(parts).toString('utf8');
    await delay(before);
    const route = request.url === '/internal/clock' ? clockRoute : internal;
    return route({
      method: request.method!,
      url: request.url!,
      body: text ? JSON.parse(text) : undefined,
      serviceKey: (request.headers['x-service-key'] as string | undefined) ?? null,
    });
  };
  const replica = async ({ before = 0, after = 0 } = {}) => {
    const answered: Promise<void>[] = [];
    const server = await serve((request, response) => {
      answered.push(
        (async () => {
          const result = await answer(request, before);
          await delay(after);
          response.writeHead(result.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(result.body));
        })(),
      );
    });
    t.after(server.close);
    return { url: server.url, answered };
  };
  return { ...intake, tournamentDb, internal, reserve, replica };
}

test('photo delivery reaches the tournament over HTTP, moves to the next replica on a network failure or 5xx, keeps the upload time through a long outage and a repeated request, and is not queued twice', async (t) => {
  const { tournamentDb, internal, reserve, upload, store, now, query, tick } = await deliveryWorld(t);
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
  const accepted = await reserve('team-a', '+2/1');
  const refused = await reserve('team-b', '+2/2');
  await blockTeam(tournamentDb.database, 'team-b');
  assert.equal((await upload(accepted.sheet.id, jpeg(), accepted.ticket)).status, 201);
  assert.equal((await upload(refused.sheet.id, jpeg(), refused.ticket)).status, 201);

  const deliver = (client: TournamentSheets) => new OutboxDispatcher(store, client).dispatchOnce();
  const retryNow = () => query('UPDATE intake_outbox SET next_attempt_at = $1', [now()]);
  const down = await serve(() => {});
  await down.close();
  let busyHits = 0;
  const busy = await serve((_request, response) => {
    busyHits++;
    response.writeHead(503).end();
  });
  t.after(busy.close);
  assert.deepEqual(await deliver(sheetsVia([down.url])), report({ failed: 2 }));
  await retryNow();
  mode = 'unavailable';
  await retryNow();
  assert.equal((await deliver(sheetsVia([tournamentServer.url, down.url]))).failed, 2);
  mode = 'hang';
  await retryNow();
  assert.equal((await deliver(sheetsVia([busy.url, tournamentServer.url], 100))).failed, 2);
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
  const client = sheetsVia([down.url, busy.url, `${tournamentServer.url}/`]);
  assert.deepEqual(await deliver(client), report({ accepted: 1, rejected: 1 }));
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
  const saved = await tournamentDb.database.transaction((sql) =>
    sql.query<{ submitted_at: Date }>('SELECT submitted_at FROM answer_sheets WHERE id = $1', [accepted.sheet.id]),
  );
  assert.equal(photo!.uploaded_at.toISOString(), '2026-12-03T10:00:00.000Z');
  assert.equal(saved.rows[0]!.submitted_at.toISOString(), photo!.uploaded_at.toISOString());
  assert.equal(now().toISOString(), '2026-12-03T10:30:00.000Z');
  assert.equal(await client.photoReady(ready(accepted.sheet.id, photo!.id, photo!.uploaded_at)), 'accepted');
  assert.equal(await client.photoReady(ready(refused.sheet.id, 'any', photo!.uploaded_at)), 'rejected');
  assert.equal(busyHits, 2);
  assert.deepEqual(
    (await reviewItems(tournamentDb.database)).map((item) => [item.sheetId, item.photoId, item.submittedAt]),
    [[accepted.sheet.id, photo!.id, '2026-12-03T10:00:00.000Z']],
  );
  assert.throws(() => new TournamentClient([tournamentServer.url], 'short'), /at least 32/);
  assert.throws(() => new TournamentClient([], serviceKey), /At least one tournament address/);
});

test('with equal clocks a photo taken before the finish counts once when the tournament is reached 1.1 s late', async (t) => {
  const world = await deliveryWorld(t);
  const { upload, store, now, tick, query, reserve, tournamentDb } = world;
  const granted = [await reserve('team-a', '+2/1'), await reserve('team-b', '+2/2')];
  tick();
  for (const { sheet, ticket } of granted) assert.equal((await upload(sheet.id, jpeg(), ticket)).status, 201);
  tick();
  await finishActivity(tournamentDb.database, 'a1', now());
  tick(60_000);
  const slow = await world.replica({ before: 1100 });
  const sent = await new OutboxDispatcher(store, sheetsVia([slow.url])).dispatchOnce();
  assert.deepEqual(sent, report({ accepted: 2 }));
  assert.deepEqual(
    (await reviewItems(tournamentDb.database)).map((item) => [item.sheetId, item.submittedAt]).sort(),
    granted.map(({ sheet }) => [sheet.id, '2026-12-03T10:00:01.000Z']).sort(),
  );
  assert.deepEqual(await query('SELECT * FROM intake_outbox'), []);
});

test('a photo is queued for the jury once when the first replica times out before or after it has accepted the photo', async (t) => {
  const world = await deliveryWorld(t);
  const { upload, store, now, reserve, tournamentDb } = world;
  const healthy = await world.replica();
  for (const [index, slowness] of [{ after: 600 }, { before: 600 }].entries()) {
    const { sheet, ticket } = await reserve('team-a', `+2/${index + 1}`, `3-${index + 1}`);
    await upload(sheet.id, jpeg(), ticket);
    const first = await world.replica(slowness);
    const sent = await new OutboxDispatcher(store, sheetsVia([first.url, healthy.url], 300)).dispatchOnce();
    assert.deepEqual(sent, report({ accepted: 1 }));
    assert.equal(first.answered.length, 1);
    await Promise.all(first.answered);
    const queued = (await reviewItems(tournamentDb.database)).filter((item) => item.sheetId === sheet.id);
    assert.equal(queued.length, 1);
  }
});

test('a tournament that answers 503 and then 200 gets the photo without anyone stepping in', async (t) => {
  const { upload, store, now, tick, query } = await intakeFixture(t);
  await upload('sheet-1');
  const answers = [503, 200];
  const server = await serve((_request, response) => {
    response.writeHead(answers.shift()!).end(submitted('sheet-1'));
  });
  t.after(server.close);
  const dispatcher = new OutboxDispatcher(store, sheetsVia([server.url]));
  assert.equal((await dispatcher.dispatchOnce()).failed, 1);
  assert.deepEqual(await store.summary(10), { waiting: 1, stalled: 0, items: [] });
  tick(2000);
  assert.equal((await dispatcher.dispatchOnce()).accepted, 1);
  assert.deepEqual(await query('SELECT state FROM intake_photos'), [{ state: 'accepted' }]);
  assert.deepEqual(await store.summary(10), { waiting: 0, stalled: 0, items: [] });
});

test('a lasting 403 stops the delivery, keeps the photo, shows the reason and resumes on command with the upload time intact', async (t) => {
  const world = await deliveryWorld(t);
  const { upload, store, now, tick, query, reserve, routes, tournamentDb } = world;
  const { sheet, ticket } = await reserve('team-a', '+2/1');
  const uploaded = (await upload(sheet.id, jpeg(), ticket)).body as { photoId: string };
  const uploadedAt = now().toISOString();
  tick();
  const tournament = await world.replica();
  const wrongKey = new OutboxDispatcher(store, sheetsVia([tournament.url], 1500, 'w'.repeat(40)));
  assert.deepEqual(await wrongKey.dispatchOnce(), report({ stalled: 1 }));
  const stalledAt = now().toISOString();
  tick(24 * 60 * 60 * 1000);
  assert.equal((await wrongKey.dispatchOnce()).stalled, 0);
  assert.equal(tournament.answered.length, 1);

  const clocks = new ClockWatch({ read: async () => [] }, now);
  const operator = createInternalDeliveryRoutes(new DeliveryControl(store), clocks, serviceKey);
  const ask = (method: string, url: string, key: string | null = serviceKey) =>
    operator({ method, url, serviceKey: key, drainUploads: () => 1 });
  assert.deepEqual(await ask('GET', '/internal/deliveries'), {
    status: 200,
    body: {
      waiting: 0,
      stalled: 1,
      items: [
        {
          photoId: uploaded.photoId,
          sheetId: sheet.id,
          uploadedAt,
          stalledAt,
          error: 'Tournament service answered 403 SERVICE_AUTH_REQUIRED.',
        },
      ],
      clock: { state: 'uncertain', readings: [] },
    },
  });
  const freshTicket = (await reserve('team-a', '+2/1')).ticket;
  const state = () =>
    routes({
      method: 'GET',
      url: `/sheets/${sheet.id}/photo`,
      authorization: `Bearer ${freshTicket}`,
      body: chunks(jpeg()),
    });
  assert.deepEqual(await state(), {
    status: 200,
    body: { photoId: uploaded.photoId, sheetId: sheet.id, state: 'stalled' },
  });
  assert.equal(((await upload(sheet.id, jpeg(), freshTicket)).body as { state: string }).state, 'stalled');

  assert.equal((await ask('GET', '/internal/deliveries', null)).status, 403);
  assert.equal((await ask('POST', '/internal/deliveries/resume', 'x'.repeat(40))).status, 403);
  assert.equal((await ask('GET', '/internal/deliveries/resume')).status, 405);
  assert.equal((await ask('GET', '/internal/other')).status, 404);
  assert.equal((await ask('POST', '/internal/uploads/drain', null)).status, 403);
  assert.equal((await ask('GET', '/internal/uploads/drain')).status, 405);
  assert.deepEqual(await ask('POST', '/internal/uploads/drain'), { status: 200, body: { activeUploads: 1 } });
  assert.deepEqual(await ask('POST', '/internal/deliveries/resume'), { status: 200, body: { resumed: 1 } });
  assert.deepEqual(await ask('POST', '/internal/deliveries/resume'), { status: 200, body: { resumed: 0 } });
  const fixed = new OutboxDispatcher(store, sheetsVia([tournament.url]));
  assert.equal((await fixed.dispatchOnce()).accepted, 1);
  assert.deepEqual(await query('SELECT * FROM intake_outbox'), []);
  assert.deepEqual(
    (await reviewItems(tournamentDb.database)).map((item) => [item.sheetId, item.submittedAt]),
    [[sheet.id, uploadedAt]],
  );
  assert.deepEqual(await state(), {
    status: 200,
    body: { photoId: uploaded.photoId, sheetId: sheet.id, state: 'accepted' },
  });
});

test('redirects are never followed and retry automatically until a replica accepts the photo', async (t) => {
  const { upload, store, tick, reserve, replica, tournamentDb } = await deliveryWorld(t);
  const { sheet, ticket } = await reserve('team-a', '+2/1');
  await upload(sheet.id, jpeg(), ticket);
  let redirects = 0;
  let followed = 0;
  const redirect = async (status: number) => {
    const server = await serve((request, response) => {
      if (request.url === '/maintenance') {
        followed++;
        response.writeHead(404).end();
        return;
      }
      redirects++;
      response.writeHead(status, { Location: '/maintenance' }).end();
    });
    t.after(server.close);
    return server.url;
  };
  const first = await redirect(302);
  const second = await redirect(307);
  assert.deepEqual(await dispatch(store, sheetsVia([first, second])), report({ failed: 1 }));
  assert.deepEqual(await store.summary(10), { waiting: 1, stalled: 0, items: [] });
  assert.equal(redirects, 2);
  tick(DEFAULT_DELIVERY_POLICY.firstRetryMs);
  const healthy = await replica();
  assert.deepEqual(await dispatch(store, sheetsVia([first, healthy.url])), report({ accepted: 1 }));
  assert.equal(redirects, 3);
  assert.equal(followed, 0);
  assert.deepEqual(
    (await reviewItems(tournamentDb.database)).map((item) => item.sheetId),
    [sheet.id],
  );
});

test('only a refusal of every replica stops the delivery, and a working or restarting replica still gets the photo', async (t) => {
  const replica = async (status: number, body = '') => {
    const server = await serve((_request, response) => {
      response.writeHead(status).end(body);
    });
    t.after(server.close);
    return server.url;
  };
  const down = await serve(() => {});
  await down.close();
  const send = (...urls: string[]) => sheetsVia(urls).photoReady(ready('sheet-1'));
  for (const status of [204, 408, 429, 500, 503])
    await assert.rejects(send(await replica(status)), (error) => !(error instanceof DeliveryRefused));
  for (const status of [400, 401, 403, 404, 405])
    await assert.rejects(send(await replica(status, '{"code":7}')), {
      name: 'DeliveryRefused',
      message: `Tournament service answered ${status}.`,
    });
  const forbidden = await replica(403);
  assert.equal(await send(forbidden, await replica(200, submitted('sheet-1'))), 'accepted');
  await assert.rejects(send(forbidden, await replica(404)), DeliveryRefused);
  for (const urls of [
    [forbidden, down.url],
    [down.url, forbidden],
    [forbidden, await replica(503), forbidden],
  ])
    await assert.rejects(send(...urls), (error) => !(error instanceof DeliveryRefused));
});

test('the clock check runs apart from deliveries and is not misled by a slow network', async (t) => {
  const { now, tick, tokens, runtime, store, ticketFor, clock } = await intakeFixture(t);
  const answers: { offsetMs?: number; spentMs?: number; status?: number; body?: string }[] = [];
  const server = await serve((_request, response) => {
    const { offsetMs = 0, spentMs = 0, status = 200, body } = answers.length > 1 ? answers.shift()! : answers[0]!;
    const there = new Date(clock.now.getTime() + spentMs / 2 + offsetMs).toISOString();
    tick(spentMs);
    response.writeHead(status).end(body ?? JSON.stringify({ now: there }));
  });
  t.after(server.close);
  const watch = (...urls: string[]) =>
    new ClockWatch(new HttpTournamentClocks(new TournamentClient(urls, serviceKey)), now);
  const expect = (...next: typeof answers) => answers.splice(0, answers.length, ...next);
  const check = async (...next: typeof answers): Promise<ClockStatus> => {
    expect(...next);
    return watch(...next.map(() => server.url)).check();
  };
  assert.deepEqual(await check({ offsetMs: 1000 }), {
    state: 'confirmed',
    readings: [{ offsetMs: 1000, errorMs: 0 }],
  });
  const states: [ClockStatus['state'], ...typeof answers][] = [
    ['skewed', { offsetMs: 1001 }],
    ['skewed', { offsetMs: -1001 }],
    ['confirmed', { spentMs: 1400 }],
    ['confirmed', { spentMs: 1400, offsetMs: 300 }],
    ['uncertain', { spentMs: 1400, offsetMs: 301 }],
    ['uncertain', { spentMs: 1100, offsetMs: -1200 }],
    ['uncertain', { spentMs: 1400, offsetMs: 1700 }],
    ['skewed', { spentMs: 1400, offsetMs: 1701 }],
    ['uncertain', { offsetMs: 3000 }, {}],
    ['skewed', { offsetMs: 3000 }, { offsetMs: 2000 }],
  ];
  for (const [state, ...next] of states) assert.equal((await check(...next)).state, state, JSON.stringify(next));
  assert.deepEqual(await check({ status: 503 }), { state: 'uncertain', readings: [] });
  assert.deepEqual(await check({ body: 'not json' }), { state: 'uncertain', readings: [] });

  const copy = watch(server.url);
  const routes = createIntakeRoutes(new IntakeService(store, tokens, runtime, copy));
  const unread = trackedBody(jpeg());
  const put = async () =>
    routes({
      method: 'PUT',
      url: '/sheets/sheet-1/photo',
      authorization: `Bearer ${await ticketFor('sheet-1')}`,
      body: unread.body,
    });
  const refusal = async () => {
    const { status, body } = await put();
    return [status, (body as { code: string }).code];
  };
  expect({ status: 503 });
  assert.equal((await copy.check()).state, 'uncertain');
  assert.deepEqual(copy.earliest(now()), new Date(now().getTime() - 1000));
  expect({ offsetMs: 3000 }, { status: 503 });
  assert.equal((await copy.check()).state, 'skewed');
  assert.equal((await copy.check()).state, 'skewed');
  assert.deepEqual(await refusal(), [503, 'CLOCK_SKEW']);
  assert.equal(unread.seen.chunks, 0);
  expect({}, { status: 503 });
  assert.equal((await copy.check()).state, 'confirmed');
  assert.deepEqual(copy.earliest(now()), now());
  assert.equal((await copy.check()).state, 'uncertain');
  assert.deepEqual(copy.earliest(now()), new Date(now().getTime() - 1000));
  assert.equal((await put()).status, 201);
});

test('the delivery state of a photo is shown only with a ticket for its sheet', async (t) => {
  const { routes, ticketFor, upload } = await intakeFixture(t);
  await upload('sheet-1');
  const state = (sheetId: string, authorization: string | null) =>
    routes({ method: 'GET', url: `/sheets/${sheetId}/photo`, authorization, body: chunks(jpeg()) });
  assert.equal((await state('sheet-1', `Bearer ${await ticketFor('sheet-1')}`)).status, 200);
  assert.equal((await state('sheet-1', `Bearer ${await ticketFor('sheet-2')}`)).status, 401);
  assert.equal((await state('sheet-1', null)).status, 401);
  assert.equal((await state('sheet-2', `Bearer ${await ticketFor('sheet-2')}`)).status, 404);
});

test('a 200 or 409 without a decision on this sheet leaves the photo in the queue until a replica really decides', async (t) => {
  const world = await deliveryWorld(t);
  const { upload, store, now, tick, query, reserve, tournamentDb } = world;
  const tournament = await world.replica();
  const page = '<!doctype html><title>Maintenance</title>';
  let answer = { status: 200, body: page };
  const broken = await serve((_request, response) => {
    response.writeHead(answer.status).end(answer.body);
  });
  t.after(broken.close);
  const cases = (sheetId: string) => [
    { status: 200, body: page },
    { status: 200, body: '' },
    { status: 200, body: '{}' },
    { status: 200, body: submitted('another-sheet') },
    { status: 200, body: JSON.stringify({ sheetId, state: 'rejected' }) },
    { status: 409, body: page },
    { status: 409, body: JSON.stringify({ code: 'CONFLICT' }) },
    { status: 409, body: JSON.stringify({ code: 'SHEET_REJECTED', sheetId: 'another-sheet' }) },
    { status: 409, body: JSON.stringify({ code: 'PHOTO_CONFLICT', sheetId: 'another-sheet' }) },
    { status: 202, body: submitted(sheetId) },
    { status: 204, body: '' },
  ];
  const blanks = ['+2/1', '+2/2', '+2/3', '+2/4', '+2/5', '+2/6', '+3/1', '+3/2', '+3/3', '+3/4', '+4/1'];
  assert.equal(blanks.length, cases('').length);
  for (const [index, blank] of blanks.entries()) {
    const { sheet, ticket } = await reserve('team-a', blank, index < 8 ? `3-${index + 1}` : `4-${index - 7}`);
    answer = cases(sheet.id)[index]!;
    await upload(sheet.id, jpeg(), ticket);
    assert.deepEqual(await dispatch(store, sheetsVia([broken.url])), report({ failed: 1 }));
    const [row] = await query<{ last_error: string; stalled_at: Date | null; state: string }>(
      'SELECT o.last_error, o.stalled_at, p.state FROM intake_outbox o JOIN intake_photos p ON p.id = o.photo_id',
    );
    assert.match(row!.last_error, new RegExp(`answered ${answer.status}.* without a decision on this sheet`));
    assert.deepEqual([row!.stalled_at, row!.state], [null, 'pending']);
    assert.deepEqual(
      (await reviewItems(tournamentDb.database)).filter((item) => item.sheetId === sheet.id),
      [],
    );
    tick(2000);
    assert.deepEqual(await dispatch(store, sheetsVia([broken.url, tournament.url])), report({ accepted: 1 }));
    assert.equal((await reviewItems(tournamentDb.database)).filter((item) => item.sheetId === sheet.id).length, 1);
  }
});

test('only a decision on the sheet settles the photo: another photo on it is a refusal, a replica that does not know the sheet is not', async (t) => {
  const world = await deliveryWorld(t);
  const { upload, store, now, tick, query, reserve } = world;
  const { sheet, ticket } = await reserve('team-a', '+2/1');
  await upload(sheet.id, jpeg(), ticket);
  const tournament = await world.replica();
  const stranger = await deliveryWorld(t);
  const foreign = await stranger.replica();
  await assert.rejects(sheetsVia([foreign.url]).photoReady(ready(sheet.id)), {
    name: 'DeliveryRefused',
    message: 'Tournament service answered 404 SHEET_NOT_FOUND.',
  });
  assert.deepEqual(await dispatch(store, sheetsVia([foreign.url])), report({ stalled: 1 }));
  assert.deepEqual(await query('SELECT state FROM intake_photos'), [{ state: 'pending' }]);
  await store.resume();
  tick();
  const both = sheetsVia([foreign.url, tournament.url]);
  assert.deepEqual(await dispatch(store, both), report({ accepted: 1 }));
  assert.equal(await both.photoReady(ready(sheet.id, 'another-photo', now())), 'rejected');
});

test('an attempt that ends after a newer one changes nothing, and the photo arrives without an operator', async (t) => {
  const { upload, open, now, tick, query } = await intakeFixture(t);
  const late: [string, () => Promise<'accepted' | 'rejected'>][] = [
    ['refused', () => Promise.reject(new DeliveryRefused('Tournament service answered 403.'))],
    ['failed', () => Promise.reject(new Error('Tournament service answered 500.'))],
    ['rejected', async () => 'rejected'],
  ];
  for (const [name, finish] of late) {
    await upload(name);
    const started = deferred();
    const release = deferred();
    const slow: TournamentSheets = {
      budgetMs: 3000,
      photoReady: async () => {
        started.resolve();
        await release.promise;
        return finish();
      },
    };
    const first = dispatch(new PostgresIntakeStore(open({ max: 1 }), async () => now()), slow);
    await started.promise;
    tick(3000 + DEFAULT_DELIVERY_POLICY.settleMs);
    const second = new PostgresIntakeStore(open({ max: 1 }), async () => now());
    const busy = recordingTournament(() => Promise.reject(new Error('Tournament service answered 503.')));
    assert.deepEqual(await dispatch(second, busy.tournament), report({ failed: 1 }));
    const row = () => query('SELECT * FROM intake_outbox');
    const waiting = await row();
    release.resolve();
    assert.deepEqual(await first, report({ superseded: 1 }));
    assert.deepEqual(await row(), waiting);
    assert.deepEqual(await second.summary(10), { waiting: 1, stalled: 0, items: [] });
    tick(4000);
    const { tournament } = recordingTournament(async () => 'accepted');
    assert.deepEqual(await dispatch(second, tournament), report({ accepted: 1 }));
    assert.deepEqual(await query('SELECT state FROM intake_photos WHERE sheet_id = $1', [name]), [
      { state: 'accepted' },
    ]);
  }
});

test('no other copy takes a photo while an attempt may still be running, and a crashed copy gives it up after that', async (t) => {
  const { upload, open, store, now, tick, query } = await intakeFixture(t);
  await upload('sheet-1');
  const { budgetMs } = sheetsVia(['http://127.0.0.1:1', 'http://127.0.0.1:2']);
  assert.equal(budgetMs, 3000);
  const started = deferred();
  const crashed: OutboxClaim[] = [];
  const hanging: TournamentSheets = {
    budgetMs,
    photoReady: () => {
      started.resolve();
      return new Promise(() => {});
    },
  };
  const outbox: PhotoOutbox = {
    settle: store.settle.bind(store),
    postpone: store.postpone.bind(store),
    stall: store.stall.bind(store),
    claim: async (...input) => {
      const entries = await store.claim(...input);
      crashed.push(...entries);
      return entries;
    },
  };
  void dispatch(outbox, hanging);
  await started.promise;
  const other = new PostgresIntakeStore(open(), async () => now());
  tick(budgetMs + DEFAULT_DELIVERY_POLICY.settleMs - 1);
  assert.deepEqual(await other.claim(4, 1000), []);
  tick(1);
  const [taken] = await other.claim(4, 1000);
  assert.equal(taken!.photoId, crashed[0]!.photoId);
  assert.equal(await store.stall(crashed[0]!, 'late'), false);
  assert.equal(await store.postpone(crashed[0]!, 'late', 0), false);
  assert.equal(await store.settle(crashed[0]!, 'rejected'), false);
  assert.equal(await other.settle(taken!, 'accepted'), true);
  assert.deepEqual(await query('SELECT state FROM intake_photos'), [{ state: 'accepted' }]);
});

test('the queue runs on the clock of its database, whatever the clocks of the intake copies show', async (t) => {
  const { open, query } = await intakeFixture(t);
  const store = new PostgresIntakeStore(open());
  const ahead = new Date(Date.now() + 15 * 60_000);
  await store.save({ id: 'photo-1', sheetId: 'sheet-1', bytes: jpeg(), at: ahead, earliestAt: ahead });
  const due = async () =>
    (
      await query<{ ms: number }>(
        'SELECT extract(epoch FROM next_attempt_at - clock_timestamp())::float8 * 1000 AS ms FROM intake_outbox',
      )
    )[0]!.ms;
  const [first] = await store.claim(4, 60_000);
  assert.equal(first!.photoId, 'photo-1');
  assert.ok((await due()) > 50_000 && (await due()) <= 60_000);
  assert.deepEqual(await new PostgresIntakeStore(open()).claim(4, 60_000), []);
  assert.equal(await store.postpone(first!, 'busy', 30_000), true);
  assert.ok((await due()) > 20_000 && (await due()) <= 30_000);
});

test('near the finish a photo is refused only when it started after the finish for sure, whatever the clock skew and the delay', async (t) => {
  const world = await deliveryWorld(t);
  const { store, tokens, now, tick, clock, query, reserve, tournamentDb } = world;
  const finishAt = new Date(clock.now.getTime() + 60_000);
  const network = {
    down: null,
    fast: [0, 0],
    even: [550, 550],
    slowRequest: [1100, 0],
  } as const;
  const cases: [number, keyof typeof network, ClockStatus['state'], number, boolean][] = [
    [0, 'down', 'uncertain', 999, true],
    [0, 'down', 'uncertain', 1000, false],
    [0, 'fast', 'confirmed', -1, true],
    [0, 'fast', 'confirmed', 0, false],
    [0, 'even', 'confirmed', -100, true],
    [0, 'even', 'confirmed', 549, true],
    [0, 'even', 'confirmed', 550, false],
    [1200, 'even', 'uncertain', -100, true],
    [1200, 'even', 'uncertain', 549, true],
    [1200, 'even', 'uncertain', 550, false],
    [-1200, 'even', 'uncertain', -100, true],
    [-1200, 'even', 'uncertain', 549, true],
    [-1200, 'even', 'uncertain', 550, false],
    [1200, 'slowRequest', 'uncertain', -1, true],
    [1200, 'slowRequest', 'uncertain', 0, false],
  ];
  const granted = [];
  for (const [index] of cases.entries()) {
    const team = index % 2 ? 'team-a' : 'team-b';
    const blank = Math.floor(index / 2);
    granted.push(await reserve(team, blank < 6 ? `+2/${blank + 1}` : `+3/${blank - 5}`, `3-${blank + 1}`));
  }
  const reservedAt = clock.now;
  const uploads: string[] = [];
  for (const [index, [shiftMs, path, state, startedMs]] of cases.entries()) {
    clock.now = reservedAt;
    const waits = network[path];
    const server = await serve((_request, response) => {
      if (!waits) return void response.writeHead(503).end();
      const [before, after] = waits;
      tick(before);
      response.writeHead(200).end(JSON.stringify({ now: now().toISOString() }), () => {});
      tick(after);
    });
    const shifted = () => new Date(clock.now.getTime() + shiftMs);
    const watch = new ClockWatch(new HttpTournamentClocks(new TournamentClient([server.url], serviceKey)), shifted);
    assert.equal((await watch.check()).state, state);
    await server.close();
    clock.now = new Date(finishAt.getTime() + startedMs);
    const service = new IntakeService(store, tokens, { newId: randomUUID, now: shifted }, watch);
    const { sheet, ticket } = granted[index]!;
    await service.upload({ ticket, sheetId: sheet.id, body: async () => jpeg() });
    uploads.push(sheet.id);
  }
  await finishActivity(tournamentDb.database, 'a1', finishAt);
  clock.now = new Date(finishAt.getTime() + 10_000);
  const tournament = await world.replica();
  while ((await query('SELECT 1 FROM intake_outbox')).length > 0)
    assert.equal((await dispatch(store, sheetsVia([tournament.url]))).failed, 0);
  const { rows } = await tournamentDb.database.transaction((sql) =>
    sql.query<{ id: string; state: string; reject_reason: string | null }>(
      'SELECT id, state, reject_reason FROM answer_sheets',
    ),
  );
  const decided = new Map(rows.map((row) => [row.id, row.reject_reason ?? row.state]));
  assert.deepEqual(
    cases.map((_case, index) => decided.get(uploads[index]!)),
    cases.map(([, , , , counted]) => (counted ? 'submitted' : 'activity-finished')),
  );
});

test('a photo saved before the update is delivered to the tournament of the previous release, and the older requests still reach the new one', async (t) => {
  const world = await deliveryWorld(t);
  const { store, now, tick, query, reserve, internal, tournamentDb } = world;
  const granted = [
    await reserve('team-a', '+2/1', '3-1'),
    await reserve('team-a', '+2/2', '3-2'),
    await reserve('team-a', '+2/3', '3-3'),
  ];
  const uploadedAt = now();
  const saveAsBefore = async (sheetId: string) => {
    await query(
      `INSERT INTO intake_photos (id, sheet_id, bytes, state, uploaded_at) VALUES ($1, $1, $2, 'pending', $3)`,
      [sheetId, jpeg(), uploadedAt],
    );
    await query(
      'INSERT INTO intake_outbox (photo_id, sheet_id, uploaded_at, next_attempt_at) VALUES ($1, $1, $2, $2)',
      [sheetId, uploadedAt],
    );
  };
  const [first, second, third] = granted.map(({ sheet }) => sheet.id) as [string, string, string];
  await saveAsBefore(first);
  tick(60_000);
  const seen: Record<string, unknown>[] = [];
  const previous = await serve(async (request, response) => {
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(part as Buffer);
    const body = JSON.parse(Buffer.concat(parts).toString('utf8')) as Record<string, unknown>;
    seen.push(body);
    if (typeof body.sentAt !== 'string') return void response.writeHead(400).end('{"code":"INVALID_INPUT"}');
    if (Math.abs(Date.parse(body.sentAt) - now().getTime()) > 1000)
      return void response.writeHead(503).end('{"code":"CLOCK_SKEW"}');
    const { photoId, uploadedAt } = body;
    const answer = await internal({
      method: request.method!,
      url: request.url!,
      body: { photoId, uploadedAt },
      serviceKey: request.headers['x-service-key'] as string,
    });
    response.writeHead(answer.status).end(JSON.stringify(answer.body));
  });
  t.after(previous.close);
  assert.deepEqual(
    await dispatch(store, sheetsVia([previous.url], undefined, serviceKey, now)),
    report({ accepted: 1 }),
  );
  assert.deepEqual(seen, [{ photoId: first, uploadedAt: uploadedAt.toISOString(), sentAt: now().toISOString() }]);
  for (const [sheetId, extra] of [
    [second, {}],
    [third, { sentAt: now().toISOString() }],
  ] as const)
    assert.deepEqual(
      await internal({
        method: 'POST',
        url: `/internal/sheets/${sheetId}/photo`,
        body: { photoId: sheetId, uploadedAt: uploadedAt.toISOString(), ...extra },
        serviceKey,
      }),
      { status: 200, body: { sheetId, state: 'submitted' } },
    );
  assert.deepEqual(
    (await reviewItems(tournamentDb.database)).map((item) => [item.sheetId, item.submittedAt]).sort(),
    [first, second, third].map((sheetId) => [sheetId, uploadedAt.toISOString()]).sort(),
  );
});
