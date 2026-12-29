import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';
import { createIntakeHandler } from './intake-http.mjs';
import { IntakeService, JoseIntakeTokens, createIntakeRoutes } from '../../apps/api/dist/src/modules/intake/index.js';
import { JoseUploadTickets } from '../../apps/api/dist/src/modules/submissions/index.js';

const key = randomBytes(32);
const issuer = 'sapientum-tournament';
const pageOrigins = ['http://127.0.0.1:3000', 'http://127.0.0.1:3002'];
const LIMIT = 3 * 1024 * 1024;

function jpeg(size) {
  const bytes = Buffer.alloc(size, 7);
  bytes.set([0xff, 0xd8, 0xff], 0);
  return bytes;
}

function memoryPhotos() {
  const photos = new Map();
  return {
    photos,
    beginUpload(_id, sheetId) {
      return this.findBySheet(sheetId);
    },
    cancelUpload: async () => {},
    findBySheet: async (sheetId) => {
      const photo = photos.get(sheetId);
      return photo ? { photoId: photo.id, sheetId, state: 'pending' } : null;
    },
    save: async ({ id, sheetId, bytes }) => {
      photos.set(sheetId, { id, bytes });
      return { photoId: id, sheetId, state: 'pending', created: true };
    },
    read: async () => null,
  };
}

