import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { sendFailure, sendJson } from './http.mjs';
import { PostgresDatabase } from '../../apps/api/dist/src/infrastructure/postgres.js';

async function listen(t, server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return server.address().port;
}

test('a pool that cannot get a connection answers 503 DATABASE_BUSY with Retry-After, not 500', async (t) => {
  const sockets = new Set();
  const silent = net.createServer((socket) => sockets.add(socket));
  t.after(() => sockets.forEach((socket) => socket.destroy()));
  const databasePort = await listen(t, silent);
  const database = new PostgresDatabase({
    host: '127.0.0.1',
    port: databasePort,
    user: 'stand',
    database: 'stand',
    max: 1,
    connectionTimeoutMillis: 200,
  });
  t.after(() => database.close().catch(() => {}));
  const errors = t.mock.method(console, 'error', () => {});
  const port = await listen(
    t,
    http.createServer(async (request, response) => {
      try {
        sendJson(response, 200, await database.transaction((sql) => sql.query('SELECT 1')));
      } catch (error) {
        sendFailure(response, error);
      }
    }),
  );
  const answers = await Promise.all(
    [0, 1].map(async () => {
      const response = await fetch(`http://127.0.0.1:${port}/`);
      return { status: response.status, retryAfter: response.headers.get('retry-after'), body: await response.json() };
    }),
  );
  assert.deepEqual(answers, [
    { status: 503, retryAfter: '2', body: { code: 'DATABASE_BUSY' } },
    { status: 503, retryAfter: '2', body: { code: 'DATABASE_BUSY' } },
  ]);
  assert.deepEqual(errors.mock.calls.map((call) => call.arguments[0]).sort(), [
    'database busy: Connection terminated due to connection timeout',
    'database busy: timeout exceeded when trying to connect',
  ]);
  const crashed = http.createServer((request, response) => sendFailure(response, new Error('boom')));
  const crashedPort = await listen(t, crashed);
  const crash = await fetch(`http://127.0.0.1:${crashedPort}/`);
  assert.equal(crash.status, 500);
  assert.equal(crash.headers.get('retry-after'), null);
  assert.deepEqual(await crash.json(), { code: 'INTERNAL_ERROR' });
});

test('a statement or lock timeout answers 503 DATABASE_BUSY with Retry-After: the transaction rolled back whole', async (t) => {
  const errors = t.mock.method(console, 'error', () => {});
  const answers = [];
  for (const [code, message] of [
    ['57014', 'canceling statement due to statement timeout'],
    ['55P03', 'canceling statement due to lock timeout'],
  ]) {
    const failure = Object.assign(new Error(message), { code });
    const port = await listen(
      t,
      http.createServer((request, response) => sendFailure(response, failure)),
    );
    const response = await fetch(`http://127.0.0.1:${port}/`);
    answers.push({
      status: response.status,
      retryAfter: response.headers.get('retry-after'),
      body: await response.json(),
    });
  }
  assert.deepEqual(answers, [
    { status: 503, retryAfter: '2', body: { code: 'DATABASE_BUSY' } },
    { status: 503, retryAfter: '2', body: { code: 'DATABASE_BUSY' } },
  ]);
  assert.deepEqual(
    errors.mock.calls.map((call) => call.arguments[0]),
    [
      'database busy: canceling statement due to statement timeout',
      'database busy: canceling statement due to lock timeout',
    ],
  );
});
