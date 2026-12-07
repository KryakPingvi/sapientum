import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { SignJWT, decodeJwt, type JWTPayload } from 'jose';
import {
  SessionService,
  SessionError,
  JoseAccessTokens,
  PostgresSessionStore,
  secureSessionRuntime,
  DEFAULT_SESSION_POLICY,
  createSessionRoutes,
  withSessionAuthentication,
  DEFAULT_SESSION_LIMITS,
  RemoteSessionAuthenticator,
  IdentityUnavailableError,
} from '../src/modules/auth/index.js';
import type {
  SessionPolicy,
  SessionTransaction,
  SessionHttpRequest,
  SessionGrant,
  SessionAuthenticator,
} from '../src/modules/auth/index.js';
import {
  AppointFirstAdministrator,
  PostgresStaffStore,
  StaffService,
  createStaffRoutes,
} from '../src/modules/staff/index.js';
import { testSchema } from './database.js';

const T1 = `t1-${randomUUID()}`;
const migration = ['003-sessions.sql', '004-session-maintenance.sql']
  .map((name) => readFileSync(new URL('../../migrations/' + name, import.meta.url), 'utf8'))
  .join('\n');
const staffMigration = readFileSync(new URL('../../migrations/001-staff.sql', import.meta.url), 'utf8');
const input = { login: 'alice', password: ' password ', deviceLabel: 'Phone', userAgent: 'Browser', ip: '127.0.0.1' };
const denied = (error: unknown) => error instanceof SessionError && error.code === 'UNAUTHENTICATED';
const invalid = (error: unknown) => error instanceof SessionError && error.code === 'INVALID_INPUT';

async function fixture(t: TestContext, policy: SessionPolicy = DEFAULT_SESSION_POLICY) {
  const { database, open } = await testSchema(t, migration, staffMigration);
  let time = Date.parse('2026-11-09T12:00:00.000Z');
  const clock = { ...secureSessionRuntime, now: () => new Date(time) };
  const enabled = new Set(['alice', 'bob']);
  const accounts = () => ({ isEnabled: async (id: string) => enabled.has(id) });
  const credentials = {
    verify: async (login: string, password: string) =>
      ['alice', 'bob'].includes(login) && password === input.password ? login : null,
  };
  const key = randomBytes(32);
  const tokens = new JoseAccessTokens(key, 'sapientum', 'sapientum-api');
  const store = new PostgresSessionStore(database, accounts);
  const service = new SessionService(store, credentials, tokens, clock, policy);
  const second = () =>
    new SessionService(new PostgresSessionStore(open(), accounts), credentials, tokens, clock, policy);
  return {
    database,
    open,
    service,
    second,
    store,
    credentials,
    tokens,
    key,
    clock,
    enabled,
    accounts,
    tick: (seconds: number) => {
      time += seconds * 1000;
    },
    routes: createSessionRoutes(service),
  };
}

test('login creates independent persistent device sessions without JWT roles or raw stored refresh tokens', async (t) => {
  const { service, database, second } = await fixture(t);
  const phone = await service.login(input);
  const desktop = await service.login({ ...input, deviceLabel: 'Desktop' });
  assert.notEqual(phone.sessionId, desktop.sessionId);
  assert.notEqual(phone.refreshToken, desktop.refreshToken);
  assert.notEqual(phone.accessToken, desktop.accessToken);
  const claims = decodeJwt(phone.accessToken);
  assert.equal(claims.sub, 'alice');
  assert.equal(claims.sid, phone.sessionId);
  assert.equal(claims.roles, undefined);
  assert.equal(claims.exp! - claims.iat!, 900);
  const sessions = await second().list(phone.accessToken);
  assert.equal(sessions.length, 2);
  assert.equal(sessions.filter((s) => s.current).length, 1);
  assert.ok(sessions.every((s) => s.state === 'active' && s.userAgent === 'Browser'));
  await database.transaction(async (sql) => {
    const { rows } = await sql.query<{ digest: string }>('SELECT digest FROM auth_refresh_tokens');
    assert.equal(rows.length, 2);
    assert.ok(rows.every((row) => /^[a-f0-9]{64}$/.test(row.digest) && row.digest !== phone.refreshToken));
  });
  await assert.rejects(service.login({ ...input, password: 'password' }), denied);
  await assert.rejects(service.login({ ...input, login: 'missing' }), denied);
});