async function serve(t, routes, options = {}) {
  const server = http.createServer(createIntakeHandler(routes, { pageOrigins, lingerMs: 300, ...options }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return server.address().port;
}

function realRoutes() {
  const repository = memoryPhotos();
  const runtime = { newId: randomUUID, now: () => new Date() };
  const service = new IntakeService(repository, new JoseIntakeTokens(key, issuer), runtime, { earliest: (at) => at });
  return { repository, routes: createIntakeRoutes(service) };
}

function ticket(sheetId) {
  const now = new Date();
  return new JoseUploadTickets(key, issuer).issue(sheetId, now, new Date(now.getTime() + 600_000));
}

function send(port, { method = 'PUT', path = '/sheets/sheet-1/photo', headers = {}, total = 0 }) {
  return new Promise((resolve) => {
    const chunk = jpeg(64 * 1024);
    let written = 0;
    let settled = false;
    let status = null;
    const finish = (extra) => {
      if (settled) return;
      settled = true;
      resolve({ status, written, ...extra });
    };
    const request = http.request({
      host: '127.0.0.1',
      port,
      method,
      path,
      headers: total > 0 ? { ...headers, 'Content-Type': 'image/jpeg', 'Content-Length': total } : headers,
    });
    request.on('response', (response) => {
      status = response.statusCode;
      let body = '';
      response.on('data', (part) => (body += part));
      response.on('end', () => finish({ headers: response.headers, body: body ? JSON.parse(body) : null }));
    });
    request.on('error', (error) => finish({ error: error.code }));
    const pump = () => {
      while (written < total && status === null && !settled) {
        const part = chunk.subarray(0, Math.min(chunk.length, total - written));
        written += part.length;
        if (!request.write(part)) return request.once('drain', pump);
      }
      if (written >= total || total === 0) request.end();
    };
    pump();
  });
}

function capturedWarnings(t) {
  const lines = [];
  t.mock.method(console, 'warn', (line) => lines.push(line));
  return lines;
}

test('an upload over 3 MB is answered 413 after reading just past the limit and the rest is not stored', async (t) => {
  const warnings = capturedWarnings(t);
  const { repository, routes } = realRoutes();
  const port = await serve(t, routes);
  const total = 6 * 1024 * 1024;
  const result = await send(port, { headers: { Authorization: `Bearer ${await ticket('sheet-1')}` }, total });
  assert.equal(result.status, 413);
  assert.equal(result.body.code, 'TOO_LARGE');
  const read = Number(/after (\d+) bytes/.exec(warnings.find((line) => line.startsWith('intake: 413')))[1]);
  assert.ok(read > LIMIT && read <= LIMIT + 64 * 1024, `server read ${read}`);
  assert.equal(repository.photos.size, 0);
  const exact = await send(port, {
    path: '/sheets/sheet-2/photo',
    headers: { Authorization: `Bearer ${await ticket('sheet-2')}` },
    total: LIMIT,
  });
  assert.equal(exact.status, 201, JSON.stringify({ ...exact, body: undefined, headers: undefined }));
  assert.equal(repository.photos.get('sheet-2').bytes.length, LIMIT);
});

test('a refused upload is drained so the same connection can carry the next photo', async (t) => {
  capturedWarnings(t);
  const port = await serve(t, async ({ body, url }) => {
    let bytes = 0;
    for await (const chunk of body) {
      bytes += chunk.length;
      if (url === '/first') return { status: 413, body: { code: 'TOO_LARGE' } };
    }
    return { status: 201, body: { bytes } };
  });
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  const upload = (path, size) =>
    new Promise((resolve, reject) => {
      const request = http.request({ host: '127.0.0.1', port, agent, method: 'PUT', path }, (response) => {
        let data = '';
        response.on('data', (chunk) => (data += chunk));
        response.on('error', reject);
        response.on('end', () =>
          resolve({ status: response.statusCode, reused: request.reusedSocket, body: JSON.parse(data) }),
        );
      });
      request.on('error', reject);
      request.end(jpeg(size));
    });
  assert.equal((await upload('/first', 128 * 1024)).status, 413);
  assert.deepEqual(await upload('/second', 1024), { status: 201, reused: true, body: { bytes: 1024 } });
});

test('a missing or foreign ticket gets 401 before a single body byte is read', async (t) => {
  const warnings = capturedWarnings(t);
  const { repository, routes } = realRoutes();
  const port = await serve(t, routes);
  for (const authorization of [undefined, `Bearer ${await ticket('sheet-2')}`, 'Bearer nonsense']) {
    const headers = authorization ? { Authorization: authorization } : {};
    const result = await send(port, { headers, total: 1024 * 1024 });
    assert.equal(result.status, 401, String(authorization));
    assert.equal(result.body.code, 'INVALID_TICKET');
  }
  assert.deepEqual(warnings, Array(3).fill('intake: 401 stopped reading the upload after 0 bytes'));
  assert.equal(repository.photos.size, 0);
});

test('CORS answers only the tournament replicas and refuses other origins without touching the routes', async (t) => {
  let calls = 0;
  const port = await serve(t, async () => {
    calls++;
    return { status: 200, body: { ok: true } };
  });
  for (const origin of pageOrigins) {
    const preflight = await send(port, { method: 'OPTIONS', headers: { Origin: origin } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers['access-control-allow-origin'], origin);
    assert.equal(preflight.headers['access-control-allow-methods'], 'GET, PUT');
    assert.equal(preflight.headers.vary, 'Origin');
  }
  for (const origin of ['http://evil.example', 'http://127.0.0.1:3001', 'null']) {
    const preflight = await send(port, { method: 'OPTIONS', headers: { Origin: origin } });
    assert.equal(preflight.status, 403);
    assert.equal(preflight.headers['access-control-allow-origin'], undefined);
    const upload = await send(port, { headers: { Origin: origin }, total: 1024 });
    assert.equal(upload.status, 403);
    assert.equal(upload.body.code, 'ORIGIN_REJECTED');
  }
  assert.equal(calls, 0);
  const allowed = await send(port, { headers: { Origin: pageOrigins[1] }, total: 1024 });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers['access-control-allow-origin'], pageOrigins[1]);
  const photo = await send(port, { method: 'GET', path: '/photos/p' });
  assert.equal(photo.status, 200);
  assert.equal(calls, 2);
});

test('uploads beyond the in-flight limit get 503 INTAKE_BUSY until a slot frees up', async (t) => {
  capturedWarnings(t);
  let release;
  const held = new Promise((resolve) => (release = resolve));
  let calls = 0;
  const port = await serve(
    t,
    async (request) => {
      calls++;
      if (calls === 1) await held;
      for await (const part of request.body) void part;
      return { status: 201, body: { ok: true } };
    },
    { maxUploads: 1 },
  );
  const first = send(port, { total: 1024 });
  while (calls === 0) await new Promise((resolve) => setImmediate(resolve));
  const busy = await send(port, { total: 1024 });
  assert.equal(busy.status, 503);
  assert.equal(busy.body.code, 'INTAKE_BUSY');
  assert.equal(busy.headers['retry-after'], '2');
  const read = await send(port, { method: 'GET', path: '/photos/p' });
  assert.equal(read.status, 201);
  release();
  assert.equal((await first).status, 201);
  assert.equal((await send(port, { total: 1024 })).status, 201);
  assert.equal(calls, 3);
});

test('a failing route answers 500 and stops reading the upload', async (t) => {
  const warnings = capturedWarnings(t);
  t.mock.method(console, 'error', () => {});
  const port = await serve(t, async () => {
    throw new Error('database is down');
  });
  const result = await send(port, { total: 1024 * 1024 });
  assert.equal(result.status, 500);
  assert.equal(result.body.code, 'INTERNAL_ERROR');
  assert.deepEqual(warnings, ['intake: 500 stopped reading the upload after 0 bytes']);
});

test('after an early answer the rest of the body is discarded for a bounded time, then the connection is cut', async (t) => {
  capturedWarnings(t);
  const port = await serve(t, async () => ({ status: 401, body: { code: 'INVALID_TICKET' } }));
  const outcome = await new Promise((resolve) => {
    const events = [];
    const started = Date.now();
    const request = http.request({
      host: '127.0.0.1',
      port,
      method: 'PUT',
      path: '/sheets/sheet-1/photo',
      headers: { 'Content-Type': 'image/jpeg', 'Content-Length': 10 * 1024 * 1024 },
    });
    request.on('response', (response) => {
      events.push(response.statusCode);
      response.resume();
    });
    request.on('error', () => {});
    request.on('close', () => resolve({ events, ms: Date.now() - started }));
    request.write(jpeg(64 * 1024));
  });
  assert.deepEqual(outcome.events, [401]);
  assert.ok(outcome.ms >= 250 && outcome.ms < 3000, `closed after ${outcome.ms} ms`);
});