test('revoking one device rejects its existing access and refresh tokens while other devices keep working', async (t) => {
  const { service, second } = await fixture(t);
  const phone = await service.login(input);
  const desktop = await service.login(input);
  await service.revoke(desktop.accessToken, phone.sessionId);
  await assert.rejects(second().authenticate(phone.accessToken), denied);
  await assert.rejects(service.refresh(phone.refreshToken), denied);
  assert.equal((await service.authenticate(desktop.accessToken)).userId, 'alice');
  const revoked = (await service.list(desktop.accessToken)).find((s) => s.id === phone.sessionId)!;
  assert.equal(revoked.state, 'revoked');
  assert.ok(revoked.revokedAt);
  await service.revoke(desktop.accessToken, phone.sessionId);
  assert.equal(
    (await service.list(desktop.accessToken)).find((s) => s.id === phone.sessionId)!.revokedAt,
    revoked.revokedAt,
  );
  await service.revoke(desktop.accessToken, desktop.sessionId);
  await assert.rejects(service.authenticate(desktop.accessToken), denied);
});

test('sessions are private to their account and logout all closes every own device', async (t) => {
  const { service } = await fixture(t);
  const alice = await service.login(input);
  const anotherAlice = await service.login(input);
  const bob = await service.login({ ...input, login: 'bob' });
  assert.equal((await service.list(bob.accessToken)).length, 1);
  for (const id of ['missing', bob.sessionId]) {
    await assert.rejects(
      service.revoke(alice.accessToken, id),
      (error: unknown) => error instanceof SessionError && error.code === 'NOT_FOUND',
    );
  }
  await service.revoke(alice.accessToken, null);
  for (const grant of [alice, anotherAlice]) {
    await assert.rejects(service.authenticate(grant.accessToken), denied);
    await assert.rejects(service.refresh(grant.refreshToken), denied);
  }
  assert.equal((await service.authenticate(bob.accessToken)).userId, 'bob');
});

test('refresh rotates tokens and a replay commits revocation of the whole token family', async (t) => {
  const { service, second, tick } = await fixture(t);
  const initial = await service.login(input);
  tick(1);
  const rotated = await second().refresh(initial.refreshToken);
  assert.equal(rotated.sessionId, initial.sessionId);
  assert.notEqual(rotated.refreshToken, initial.refreshToken);
  assert.equal((await service.authenticate(initial.accessToken)).userId, 'alice');
  await assert.rejects(service.refresh(initial.refreshToken), denied);
  await assert.rejects(second().authenticate(rotated.accessToken), denied);
  await assert.rejects(service.refresh(rotated.refreshToken), denied);
  for (const bad of [null, '', 'invalid', 'a'.repeat(43)]) await assert.rejects(service.refresh(bad), denied);
});

test('concurrent refreshes cannot both consume one token and replay revocation survives the error', async (t) => {
  const { service, second } = await fixture(t);
  const grant = await service.login(input);
  const results = await Promise.allSettled([service.refresh(grant.refreshToken), second().refresh(grant.refreshToken)]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(results.filter((r) => r.status === 'rejected' && denied(r.reason)).length, 1);
  const winner = results.find((r) => r.status === 'fulfilled')!;
  assert.ok(winner.status === 'fulfilled');
  await assert.rejects(service.authenticate(winner.value.accessToken), denied);
});

test('concurrent refresh and logout cannot resurrect a closed session', async (t) => {
  const { service, second } = await fixture(t);
  const device = await service.login(input);
  const controller = await service.login(input);
  const results = await Promise.allSettled([
    second().refresh(device.refreshToken),
    service.revoke(controller.accessToken, device.sessionId),
  ]);
  assert.equal(results[1]!.status, 'fulfilled');
  await assert.rejects(service.authenticate(device.accessToken), denied);
  if (results[0]!.status === 'fulfilled') await assert.rejects(service.refresh(results[0]!.value.refreshToken), denied);
});

test('two own devices revoking each other serialize without deadlocking', async (t) => {
  const { service, second } = await fixture(t);
  const phone = await service.login(input);
  const desktop = await service.login(input);
  const results = await Promise.allSettled([
    service.revoke(phone.accessToken, desktop.sessionId),
    second().revoke(desktop.accessToken, phone.sessionId),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(results.filter((r) => r.status === 'rejected' && denied(r.reason)).length, 1);
});

test('signing failure rolls back session creation and consumption of the refresh token', async (t) => {
  const { service, store, credentials, tokens, clock } = await fixture(t);
  const broken = new SessionService(
    store,
    credentials,
    {
      verify: tokens.verify.bind(tokens),
      issue: async () => {
        throw new Error('signer unavailable');
      },
    },
    clock,
  );
  await assert.rejects(broken.login(input), /signer unavailable/);
  assert.equal((await store.run(({ sessions }) => sessions.list('alice'))).length, 0);
  const original = await service.login(input);
  await assert.rejects(broken.refresh(original.refreshToken), /signer unavailable/);
  const refreshed = await service.refresh(original.refreshToken);
  assert.equal((await service.authenticate(refreshed.accessToken)).sessionId, original.sessionId);
});

test('access expiry is independent from idle and absolute session deadlines', async (t) => {
  const { service, tick } = await fixture(t, { accessSeconds: 10, idleSeconds: 20, absoluteSeconds: 30 });
  const initial = await service.login(input);
  tick(10);
  await assert.rejects(service.authenticate(initial.accessToken), denied);
  const next = await service.refresh(initial.refreshToken);
  tick(9);
  await service.authenticate(next.accessToken);
  tick(1);
  const capped = await service.refresh(next.refreshToken);
  assert.equal(capped.expiresAt, '2026-11-09T12:00:30.000Z');
  assert.equal(capped.refreshExpiresAt, capped.expiresAt);
  tick(10);
  await assert.rejects(service.refresh(capped.refreshToken), denied);
  const fresh = await service.login(input);
  assert.equal((await service.list(fresh.accessToken)).find((s) => s.id === initial.sessionId)!.state, 'expired');
});

test('idle sessions, expired refresh tokens and disabled accounts cannot regain access', async (t) => {
  const { service, tick, enabled, database } = await fixture(t, {
    accessSeconds: 5,
    idleSeconds: 10,
    absoluteSeconds: 50,
  });
  const idle = await service.login(input);
  tick(10);
  await assert.rejects(service.refresh(idle.refreshToken), denied);
  const expiredToken = await service.login(input);
  await database.transaction((sql) =>
    sql.query('UPDATE auth_refresh_tokens SET expires_at = $1 WHERE session_id = $2', [
      '2026-11-09T12:00:00Z',
      expiredToken.sessionId,
    ]),
  );
  await assert.rejects(service.refresh(expiredToken.refreshToken), denied);
  const active = await service.login(input);
  enabled.delete('alice');
  await assert.rejects(service.authenticate(active.accessToken), denied);
  await assert.rejects(service.refresh(active.refreshToken), denied);
  await assert.rejects(service.login(input), denied);
});

test('JWT checks reject wrong signatures, claims, audience, issuer, type and nonexistent sessions', async (t) => {
  const { service, key, clock, tokens } = await fixture(t);
  const grant = await service.login(input);
  await assert.rejects(
    new JoseAccessTokens(randomBytes(32), 'sapientum', 'sapientum-api').verify(grant.accessToken, clock.now()),
    denied,
  );
  for (const issuer of ['other'])
    await assert.rejects(
      new JoseAccessTokens(key, issuer, 'sapientum-api').verify(grant.accessToken, clock.now()),
      denied,
    );
  await assert.rejects(new JoseAccessTokens(key, 'sapientum', 'other').verify(grant.accessToken, clock.now()), denied);
  await assert.rejects(service.authenticate('malformed'), denied);
  const base = {
    sub: 'alice',
    sid: grant.sessionId,
    iat: Math.floor(clock.now().getTime() / 1000),
    exp: Math.floor(clock.now().getTime() / 1000) + 100,
    iss: 'sapientum',
    aud: 'sapientum-api',
    jti: 'id',
  };
  for (const claims of [
    { ...base, sub: '' },
    { ...base, sub: 123 },
    { ...base, sid: '' },
    { ...base, sid: 123 },
    { ...base, iat: base.iat + 100 },
    { ...base, jti: '' },
    { ...base, jti: 123 },
    { ...base, iat: 'bad' },
    { ...base, sid: undefined },
  ]) {
    const signed = await new SignJWT(claims as unknown as JWTPayload)
      .setProtectedHeader({ alg: 'HS256', typ: 'at+jwt' })
      .sign(key);
    await assert.rejects(service.authenticate(signed), denied);
  }
  const wrongType = await new SignJWT(base).setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).sign(key);
  await assert.rejects(service.authenticate(wrongType), denied);
  const missing = await tokens.issue(
    { userId: 'alice', sessionId: 'missing' },
    clock.now(),
    new Date(clock.now().getTime() + 10000),
  );
  await assert.rejects(service.authenticate(missing), denied);
  const impostor = await tokens.issue(
    { userId: 'bob', sessionId: grant.sessionId },
    clock.now(),
    new Date(clock.now().getTime() + 10000),
  );
  await assert.rejects(service.authenticate(impostor), denied);
});

test('session policies, key configuration and login metadata are validated', async (t) => {
  const { service, store, credentials, tokens, clock } = await fixture(t);
  for (const policy of [
    { accessSeconds: 0, idleSeconds: 20, absoluteSeconds: 30 },
    { accessSeconds: 1.1, idleSeconds: 20, absoluteSeconds: 30 },
    { accessSeconds: 3601, idleSeconds: 4000, absoluteSeconds: 5000 },
    { accessSeconds: 10, idleSeconds: 9, absoluteSeconds: 30 },
    { accessSeconds: 10, idleSeconds: 20, absoluteSeconds: 19 },
    { accessSeconds: 10, idleSeconds: 20, absoluteSeconds: 400 * 86400 },
  ])
    assert.throws(() => new SessionService(store, credentials, tokens, clock, policy), invalid);
  for (const config of [
    [new Uint8Array(31), 'iss', 'aud'],
    [randomBytes(32), '', 'aud'],
    [randomBytes(32), 'iss', ''],
  ] as const)
    assert.throws(() => new JoseAccessTokens(config[0], config[1], config[2]), invalid);
  for (const field of ['login', 'deviceLabel', 'userAgent', 'ip'] as const) {
    for (const value of [null, '', ' ', 'a\0b', 'x'.repeat(1025)])
      await assert.rejects(service.login({ ...input, [field]: value }), invalid);
  }
  for (const password of [null, '', 'x'.repeat(1025)])
    await assert.rejects(service.login({ ...input, password }), invalid);
  const grant = await service.login(input);
  await assert.rejects(service.revoke(grant.accessToken, ''), invalid);
});

test('removing tournament rights affects every device without expiring their JWTs or account sessions', async (t) => {
  const { service, database } = await fixture(t);
  const staffStore = new PostgresStaffStore(database);
  const accounts = { exists: async () => true };
  const staffRuntime = { newId: secureSessionRuntime.newId, now: () => new Date().toISOString() };
  const member = await new AppointFirstAdministrator(staffStore, accounts, staffRuntime).execute({
    tournamentId: T1,
    userId: 'alice',
    actorId: 'owner',
  });
  const staff = new StaffService(staffStore, accounts, staffRuntime);
  await staff.add({ actorId: 'alice', tournamentId: T1, userId: 'bob', roles: ['administrator'] });
  const phone = await service.login(input);
  const desktop = await service.login(input);
  const route = createStaffRoutes(staff);
  const protectedRoute = withSessionAuthentication(service, route);
  const request = async (access: string) =>
    protectedRoute({ method: 'GET', url: `/tournaments/${T1}/staff`, accessToken: access });
  assert.equal((await request(phone.accessToken)).status, 200);
  await staff.exclude({ actorId: 'bob', tournamentId: T1, memberId: member.id, expectedVersion: 1 });
  assert.equal((await request(phone.accessToken)).status, 403);
  assert.equal((await request(desktop.accessToken)).status, 403);
  assert.equal((await service.list(phone.accessToken)).length, 2);
  assert.equal((await request('')).status, 401);
  assert.equal((await request('malformed')).status, 401);
  await service.revoke(desktop.accessToken, phone.sessionId);
  assert.equal((await request(phone.accessToken)).status, 401);
});

test('authentication wrapper accepts the local service and the remote identity adapter through one narrow contract', async (t) => {
  const { service } = await fixture(t);
  const grant = await service.login(input);
  const remote = new RemoteSessionAuthenticator(async (operation, body) => {
    assert.equal(operation, 'authenticate');
    return { ...(await service.authenticate(body.accessToken)), roles: ['administrator'] };
  });
  const authenticators: SessionAuthenticator[] = [service, remote];
  for (const authenticator of authenticators) {
    const route = withSessionAuthentication(authenticator, async (request) => ({
      status: 200,
      body: request.principal,
    }));
    const ask = (accessToken: string) => route({ method: 'GET', url: `/tournaments/${T1}/teams`, accessToken });
    assert.deepEqual((await ask(grant.accessToken)).body, { userId: 'alice', sessionId: grant.sessionId });
    assert.equal((await ask('malformed')).status, 401);
    assert.deepEqual(await ask(''), { status: 200, body: null });
  }
  for (const response of [
    null,
    'text',
    {},
    { userId: 'alice' },
    { userId: '', sessionId: grant.sessionId },
    { userId: 'alice', sessionId: 1 },
    { userId: 'alice', sessionId: '' },
  ])
    await assert.rejects(
      new RemoteSessionAuthenticator(async () => response).authenticate(grant.accessToken),
      (error: unknown) => error instanceof IdentityUnavailableError && error.code === 'SERVICE_UNAVAILABLE',
    );
});

test('identity failure keeps public reads open with a token and answers 503 only where a session is needed', async () => {
  let calls = 0;
  const offline = new RemoteSessionAuthenticator(async () => {
    calls++;
    throw new IdentityUnavailableError('timeout');
  });
  const route = withSessionAuthentication(offline, async (request) => {
    if (request.method === 'GET') return { status: 200, body: { viewer: request.principal } };
    if (!request.principal) return { status: 401, body: { code: 'UNAUTHENTICATED' } };
    return { status: 201, body: null };
  });
  const ask = (method: string, accessToken: string) => route({ method, url: `/tournaments/${T1}/teams`, accessToken });
  assert.deepEqual(await ask('GET', 'token'), { status: 200, body: { viewer: null } });
  assert.deepEqual(await ask('GET', ''), { status: 200, body: { viewer: null } });
  assert.deepEqual(await ask('POST', 'token'), { status: 503, body: { code: 'SERVICE_UNAVAILABLE' } });
  assert.deepEqual(await ask('POST', ''), { status: 401, body: { code: 'UNAUTHENTICATED' } });
  assert.equal(calls, 2);
});

const request: SessionHttpRequest = {
  method: 'POST',
  url: '/auth/login',
  accessToken: '',
  refreshToken: '',
  csrfVerified: true,
  userAgent: 'Browser',
  ip: '127.0.0.1',
  body: input,
};

test('session HTTP uses host cookies, CSRF checks and verified tokens rather than body identity', async (t) => {
  const { routes, service } = await fixture(t);
  const login = await routes(request);
  assert.equal(login.status, 200);
  assert.ok(login.refreshCookie?.value);
  assert.equal(login.headers['Cache-Control'], 'no-store');
  assert.equal((login.body as Record<string, unknown>).refreshToken, undefined);
  const accessToken = (login.body as { accessToken: string }).accessToken;
  assert.equal((await routes({ ...request, url: '/auth/sessions', method: 'GET', accessToken })).status, 200);
  const refreshed = await routes({ ...request, url: '/auth/refresh', refreshToken: login.refreshCookie!.value });
  assert.equal(refreshed.status, 200);
  const other = await service.login(input);
  assert.equal(
    (
      await routes({
        ...request,
        url: `/auth/sessions/${other.sessionId}`,
        method: 'DELETE',
        accessToken,
        body: { userId: 'bob' },
      })
    ).status,
    204,
  );
  await assert.rejects(service.authenticate(other.accessToken), denied);
  const logout = await routes({ ...request, url: '/auth/sessions', method: 'DELETE', accessToken });
  assert.equal(logout.status, 204);
  assert.equal(logout.refreshCookie, null);
});

test('session HTTP rejects invalid routes, methods, input and CSRF, and preserves server failures', async (t) => {
  const { routes, store, tokens, clock, service, credentials } = await fixture(t);
  assert.equal((await routes({ ...request, csrfVerified: false })).status, 403);
  assert.equal((await routes({ ...request, url: '/register' })).status, 404);
  assert.equal((await routes({ ...request, url: '/auth/login/id' })).status, 404);
  assert.equal((await routes({ ...request, method: 'GET' })).status, 405);
  assert.equal((await routes({ ...request, url: '/auth/sessions/id', method: 'GET' })).status, 405);
  assert.equal((await routes({ ...request, url: '/auth/sessions/%XX', method: 'DELETE' })).status, 400);
  for (const body of [null, [], 'text', {}, undefined]) assert.equal((await routes({ ...request, body })).status, 400);
  assert.equal((await routes({ ...request, body: { ...input, password: 'wrong' } })).status, 401);
  assert.equal((await routes({ ...request, url: '/auth/sessions', method: 'GET' })).status, 401);
  const fail: SessionTransaction = {
    run: async () => {
      throw new Error('database unavailable');
    },
  };
  const broken = createSessionRoutes(new SessionService(fail, { verify: async () => 'alice' }, tokens, clock));
  await assert.rejects(broken(request), /database unavailable/);
  const badCredentials = createSessionRoutes(
    new SessionService(
      store,
      {
        verify: async () => {
          throw new Error('account service unavailable');
        },
      },
      tokens,
      clock,
    ),
  );
  await assert.rejects(badCredentials(request), /account service unavailable/);
  const grant = await service.login(input);
  const brokenAuthentication = withSessionAuthentication(
    new SessionService(fail, credentials, tokens, clock),
    async () => ({ status: 200, body: null }),
  );
  await assert.rejects(
    brokenAuthentication({ method: 'GET', url: '/anything', accessToken: grant.accessToken }),
    /database unavailable/,
  );
  const invalidCodec = {
    issue: tokens.issue.bind(tokens),
    verify: async () => {
      throw new SessionError('INVALID_INPUT', 'codec configuration');
    },
  };
  await assert.rejects(
    withSessionAuthentication(new SessionService(store, credentials, invalidCodec, clock), async () => ({
      status: 200,
      body: null,
    }))({ method: 'GET', url: '/', accessToken: grant.accessToken }),
    /codec configuration/,
  );
});

test('production clock and cryptographic runtime round trip with a copied signing key', async (t) => {
  const { store, credentials } = await fixture(t);
  const key = randomBytes(32);
  const tokens = new JoseAccessTokens(key, 'sapientum', 'sapientum-api');
  key.fill(0);
  const service = new SessionService(store, credentials, tokens, secureSessionRuntime);
  const grant = await service.login(input);
  assert.equal((await service.authenticate(grant.accessToken)).userId, 'alice');
  const current = (await service.list(grant.accessToken))[0]!;
  assert.equal(Date.parse(current.expiresAt) - Date.parse(current.createdAt), 30 * 86400 * 1000);
  assert.equal(Date.parse(grant.expiresAt) - Date.parse(current.createdAt), 900000);
});

test('active sessions and refresh history have transactional upper bounds', async (t) => {
  const { store, credentials, tokens, clock, service, second } = await fixture(t);
  const limited = new SessionService(store, credentials, tokens, clock, DEFAULT_SESSION_POLICY, {
    ...DEFAULT_SESSION_LIMITS,
    maxActive: 2,
    maxRefresh: 2,
  });
  const one = await limited.login(input);
  const results = await Promise.allSettled([limited.login(input), limited.login(input)]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(results.filter((r) => r.status === 'rejected' && r.reason.code === 'SESSION_LIMIT').length, 1);
  const routes = createSessionRoutes(limited);
  assert.equal((await routes(request)).status, 429);
  const rotated = await limited.refresh(one.refreshToken);
  await assert.rejects(limited.refresh(rotated.refreshToken), denied);
  await assert.rejects(second().authenticate(rotated.accessToken), denied);
  await limited.login(input);
  for (const limits of [
    { ...DEFAULT_SESSION_LIMITS, maxActive: 0 },
    { ...DEFAULT_SESSION_LIMITS, maxActive: 101 },
    { ...DEFAULT_SESSION_LIMITS, maxRefresh: 10001 },
    { ...DEFAULT_SESSION_LIMITS, retentionSeconds: 367 * 86400 },
  ])
    assert.throws(() => new SessionService(store, credentials, tokens, clock, DEFAULT_SESSION_POLICY, limits), invalid);
  assert.ok((await service.list((await service.login({ ...input, login: 'bob' })).accessToken)).length);
});

test('session pages bound history and validate cursors without exposing other accounts', async (t) => {
  const { service, routes } = await fixture(t);
  const current = await service.login(input);
  await service.login({ ...input, login: 'bob' });
  for (let i = 0; i < 21; i++) {
    const old = await service.login(input);
    await service.revoke(current.accessToken, old.sessionId);
  }
  const first = await service.listPublic(current.accessToken, null, null);
  assert.equal(first.items.length, 20);
  assert.ok(first.nextCursor);
  const next = await service.listPublic(current.accessToken, '20', first.nextCursor);
  assert.equal(next.items.length, 2);
  assert.equal(next.nextCursor, null);
  assert.equal(new Set([...first.items, ...next.items].map((s) => s.id)).size, 22);
  for (const limit of ['0', '-1', '101', 'x', '', '1.5']) {
    assert.equal(
      (
        await routes({
          ...request,
          method: 'GET',
          url: '/auth/sessions?limit=' + limit,
          accessToken: current.accessToken,
        })
      ).status,
      400,
    );
  }
  await assert.rejects(service.listPublic(current.accessToken, '100', ' '), invalid);
  assert.equal((await service.listPublic(current.accessToken, '100', 'zzzz')).items.length, 0);
});

test('cleanup removes only old ended sessions in bounded batches and retains replay detection for live families', async (t) => {
  const { service, tick, database } = await fixture(t, {
    accessSeconds: 900,
    idleSeconds: 30 * 86400,
    absoluteSeconds: 60 * 86400,
  });
  const revoked = await service.login(input);
  await service.revoke(revoked.accessToken, revoked.sessionId);
  const expired = await service.login(input);
  await database.transaction((sql) =>
    sql.query('UPDATE auth_sessions SET idle_expires_at=$1 WHERE id=$2', ['2026-11-10T12:00:00Z', expired.sessionId]),
  );
  const live = await service.login(input);
  const rotated = await service.refresh(live.refreshToken);
  tick(15 * 86400);
  const fresh = await service.refresh(rotated.refreshToken);
  assert.equal(await service.purgeEnded(1), 1);
  assert.equal(await service.purgeEnded(), 1);
  assert.equal(await service.purgeEnded(), 0);
  for (const batch of [0, 1.5, 1001]) assert.throws(() => service.purgeEnded(batch), invalid);
  await database.transaction(async (sql) => {
    assert.equal(
      (await sql.query('SELECT count(*) FROM auth_refresh_tokens WHERE session_id=$1', [live.sessionId])).rows[0].count,
      '3',
    );
  });
  await assert.rejects(service.refresh(live.refreshToken), denied);
  await assert.rejects(service.authenticate(fresh.accessToken), denied);
});

test('SQL-bound account checks work with one connection and pool acquisition has a deadline', async (t) => {
  const { open, credentials, tokens, clock } = await fixture(t);
  const database = open({ max: 1, connectionTimeoutMillis: 500 });
  await database.migrate("CREATE TABLE account_flags(id TEXT PRIMARY KEY); INSERT INTO account_flags VALUES('alice')");
  const accounts = (sql: import('../src/infrastructure/postgres.js').SqlClient) => ({
    isEnabled: async (id: string) => (await sql.query('SELECT 1 FROM account_flags WHERE id=$1', [id])).rowCount === 1,
  });
  const service = new SessionService(new PostgresSessionStore(database, accounts), credentials, tokens, clock);
  const grant = await service.login(input);
  assert.equal((await Promise.all(Array.from({ length: 8 }, () => service.authenticate(grant.accessToken)))).length, 8);
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const holding = database.transaction(async (sql) => {
    await sql.query('SELECT 1');
    entered();
    await gate;
  });
  await ready;
  try {
    await assert.rejects(service.authenticate(grant.accessToken), /timeout/i);
  } finally {
    release();
    await holding;
  }
  assert.equal((await service.authenticate(grant.accessToken)).userId, 'alice');
});

test('refresh racing ended-session deletion returns a denial rather than a missing-row failure', async (t) => {
  const { database, open, service, clock, accounts, credentials, tokens } = await fixture(t);
  const grant = await service.login(input);
  const label = 'cleanup-' + randomUUID();
  await service.revoke(grant.accessToken, grant.sessionId);
  const other = open({ application_name: label });
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const cleanup = database.transaction(async (sql) => {
    await sql.query('SELECT id FROM auth_sessions WHERE id=$1 FOR UPDATE', [grant.sessionId]);
    entered();
    await gate;
    await sql.query('DELETE FROM auth_refresh_tokens WHERE session_id=$1', [grant.sessionId]);
    await sql.query('DELETE FROM auth_sessions WHERE id=$1', [grant.sessionId]);
  });
  await ready;
  const lookup = new SessionService(new PostgresSessionStore(other, accounts), credentials, tokens, clock)
    .refresh(grant.refreshToken)
    .then(
      () => null,
      (error: unknown) => error,
    );
  try {
    let waiting = false;
    for (let i = 0; i < 100; i++) {
      waiting = await database.transaction(
        async (sql) =>
          (
            await sql.query(
              "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock') AS waiting",
              [label],
            )
          ).rows[0].waiting,
      );
      if (waiting) break;
      await delay(10);
    }
    assert.equal(waiting, true);
  } finally {
    release();
    await cleanup;
  }
  assert.ok(denied(await lookup));
});

function pausedAfterTouch(store: SessionTransaction) {
  let touched!: () => void, release!: () => void;
  const inside = new Promise<void>((resolve) => {
    touched = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const transaction: SessionTransaction = {
    run: (operation) =>
      store.run((context) =>
        operation({
          ...context,
          sessions: Object.assign(Object.create(context.sessions), {
            touch: async (...args: Parameters<typeof context.sessions.touch>) => {
              await context.sessions.touch(...args);
              touched();
              await gate;
            },
          }),
        }),
      ),
  };
  return { transaction, inside, release };
}

async function lockState(
  database: import('../src/infrastructure/postgres.js').PostgresDatabase,
  label: string,
  operation: Promise<unknown>,
) {
  let settled = false;
  operation.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  for (let i = 0; i < 100; i++) {
    if (settled) return 'settled';
    const { rows } = await database.transaction((sql) =>
      sql.query<{ wait_event: string }>(
        "SELECT wait_event FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock'",
        [label],
      ),
    );
    if (rows[0]) return rows[0].wait_event;
    await delay(10);
  }
  return 'pending';
}

async function extensionDelayedPastIdleDeadline(
  t: TestContext,
  extend: (service: SessionService, grant: SessionGrant) => Promise<unknown>,
) {
  const policy = { accessSeconds: 10, idleSeconds: 10, absoluteSeconds: 100 };
  const { database, open, store, accounts, credentials, tokens, clock, tick } = await fixture(t, policy);
  const limits = { ...DEFAULT_SESSION_LIMITS, maxActive: 1 };
  const grant = await new SessionService(store, credentials, tokens, clock, policy, limits).login(input);
  tick(9);
  const paused = pausedAfterTouch(store);
  const extension = extend(new SessionService(paused.transaction, credentials, tokens, clock, policy, limits), grant);
  let state = 'not started';
  let outcome: Promise<string> | undefined;
  try {
    await Promise.race([paused.inside, extension]);
    tick(2);
    const label = 'login-' + randomUUID();
    outcome = new SessionService(
      new PostgresSessionStore(open({ application_name: label }), accounts),
      credentials,
      tokens,
      clock,
      policy,
      limits,
    )
      .login(input)
      .then(
        () => 'created',
        (error: SessionError) => error.code,
      );
    state = await lockState(database, label, outcome);
  } finally {
    paused.release();
  }
  await extension;
  assert.equal(await outcome, 'SESSION_LIMIT', 'a new login must count the session extended before its deadline');
  assert.equal(state, 'advisory', 'the new login must wait for the account lock of the extension');
  assert.equal(await store.run(({ sessions }) => sessions.countActive('alice', clock.now().toISOString())), 1);
}

test('refresh delayed past the idle deadline cannot let a new login exceed the active session limit', async (t) => {
  await extensionDelayedPastIdleDeadline(t, (service, grant) => service.refresh(grant.refreshToken));
});

test('request authentication delayed past the idle deadline cannot let a new login exceed the active session limit', async (t) => {
  await extensionDelayedPastIdleDeadline(t, (service, grant) => service.authenticate(grant.accessToken));
});

test('login waits for a session listing that is already extending the session', async (t) => {
  await extensionDelayedPastIdleDeadline(t, (service, grant) => service.list(grant.accessToken));
});

test('sessions of one account are checked, listed and refreshed in parallel without waiting for each other', async (t) => {
  const { database, open, store, accounts, service, credentials, tokens, clock } = await fixture(t);
  const phone = await service.login(input);
  const desktop = await service.login(input);
  const paused = pausedAfterTouch(store);
  const holding = new SessionService(paused.transaction, credentials, tokens, clock).authenticate(phone.accessToken);
  const label = 'parallel-' + randomUUID();
  const other = new SessionService(
    new PostgresSessionStore(open({ application_name: label }), accounts),
    credentials,
    tokens,
    clock,
  );
  try {
    await Promise.race([paused.inside, holding]);
    const check = other.authenticate(desktop.accessToken);
    assert.equal(await lockState(database, label, check), 'settled');
    assert.equal((await check).sessionId, desktop.sessionId);
    const listing = other.list(desktop.accessToken);
    assert.equal(await lockState(database, label, listing), 'settled');
    assert.equal((await listing).length, 2);
    const refresh = other.refresh(desktop.refreshToken);
    assert.equal(await lockState(database, label, refresh), 'settled');
    assert.equal((await refresh).sessionId, desktop.sessionId);
  } finally {
    paused.release();
  }
  assert.equal((await holding).sessionId, phone.sessionId);
});

test('two devices revoking each other queue on the exclusive account lock instead of deadlocking', async (t) => {
  const { database, open, store, accounts, service, credentials, tokens, clock } = await fixture(t);
  const phone = await service.login(input);
  const desktop = await service.login(input);
  const paused = pausedAfterTouch(store);
  const first = new SessionService(paused.transaction, credentials, tokens, clock).revoke(
    phone.accessToken,
    desktop.sessionId,
  );
  const label = 'revoke-' + randomUUID();
  let state = 'not started';
  let second: Promise<string> | undefined;
  try {
    await Promise.race([paused.inside, first]);
    second = new SessionService(
      new PostgresSessionStore(open({ application_name: label }), accounts),
      credentials,
      tokens,
      clock,
    )
      .revoke(desktop.accessToken, phone.sessionId)
      .then(
        () => 'revoked',
        (error: SessionError) => error.code,
      );
    state = await lockState(database, label, second);
  } finally {
    paused.release();
  }
  const results = [await first.catch((error: { code?: string }) => error.code), await second, state];
  assert.deepEqual(results, [false, 'UNAUTHENTICATED', 'advisory']);
  assert.equal((await service.authenticate(phone.accessToken)).sessionId, phone.sessionId);
});

test('refresh whose token row disappears after the owner lookup is denied', async (t) => {
  const { database, store, service, credentials, tokens, clock } = await fixture(t);
  const grant = await service.login(input);
  const vanishing: SessionTransaction = {
    run: (operation) =>
      store.run((context) =>
        operation({
          ...context,
          sessions: Object.assign(Object.create(context.sessions), {
            refreshOwner: async (digest: string) => {
              const owner = await context.sessions.refreshOwner(digest);
              await database.transaction((sql) =>
                sql.query('DELETE FROM auth_refresh_tokens WHERE digest=$1', [digest]),
              );
              return owner;
            },
          }),
        }),
      ),
  };
  await assert.rejects(new SessionService(vanishing, credentials, tokens, clock).refresh(grant.refreshToken), denied);
});
