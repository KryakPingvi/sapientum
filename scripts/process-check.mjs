import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { createServer, request as httpRequest } from 'node:http';
import { serviceEnv } from './stand/service-env.mjs';

const env = {
  ...process.env,
  DEMO_SERVICE_KEY: randomBytes(32).toString('hex'),
  DEMO_JWT_KEY_BASE64: randomBytes(32).toString('base64'),
  DEMO_SHEET_KEY_BASE64: randomBytes(32).toString('base64'),
  DEMO_INTAKE_SERVICE_KEY: randomBytes(32).toString('hex'),
  DEMO_POOL_MAX: '1',
  DEMO_CHECK_RUN: `check-run-${randomBytes(4).toString('hex')}`,
};
const identityUrl = 'http://127.0.0.1:3001/internal/account';
const tournamentDatabase = 'postgres://postgres:postgres@127.0.0.1:15435/sapientum_tournament';
const origins = ['http://127.0.0.1:3000', 'http://127.0.0.1:3002'];
const intakeOrigins = ['http://127.0.0.1:3003', 'http://127.0.0.1:3004'];
const intakeDatabase = 'postgres://postgres:postgres@127.0.0.1:15436/sapientum_intake';
const tournamentReplicas = [];
const intakes = [];
const contexts = [];
const children = [];
const stand = { auth: null, adminToken: '', sessionId: '' };

function start(role, port, overrides = {}) {
  const child = spawn(process.execPath, ['scripts/dev-service.mjs', role], {
    env: { ...serviceEnv(role, env, env), ...overrides, DEMO_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (data) => {
    output += data;
  });
  child.stderr.on('data', (data) => {
    output += data;
  });
  children.push(child);
  child.on('error', (error) => console.error(error.message));
  return { child, output: () => output };
}

async function stop(child) {
  if (child.exitCode !== null || child.signalCode) return;
  const ended = new Promise((resolve) => child.once('exit', resolve));
  child.kill();
  await ended;
}

async function ready(instance, url, options, accept = (response) => response.ok) {
  for (let i = 0; i < 300; i++) {
    if (instance.child.exitCode !== null) throw new Error(instance.output());
    const response = await fetch(url, { ...options, signal: AbortSignal.timeout(500) }).catch(() => null);
    if (response && accept(response)) return;
    await delay(100);
  }
  throw new Error('Process not ready: ' + instance.output());
}

const identityProbe = {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Service-Key': env.DEMO_SERVICE_KEY },
  body: JSON.stringify({ id: 'organizer' }),
};

async function startIdentity(overrides) {
  stand.auth = start('auth', 3001, overrides);
  await ready(stand.auth, identityUrl, identityProbe);
}

async function call(index, path, method = 'GET', body, token = '') {
  const origin = origins[index];
  const response = await fetch(origin + path, {
    method,
    headers: {
      Origin: origin,
      'X-CSRF-Token': contexts[index]?.csrf ?? '',
      'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(10000),
  });
  return { status: response.status, body: response.status === 204 ? null : await response.json() };
}

const newTeam = () => ({ name: `Process ${randomUUID()}`, organization: 'Check', leaderName: 'Check' });

async function withTournamentClient(operation) {
  const client = new pg.Client({ connectionString: tournamentDatabase });
  await client.connect();
  try {
    return await operation(client);
  } finally {
    await client.end();
  }
}

const DEMO_TOURNAMENTS = ['demo', 'game'];
const OWN_NAMES = ['Process %', 'Load %', 'Ёжики %'];
let demoRowsBefore = null;

async function demoRows(client) {
  const { rows } = await client.query(
    `SELECT 'teams' AS kind, id FROM teams WHERE tournament_id = ANY($1::text[])
     UNION ALL SELECT 'activities', id FROM activities WHERE tournament_id = ANY($1::text[])`,
    [DEMO_TOURNAMENTS],
  );
  return rows;
}

async function removeOwnDemoRows() {
  if (!demoRowsBefore) return;
  const known = demoRowsBefore.map((row) => row.id);
  await withTournamentClient(async (client) => {
    const own = (table) =>
      `SELECT id FROM ${table} WHERE tournament_id = ANY($1::text[]) AND name LIKE ANY($2::text[]) AND NOT (id = ANY($3::text[]))`;
    const params = [DEMO_TOURNAMENTS, OWN_NAMES, known];
    await client.query('BEGIN');
    await client.query(`DELETE FROM team_blocks WHERE team_id IN (${own('teams')})`, params);
    await client.query(`DELETE FROM teams WHERE id IN (${own('teams')})`, params);
    await client.query(`DELETE FROM activity_journal WHERE activity_id IN (${own('activities')})`, params);
    await client.query(`DELETE FROM activity_tasks WHERE activity_id IN (${own('activities')})`, params);
    await client.query(`DELETE FROM activities WHERE id IN (${own('activities')})`, params);
    await client.query('COMMIT');
  });
}

async function checkLeavesDemoTournamentsAsTheyWere() {
  await removeOwnDemoRows();
  const after = await withTournamentClient(demoRows);
  const count = (rows) => ({
    teams: rows.filter((row) => row.kind === 'teams').length,
    activities: rows.filter((row) => row.kind === 'activities').length,
  });
  console.log(`demo and game rows ${JSON.stringify({ before: count(demoRowsBefore), after: count(after) })}`);
  assert.deepEqual(count(after), count(demoRowsBefore));
}

async function standStarts() {
  await startIdentity();
  for (let i = 0; i < origins.length; i++) await restartTournament(i);
  await Promise.all([startIntake(0), startIntake(1)]);
  assert.deepEqual(contexts[0].intakeUrls, intakeOrigins);
  demoRowsBefore = await withTournamentClient(demoRows);
}

async function identityRequiresServiceKey() {
  assert.equal((await fetch(identityUrl, { method: 'POST' })).status, 403);
  assert.equal(
    (await fetch(identityUrl, { ...identityProbe, headers: { 'X-Service-Key': 'x'.repeat(64) } })).status,
    403,
  );
}

async function organizerSignsIn() {
  const login = await call(0, '/auth/login', 'POST', {
    login: 'organizer',
    password: 'demo12345',
    deviceLabel: 'Process check',
  });
  assert.equal(login.status, 200);
  stand.adminToken = login.body.accessToken;
  stand.sessionId = login.body.sessionId;
  const previous = (await call(0, '/auth/sessions?limit=100', 'GET', undefined, stand.adminToken)).body.items;
  for (const session of previous)
    if (session.state === 'active' && session.deviceLabel === 'Load check')
      await call(0, '/auth/sessions/' + session.id, 'DELETE', undefined, stand.adminToken);
  const { body } = await call(1, '/tournaments/demo');
  if (body.status === 'registration-opened') return;
  const opened = await call(
    1,
    '/tournaments/demo/status',
    'POST',
    { status: 'registration-opened', expectedVersion: body.version },
    stand.adminToken,
  );
  assert.equal(
    opened.status,
    200,
    `Demo tournament is ${body.status}; reset it: docker compose -p sapientum-demo -f infra/compose.dev.yaml down -v`,
  );
}

async function restore(attempt) {
  let last = null;
  for (let i = 0; i < 10; i++) {
    last = await attempt().catch((error) => ({ status: error.message }));
    if (last.status === 200) return last;
    await delay(500);
  }
  return last;
}

function reopenDemoRegistration() {
  return restore(async () => {
    const { body } = await call(0, '/tournaments/demo');
    if (body.status === 'registration-opened') return { status: 200 };
    return call(
      0,
      '/tournaments/demo/status',
      'POST',
      { status: 'registration-opened', expectedVersion: body.version },
      stand.adminToken,
    );
  });
}

async function closedRegistrationRejectsApplicationsOnEveryReplica() {
  const move = (replica, status, expectedVersion) =>
    call(replica, '/tournaments/demo/status', 'POST', { status, expectedVersion }, stand.adminToken);
  const seen = (await call(0, '/tournaments/demo')).body.version;
  const closed = await move(1, 'registration-closed', seen);
  assert.equal(closed.status, 200);
  let reopened = null;
  try {
    const repeated = await move(0, 'registration-closed', seen);
    assert.equal(repeated.status, 409);
    assert.equal(repeated.body.code, 'VERSION_CONFLICT');
    for (const replica of [0, 1]) {
      const rejected = await call(replica, '/tournaments/demo/teams', 'POST', newTeam(), stand.adminToken);
      assert.equal(rejected.status, 409);
      assert.equal(rejected.body.code, 'REGISTRATION_CLOSED');
    }
    assert.equal((await call(1, '/tournaments/demo')).body.status, 'registration-closed');
  } finally {
    reopened = await reopenDemoRegistration();
  }
  assert.equal(reopened.status, 200, 'registration must be reopened');
}

async function blockOnOneReplicaIsVisibleOnTheOther() {
  const token = stand.adminToken;
  const created = await call(0, '/tournaments/demo/teams', 'POST', newTeam(), token);
  assert.equal(created.status, 201);
  const path = `/tournaments/demo/teams/${created.body.id}`;
  assert.equal((await call(0, path + '/confirm', 'POST', {}, token)).status, 200);
  const listed = async (replica) => {
    let after = '';
    for (;;) {
      const page = (await call(replica, '/tournaments/demo/teams?status=confirmed&limit=100' + after)).body;
      const team = page.items.find((item) => item.id === created.body.id);
      if (team || !page.nextCursor) return team;
      after = '&after=' + encodeURIComponent(page.nextCursor);
    }
  };
  const blocked = await call(1, path + '/block', 'POST', { reason: 'gadget' }, token);
  assert.equal(blocked.status, 200);
  let unblocked = null;
  try {
    assert.equal(blocked.body.block.reason, 'gadget');
    assert.equal((await call(0, path + '/block', 'POST', { reason: 'violation' }, token)).body.code, 'ALREADY_BLOCKED');
    const publicTeam = await listed(0);
    assert.equal(publicTeam.blocked, true);
    assert.equal(JSON.stringify(publicTeam).includes('gadget'), false);
    const reasons = async (replica) => {
      let after = '';
      for (;;) {
        const page = (await call(replica, '/tournaments/demo/teams/blocks?limit=100' + after, 'GET', undefined, token))
          .body;
        const entry = page.items.find((item) => item.teamId === created.body.id);
        if (entry || !page.nextCursor) return entry;
        after = '&after=' + encodeURIComponent(page.nextCursor);
      }
    };
    assert.equal((await reasons(1)).reason, 'gadget');
    assert.equal((await call(1, '/tournaments/demo/teams/blocks')).status, 401);
  } finally {
    unblocked = await restore(async () => {
      const result = await call(0, path + '/unblock', 'POST', {}, token);
      return result.body?.code === 'NOT_BLOCKED' ? { status: 200 } : result;
    });
  }
  assert.equal(unblocked.status, 200, 'the team must be unblocked');
  assert.equal((await listed(1)).blocked, false);
}

async function withSignedIn(logins, operation) {
  const sessions = [];
  const closed = [];
  let result;
  try {
    for (const login of logins) {
      const signedIn = await call(0, '/auth/login', 'POST', {
        login,
        password: 'demo12345',
        deviceLabel: 'Process check',
      });
      assert.equal(signedIn.status, 200);
      sessions.push(signedIn.body);
    }
    result = await operation(...sessions.map((session) => session.accessToken));
  } finally {
    for (const { sessionId, accessToken } of sessions) {
      const logout = await call(0, `/auth/sessions/${sessionId}`, 'DELETE', undefined, accessToken).catch(() => null);
      closed.push(logout?.status);
    }
  }
  assert.deepEqual(
    closed,
    sessions.map(() => 204),
  );
  return result;
}

async function activityFromOneReplicaIsVisibleOnTheOther(author, leader) {
  const name = `Process ${randomUUID()}`;
  const created = await call(0, '/tournaments/demo/activities', 'POST', { name, type: 'domino' }, stand.adminToken);
  assert.equal(created.status, 201);
  const path = `/tournaments/demo/activities/${created.body.id}`;
  const publicView = await call(1, path);
  const { taskCodes, ...publicCard } = publicView.body;
  assert.deepEqual(publicCard, {
    id: created.body.id,
    name,
    type: 'domino',
    status: 'draft',
    blankCodes: ['attempt-1', 'attempt-2'],
  });
  assert.deepEqual([taskCodes.length, taskCodes[0], taskCodes.at(-1)], [28, '0-0', '1-0']);
  const cells = await call(1, path + '/tasks', 'GET', undefined, author);
  assert.equal(cells.status, 200);
  assert.equal(cells.body.tasks.length, 28);
  for (const [index, task] of cells.body.tasks.entries()) {
    const written = await call(
      index % 2,
      `${path}/tasks/${task.code}`,
      'PUT',
      {
        statement: `Задача ${task.code}`,
        answer: task.code,
        expectedVersion: task.version,
      },
      author,
    );
    assert.equal(written.status, 200);
  }
  const stale = await call(0, path + '/tasks/0-0', 'PUT', { statement: 'x', answer: 'x', expectedVersion: 1 }, author);
  assert.equal(stale.body.code, 'VERSION_CONFLICT');
  const filled = await call(0, path + '/tasks', 'GET', undefined, author);
  assert.ok(filled.body.tasks.every((task) => task.statement === `Задача ${task.code}`));
  assert.equal((await call(1, path + '/tasks', 'GET', undefined, leader)).status, 403);
  assert.equal((await call(1, path + '/status', 'POST', { status: 'planned' }, author)).status, 200);
  const frozen = await call(0, path + '/tasks/0-0', 'PUT', { statement: 'x', answer: 'x', expectedVersion: 2 }, author);
  assert.equal(frozen.body.code, 'NOT_DRAFT');
  assert.notEqual((await call(0, '/tournaments/demo')).body.status, 'started');
  const launch = await call(0, path + '/status', 'POST', { status: 'running' }, stand.adminToken);
  assert.equal(launch.status, 409);
  assert.equal(launch.body.code, 'TOURNAMENT_NOT_STARTED');
  const journal = await call(0, path + '/journal', 'GET', undefined, author);
  assert.deepEqual(
    journal.body.items.map(({ from, to, actorId }) => [from, to, actorId]),
    [['draft', 'planned', 'author']],
  );
  assert.equal((await call(1, path)).body.status, 'planned');
}

const GAME = '/tournaments/check-game';
const GAME_TEAMS = ['check-game-team-1', 'check-game-team-2', 'check-game-team-3'];
const BONUS_TASKS = [3, 4, 5].flatMap((cost) => Array.from({ length: 8 }, (_, index) => `${cost}-${index + 1}`));
const BONUS_BLANKS = [
  ['+2', 6],
  ['+3', 4],
  ['+4', 2],
  ['x2', 6],
  ['x3', 4],
  ['x4', 2],
].flatMap(([bonus, count]) => Array.from({ length: count }, (_, index) => `${bonus}/${index + 1}`));

function jpeg(size) {
  const bytes = randomBytes(size);
  bytes.set([0xff, 0xd8, 0xff], 0);
  return bytes;
}

async function startIntake(index, maxUploads = 8, overrides = {}) {
  intakes[index] = start('intake', 3003 + index, {
    DEMO_POOL_MAX: '10',
    DEMO_INTAKE_MAX_UPLOADS: String(maxUploads),
    ...overrides,
  });
  intakes[index].maxUploads = maxUploads;
  await ready(intakes[index], intakeOrigins[index] + '/photos/probe', undefined, () => true);
}

async function restartTournament(index) {
  tournamentReplicas[index] = start('tournament', index === 0 ? 3000 : 3002);
  await ready(tournamentReplicas[index], origins[index] + '/dev/context');
  contexts[index] = (await call(index, '/dev/context')).body;
}

async function runningGameActivity(author, bonuses = null, game = GAME) {
  const created = await call(
    0,
    `${game}/activities`,
    'POST',
    { name: `Process ${randomUUID()}`, type: 'bonuses' },
    stand.adminToken,
  );
  assert.equal(created.status, 201);
  const path = `${game}/activities/${created.body.id}`;
  const cells = await call(1, path + '/tasks', 'GET', undefined, author);
  for (const task of cells.body.tasks) {
    const written = await call(
      0,
      `${path}/tasks/${task.code}`,
      'PUT',
      { statement: `Задача ${task.code}`, answer: task.code, expectedVersion: task.version },
      author,
    );
    assert.equal(written.status, 200);
  }
  if (bonuses) assert.equal((await call(1, path + '/bonuses', 'PUT', { bonuses }, author)).status, 200);
  assert.equal((await call(1, path + '/status', 'POST', { status: 'planned' }, author)).status, 200);
  assert.equal((await call(0, path + '/status', 'POST', { status: 'running' }, stand.adminToken)).status, 200);
  return created.body.id;
}

async function reserve(replica, token, activityId, teamId, n, game = GAME) {
  const granted = await call(
    replica,
    `${game}/activities/${activityId}/sheets`,
    'POST',
    { teamId, taskCode: BONUS_TASKS[n], blankCode: BONUS_BLANKS[n] },
    token,
  );
  assert.equal(granted.status, 201, JSON.stringify(granted.body));
  return granted.body;
}

async function upload(copy, granted, body, page = origins[0]) {
  const response = await fetch(`${intakeOrigins[copy]}/sheets/${encodeURIComponent(granted.sheet.id)}/photo`, {
    method: 'PUT',
    headers: { Origin: page, Authorization: 'Bearer ' + granted.ticket, 'Content-Type': 'image/jpeg' },
    body,
    signal: AbortSignal.timeout(10000),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

async function sheetState(replica, token, sheetId, until, timeoutMs = 30000, game = GAME) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const mine = await call(replica, `${game}/sheets/mine?limit=100`, 'GET', undefined, token);
    const sheet = mine.body.items.find((item) => item.id === sheetId);
    if (until(sheet) || Date.now() > deadline) return sheet;
    await delay(200);
  }
}

async function intakeRows(query, values) {
  const client = new pg.Client({ connectionString: intakeDatabase });
  await client.connect();
  try {
    return (await client.query(query, values)).rows;
  } finally {
    await client.end();
  }
}

async function cardFor(replica, jury, filter, sheetId, game = GAME) {
  let next = await call(replica, `${game}/reviews/next`, 'POST', filter, jury);
  for (let i = 0; i < 5 && next.body.card && next.body.card.sheetId !== sheetId; i++) {
    const revoked = await call(
      0,
      `${game}/reviews/${next.body.card.sheetId}/revoke`,
      'POST',
      { reviewerId: 'jury' },
      stand.adminToken,
    );
    assert.equal(revoked.status, 200);
    next = await call(replica, `${game}/reviews/next`, 'POST', filter, jury);
  }
  assert.equal(next.body.card?.sheetId, sheetId, JSON.stringify(next.body));
  return next.body.card;
}

async function judge(replica, jury, filter, card, verdict, game = GAME) {
  const judged = await call(replica, `${game}/reviews/${card.sheetId}/verdict`, 'POST', { ...filter, verdict }, jury);
  assert.equal(judged.status, 200, JSON.stringify(judged.body));
  const { rows } = await withTournamentClient((client) =>
    client.query('SELECT verdict FROM review_items WHERE sheet_id = $1', [card.sheetId]),
  );
  assert.deepEqual(rows, [{ verdict }]);
}

async function sheetTravelsAcrossReplicasAndIntakeCopies(rep, jury, author) {
  stand.gameActivity = await runningGameActivity(author);
  const granted = await reserve(0, rep, stand.gameActivity, GAME_TEAMS[0], 0);
  const photo = jpeg(64 * 1024);
  const uploaded = await upload(1, granted, photo);
  assert.equal(uploaded.status, 201);
  const submitted = await sheetState(1, rep, granted.sheet.id, (sheet) => sheet.state !== 'awaiting-photo');
  assert.equal(submitted.state, 'submitted');
  const filter = { activityId: stand.gameActivity, teamIds: [GAME_TEAMS[0]], taskCodes: [granted.sheet.taskCode] };
  const card = await cardFor(1, jury, filter, granted.sheet.id);
  assert.ok(card.photoUrl.startsWith('/photos/'), card.photoUrl);
  for (const origin of intakeOrigins) {
    const read = await fetch(origin + card.photoUrl);
    assert.equal(read.status, 200);
    assert.deepEqual(Buffer.from(await read.arrayBuffer()), photo);
  }
  await judge(1, jury, filter, card, 'correct');
}

async function pointsReachTheTableAndTheRatingAfterFinish(rep, jury, author) {
  const bonuses = [
    { operation: 'add', value: 2, count: 6 },
    { operation: 'add', value: 3, count: 4 },
    { operation: 'add', value: 4, count: 2 },
    { operation: 'multiply', value: 2, count: 6 },
    { operation: 'multiply', value: 3, count: 4 },
    { operation: 'multiply', value: 4, count: 3 },
  ];
  const activityId = await runningGameActivity(author, bonuses);
  const sheets = `${GAME}/activities/${activityId}/sheets`;
  const first = await reserve(0, rep, activityId, GAME_TEAMS[0], 0);
  const second = await reserve(1, rep, activityId, GAME_TEAMS[1], 6);
  const extra = await call(0, sheets, 'POST', { teamId: GAME_TEAMS[0], taskCode: '3-2', blankCode: 'x4/3' }, rep);
  assert.equal(extra.status, 201, JSON.stringify(extra.body));
  const late = await reserve(1, rep, activityId, GAME_TEAMS[2], 12);
  for (const [copy, granted] of [
    [0, first],
    [1, second],
    [0, extra.body],
  ]) {
    assert.equal((await upload(copy, granted, jpeg(4096))).status, 201);
    assert.equal(
      (await sheetState(copy, rep, granted.sheet.id, (sheet) => sheet.state !== 'awaiting-photo')).state,
      'submitted',
    );
  }
  const table = async (replica) => {
    const page = await call(replica, `${GAME}/activities/${activityId}/results`);
    assert.equal(page.status, 200, JSON.stringify(page.body));
    return page.body;
  };
  for (const [replica, granted, verdict, points] of [
    [0, first, 'correct', 5],
    [1, second, 'correct', 6],
    [1, extra.body, 'wrong', 5],
  ]) {
    await Promise.all([table(0), table(1)]);
    const filter = { activityId, teamIds: [granted.sheet.teamId], taskCodes: [granted.sheet.taskCode] };
    const card = await cardFor(replica, jury, filter, granted.sheet.id);
    if (granted === first) {
      const bonuses = `${GAME}/results/sheets/${first.sheet.id}/bonuses`;
      const balance = await call(1 - replica, bonuses, 'GET', undefined, jury);
      assert.equal(balance.status, 200, JSON.stringify(balance.body));
      assert.deepEqual(
        balance.body.filter(({ bonus }) => ['+2', 'x4'].includes(bonus)).map(({ bonus, text }) => bonus + ' ' + text),
        ['+2 5 из 6', 'x4 2 из 3'],
      );
      assert.equal((await call(0, bonuses)).status, 401);
    }
    await judge(replica, jury, filter, card, verdict);
    for (const shown of await Promise.all([table(0), table(1)])) {
      const team = shown.items.find((item) => item.teamId === granted.sheet.teamId);
      assert.equal(team.points, points);
      assert.ok(team.tasks.some((task) => task.taskCode === granted.sheet.taskCode));
    }
  }
  const running = await table(1);
  assert.deepEqual(
    running.items.map(({ teamId, points, place }) => ({ teamId, points, place })),
    [
      { teamId: GAME_TEAMS[1], points: 6, place: 1 },
      { teamId: GAME_TEAMS[0], points: 5, place: 2 },
      { teamId: GAME_TEAMS[2], points: 0, place: 3 },
    ],
  );
  assert.equal(JSON.stringify(running).includes('Задача'), false);
  const finished = await call(
    0,
    `${GAME}/activities/${activityId}/status`,
    'POST',
    { status: 'finished' },
    stand.adminToken,
  );
  assert.equal(finished.status, 200, JSON.stringify(finished.body));
  const refused = await call(1, sheets, 'POST', { teamId: GAME_TEAMS[2], taskCode: '5-1', blankCode: '+2/2' }, rep);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'ACTIVITY_NOT_RUNNING');
  // A photo within the clock probe's round trip can still count. Wait a full probe timeout.
  await delay(1500);
  assert.equal((await upload(1, late, jpeg(4096))).status, 201);
  const rejected = await sheetState(0, rep, late.sheet.id, (sheet) => sheet.state !== 'awaiting-photo');
  assert.deepEqual([rejected.state, rejected.rejectReason], ['rejected', 'activity-finished']);
  const final = await table(0);
  assert.equal(final.status, 'finished');
  assert.ok(
    final.items.every((row) => typeof row.rating === 'number'),
    JSON.stringify(final.items),
  );
  assert.ok(final.items[0].rating > final.items[1].rating);
  const results = await call(1, `${GAME}/results`);
  assert.equal(results.status, 200, JSON.stringify(results.body));
  for (const row of final.items) {
    const standing = results.body.items.find((item) => item.teamId === row.teamId);
    assert.deepEqual(
      standing.activities.find((activity) => activity.activityId === activityId),
      { activityId, rating: row.rating },
    );
  }
}

const RUN = `/tournaments/${env.DEMO_CHECK_RUN}`;
const RUN_TEAMS = [1, 2, 3].map((index) => `${env.DEMO_CHECK_RUN}-team-${index}`);
const runActivity = (type) => `${env.DEMO_CHECK_RUN}-${type}`;
const RUN_CLEANUP = [
  'DELETE FROM review_revocations WHERE sheet_id IN (SELECT sheet_id FROM review_items WHERE tournament_id = $1)',
  'DELETE FROM review_items WHERE tournament_id = $1',
  'DELETE FROM team_scores WHERE tournament_id = $1',
  'DELETE FROM answer_sheets WHERE tournament_id = $1',
  'DELETE FROM activity_tasks WHERE activity_id IN (SELECT id FROM activities WHERE tournament_id = $1)',
  'DELETE FROM activity_journal WHERE activity_id IN (SELECT id FROM activities WHERE tournament_id = $1)',
  'DELETE FROM activities WHERE tournament_id = $1',
  'DELETE FROM team_blocks WHERE team_id IN (SELECT id FROM teams WHERE tournament_id = $1)',
  'DELETE FROM teams WHERE tournament_id = $1',
  'DELETE FROM staff_audit WHERE tournament_id = $1',
  'DELETE FROM staff_members WHERE tournament_id = $1',
  'DELETE FROM tournament_transitions WHERE tournament_id = $1',
  'DELETE FROM tournaments WHERE id = $1',
];

async function removeRunTournament() {
  const sheetIds = await withTournamentClient(async (client) => {
    await client.query('BEGIN');
    try {
      const { rows } = await client.query('SELECT id FROM answer_sheets WHERE tournament_id = $1', [
        env.DEMO_CHECK_RUN,
      ]);
      for (const statement of RUN_CLEANUP) await client.query(statement, [env.DEMO_CHECK_RUN]);
      await client.query('COMMIT');
      await client.query('DELETE FROM results_versions WHERE tournament_id = $1', [env.DEMO_CHECK_RUN]);
      return rows.map((row) => row.id);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  });
  await intakeRows('DELETE FROM intake_outbox WHERE sheet_id = ANY($1::text[])', [sheetIds]);
  await intakeRows('DELETE FROM intake_photos WHERE sheet_id = ANY($1::text[])', [sheetIds]);
}

async function submitRunSheet(rep, replica, activityId, teamId, taskCode, blankCode) {
  const granted = await call(
    replica,
    `${RUN}/activities/${activityId}/sheets`,
    'POST',
    { teamId, taskCode, blankCode },
    rep,
  );
  assert.equal(granted.status, 201, JSON.stringify(granted.body));
  assert.equal((await upload(replica, granted.body, jpeg(2048))).status, 201);
  const until = (sheet) => sheet?.state !== 'awaiting-photo';
  const sheet = await sheetState(1 - replica, rep, granted.body.sheet.id, until, 30000, RUN);
  assert.equal(sheet?.state, 'submitted', JSON.stringify(sheet));
  return granted.body.sheet;
}

async function checkRunSheet(jury, replica, sheet, verdict) {
  const filter = { activityId: sheet.activityId, teamIds: [sheet.teamId], taskCodes: [sheet.taskCode] };
  const card = await cardFor(replica, jury, filter, sheet.id, RUN);
  await judge(replica, jury, filter, card, verdict, RUN);
  return card;
}

async function refusedRunSheet(rep, replica, activityId, teamId, taskCode, blankCode) {
  const refused = await call(
    replica,
    `${RUN}/activities/${activityId}/sheets`,
    'POST',
    { teamId, taskCode, blankCode },
    rep,
  );
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  return refused.body.code === 'RULES_REJECTED' ? refused.body.message : refused.body.code;
}

async function runTable(replica, activityId) {
  const page = await call(replica, `${RUN}/activities/${activityId}/results`);
  assert.equal(page.status, 200, JSON.stringify(page.body));
  return page.body;
}

function teamPoints(table) {
  return Object.fromEntries(
    table.items.map((row) => [
      row.teamId,
      { points: row.points, tasks: Object.fromEntries(row.tasks.map((task) => [task.taskCode, task.points])) },
    ]),
  );
}

async function finishRunActivity(activityId) {
  const finished = await call(
    0,
    `${RUN}/activities/${activityId}/status`,
    'POST',
    { status: 'finished' },
    stand.adminToken,
  );
  assert.equal(finished.status, 200, JSON.stringify(finished.body));
}

async function dominoIsPlayedThroughIntakeAndJury(rep, jury) {
  const activityId = runActivity('domino');
  const [first, second, third] = RUN_TEAMS;
  const play = async (replica, teamId, taskCode, blankCode, verdict) => {
    const sheet = await submitRunSheet(rep, replica, activityId, teamId, taskCode, blankCode);
    const card = await checkRunSheet(jury, 1 - replica, sheet, verdict);
    assert.deepEqual([card.activityType, card.taskCode, card.blankCode], ['domino', taskCode, blankCode]);
  };
  const refused = (replica, teamId, taskCode, blankCode) =>
    refusedRunSheet(rep, replica, activityId, teamId, taskCode, blankCode);
  await play(0, first, '6-5', 'attempt-1', 'wrong');
  assert.equal(await refused(1, first, '6-5', 'attempt-2'), 'consecutive_attempt');
  await play(1, first, '4-2', 'attempt-1', 'correct');
  await play(0, first, '6-5', 'attempt-2', 'correct');
  assert.equal(await refused(1, first, '4-2', 'attempt-2'), 'task_already_solved');
  await play(1, first, '5-0', 'attempt-1', 'wrong');
  await play(0, first, '0-0', 'attempt-1', 'wrong');
  assert.equal(await refused(1, first, '0-0', 'attempt-2'), 'no_attempts_left');
  await play(1, first, '5-0', 'attempt-2', 'wrong');
  assert.equal(await refused(0, first, '5-0', 'attempt-1'), 'BLANK_TAKEN');
  assert.equal(await refused(1, first, '5-0', 'attempt-2'), 'BLANK_TAKEN');
  assert.equal(await refused(0, first, '3-3', 'attempt-2'), 'wrong_attempt_blank');
  await play(0, second, '3-1', 'attempt-1', 'wrong');
  await play(1, second, '5-5', 'attempt-1', 'correct');
  await play(0, second, '3-1', 'attempt-2', 'wrong');
  await play(1, second, '3-0', 'attempt-1', 'correct');
  await play(0, second, '1-0', 'attempt-1', 'correct');
  const running = await runTable(1, activityId);
  assert.equal(running.taskCodes.length, 28);
  assert.deepEqual(running.taskCodes.slice(0, 4), ['0-0', '6-6', '6-5', '6-4']);
  assert.deepEqual(teamPoints(running), {
    [first]: { points: 12, tasks: { '6-5': 6, '4-2': 6, '5-0': 0, '0-0': 0 } },
    [second]: { points: 13, tasks: { '3-1': -1, '5-5': 10, '3-0': 3, '1-0': 1 } },
    [third]: { points: 0, tasks: {} },
  });
  const bonuses = runActivity('bonuses');
  const bonusSheet = await submitRunSheet(rep, 1, bonuses, first, '3-1', '+2/1');
  await checkRunSheet(jury, 0, bonusSheet, 'correct');
  await finishRunActivity(bonuses);
  await finishRunActivity(activityId);
  const late = await call(
    1,
    `${RUN}/activities/${activityId}/sheets`,
    'POST',
    {
      teamId: third,
      taskCode: '6-6',
      blankCode: 'attempt-1',
    },
    rep,
  );
  assert.equal(late.body.code, 'ACTIVITY_NOT_RUNNING');
  const finished = await runTable(0, activityId);
  assert.deepEqual(
    finished.items.map(({ teamId, place, rating }) => [teamId, place, rating]),
    [
      [second, 1, 100],
      [first, 2, 98],
      [third, 3, 96],
    ],
  );
  const results = await call(1, `${RUN}/results`);
  assert.equal(results.status, 200, JSON.stringify(results.body));
  assert.deepEqual(
    results.body.items.map(({ teamId, place, rating, activities }) => [
      teamId,
      place,
      rating,
      Object.fromEntries(activities.map((activity) => [activity.activityId, activity.rating])),
    ]),
    [
      [first, 1, 198, { [bonuses]: 100, [activityId]: 98 }],
      [second, 2, 198, { [bonuses]: 98, [activityId]: 100 }],
      [third, 3, 194, { [bonuses]: 98, [activityId]: 96 }],
    ],
  );
}

async function crossesIsPlayedThroughIntakeAndJury(rep, jury) {
  const activityId = runActivity('crosses');
  const [first, second, third] = RUN_TEAMS;
  const submit = (replica, teamId, cell) => submitRunSheet(rep, replica, activityId, teamId, cell, 'answer');
  const [c3, c4, b3, d3] = [
    await submit(0, first, 'C3'),
    await submit(1, first, 'C4'),
    await submit(0, first, 'B3'),
    await submit(1, first, 'D3'),
  ];
  const [secondC3, secondC4] = [await submit(1, second, 'C3'), await submit(0, second, 'C4')];
  assert.equal(await refusedRunSheet(rep, 0, activityId, first, 'C3', 'answer'), 'BLANK_TAKEN');
  const cells = async (replica, teamId) => teamPoints(await runTable(replica, activityId))[teamId];
  const check = async (replica, sheet, verdict) => {
    const card = await checkRunSheet(jury, replica, sheet, verdict);
    assert.deepEqual([card.activityType, card.taskCode, card.blankCode], ['crosses', sheet.taskCode, 'answer']);
  };
  await check(1, c4, 'correct');
  assert.deepEqual(await cells(0, first), { points: 1, tasks: { C3: 0, C4: 1, B3: 0, D3: 0 } });
  await check(0, d3, 'wrong');
  await check(0, b3, 'correct');
  assert.deepEqual(await cells(1, first), { points: 2, tasks: { C3: 0, C4: 1, B3: 1, D3: 0 } });
  await check(1, c3, 'correct');
  assert.deepEqual(await cells(0, first), { points: 7, tasks: { C3: 3, C4: 2, B3: 2, D3: 0 } });
  await check(0, secondC3, 'correct');
  assert.deepEqual(await cells(1, second), { points: 1, tasks: { C3: 1, C4: 0 } });
  await check(1, secondC4, 'correct');
  assert.deepEqual(await cells(0, second), { points: 4, tasks: { C3: 2, C4: 2 } });
  assert.equal(await refusedRunSheet(rep, 1, activityId, second, 'C4', 'answer'), 'BLANK_TAKEN');
  const running = await runTable(1, activityId);
  assert.equal(running.type, 'crosses');
  assert.deepEqual(
    running.taskCodes,
    [...'ABCDE'].flatMap((row) => [1, 2, 3, 4, 5].map((column) => row + column)),
  );
  await finishRunActivity(activityId);
  const finished = await runTable(0, activityId);
  assert.deepEqual(
    finished.items.map(({ teamId, place, points, rating }) => [teamId, place, points, rating]),
    [
      [first, 1, 7, 100],
      [second, 2, 4, 98],
      [third, 3, 0, 96],
    ],
  );
  const results = await call(1, `${RUN}/results`);
  assert.equal(results.status, 200, JSON.stringify(results.body));
  for (const row of finished.items) {
    const standing = results.body.items.find((item) => item.teamId === row.teamId);
    assert.deepEqual(
      standing.activities.find((activity) => activity.activityId === activityId),
      { activityId, rating: row.rating },
    );
    assert.equal(
      standing.rating,
      standing.activities.reduce((total, activity) => total + activity.rating, 0),
    );
  }
}

async function labyrinthIsPlayedThroughIntakeAndJury(rep, jury) {
  const activityId = runActivity('labyrinth');
  const [first, second, third] = RUN_TEAMS;
  const submit = (replica, teamId, cell) => submitRunSheet(rep, replica, activityId, teamId, cell, 'answer');
  const column = [];
  for (const [index, cell] of ['A1', 'A2', 'A3', 'A4', 'A5'].entries())
    column.push(await submit(index % 2, first, cell));
  const b1 = await submit(1, first, 'B1');
  const secondC3 = await submit(0, second, 'C3');
  assert.equal(await refusedRunSheet(rep, 1, activityId, first, 'A3', 'answer'), 'BLANK_TAKEN');
  const cells = async (replica, teamId) => teamPoints(await runTable(replica, activityId))[teamId];
  const check = async (replica, sheet, verdict) => {
    const card = await checkRunSheet(jury, replica, sheet, verdict);
    assert.deepEqual([card.activityType, card.taskCode, card.blankCode], ['labyrinth', sheet.taskCode, 'answer']);
  };
  for (const [index, sheet] of column.slice(0, 4).entries()) await check(index % 2, sheet, 'correct');
  await check(1, b1, 'wrong');
  assert.deepEqual(await cells(0, first), { points: 10, tasks: { A1: 2, A2: 3, A3: 3, A4: 2, A5: 0, B1: 0 } });
  await check(0, column[4], 'correct');
  assert.deepEqual(await cells(1, first), { points: 23, tasks: { A1: 2, A2: 3, A3: 3, A4: 3, A5: 2, B1: 0 } });
  await check(1, secondC3, 'correct');
  assert.deepEqual(await cells(0, second), { points: 1, tasks: { C3: 1 } });
  const running = await runTable(1, activityId);
  assert.equal(running.type, 'labyrinth');
  assert.deepEqual(
    running.taskCodes,
    [...'ABCDE'].flatMap((letter) => [1, 2, 3, 4, 5].map((number) => letter + number)),
  );
  await finishRunActivity(activityId);
  const finished = await runTable(0, activityId);
  assert.deepEqual(
    finished.items.map(({ teamId, place, points, rating }) => [teamId, place, points, rating]),
    [
      [first, 1, 23, 100],
      [second, 2, 1, 98],
      [third, 3, 0, 96],
    ],
  );
}

async function juryReadsPhotoFromSecondCopyWhileFirstIsStopped(rep, jury) {
  await stop(intakes[0].child);
  try {
    const granted = await reserve(0, rep, stand.gameActivity, GAME_TEAMS[1], 0);
    const photo = jpeg(32 * 1024);
    await assert.rejects(upload(0, granted, photo));
    assert.equal((await upload(1, granted, photo)).status, 201);
    const submitted = await sheetState(0, rep, granted.sheet.id, (sheet) => sheet.state !== 'awaiting-photo');
    assert.equal(submitted.state, 'submitted');
    const filter = { activityId: stand.gameActivity, teamIds: [GAME_TEAMS[1]], taskCodes: [granted.sheet.taskCode] };
    const card = await cardFor(0, jury, filter, granted.sheet.id);
    await assert.rejects(fetch(intakeOrigins[0] + card.photoUrl, { signal: AbortSignal.timeout(5000) }));
    const read = await fetch(intakeOrigins[1] + card.photoUrl);
    assert.equal(read.status, 200);
    assert.deepEqual(Buffer.from(await read.arrayBuffer()), photo);
    await judge(0, jury, filter, card, 'wrong');
  } finally {
    await startIntake(0);
  }
}

async function tournamentWorksAndReviewWaitsWhileIntakeIsStopped(rep, jury) {
  const waiting = await reserve(0, rep, stand.gameActivity, GAME_TEAMS[2], 0);
  assert.equal((await upload(0, waiting, jpeg(1024))).status, 201);
  const submitted = await sheetState(1, rep, waiting.sheet.id, (sheet) => sheet.state !== 'awaiting-photo');
  assert.equal(submitted.state, 'submitted');
  await Promise.all(intakes.map((instance) => stop(instance.child)));
  assert.equal((await call(1, `${GAME}/teams?status=confirmed`)).status, 200);
  const login = await call(1, '/auth/login', 'POST', {
    login: 'leader',
    password: 'demo12345',
    deviceLabel: 'Process check',
  });
  assert.equal(login.status, 200);
  assert.equal(
    (await call(1, `/auth/sessions/${login.body.sessionId}`, 'DELETE', undefined, login.body.accessToken)).status,
    204,
  );
  const granted = await reserve(1, rep, stand.gameActivity, GAME_TEAMS[0], 1);
  const filter = { activityId: stand.gameActivity, teamIds: [GAME_TEAMS[2]], taskCodes: [waiting.sheet.taskCode] };
  const card = await cardFor(0, jury, filter, waiting.sheet.id);
  for (const origin of intakeOrigins)
    await assert.rejects(fetch(origin + card.photoUrl, { signal: AbortSignal.timeout(5000) }));
  const released = await call(
    0,
    `${GAME}/reviews/${card.sheetId}/revoke`,
    'POST',
    { reviewerId: 'jury' },
    stand.adminToken,
  );
  assert.equal(released.status, 200);
  await assert.rejects(upload(0, granted, jpeg(1024)));
  await Promise.all([startIntake(0), startIntake(1)]);
  assert.equal((await upload(0, granted, jpeg(1024))).status, 201);
  assert.equal(
    (await sheetState(1, rep, granted.sheet.id, (sheet) => sheet.state !== 'awaiting-photo')).state,
    'submitted',
  );
  const read = await fetch(intakeOrigins[0] + card.photoUrl);
  assert.equal(read.status, 200);
  await read.arrayBuffer();
}

async function restartIntakes(overrides = {}) {
  await Promise.all(intakes.map((instance) => stop(instance.child)));
  await Promise.all([0, 1].map((index) => startIntake(index, 8, overrides)));
}

async function appointRunRepresentatives() {
  const added = await call(
    0,
    `${RUN}/staff`,
    'POST',
    { userId: 'leader', roles: ['representative'] },
    stand.adminToken,
  );
  assert.equal(added.status, 201, JSON.stringify(added.body));
  const members = await call(1, `${RUN}/staff?status=active`, 'GET', undefined, stand.adminToken);
  const organizer = members.body.find((member) => member.userId === 'organizer');
  const roles = await call(
    0,
    `${RUN}/staff/${organizer.id}/roles`,
    'PUT',
    { roles: [...organizer.roles, 'representative'], expectedVersion: organizer.version },
    stand.adminToken,
  );
  assert.equal(roles.status, 200, JSON.stringify(roles.body));
}

async function photoSavedInTimeReachesJuryAfterAnotherRepresentativeTakesTheBlank(rep, second, jury, author) {
  const activityId = await runningGameActivity(author, null, RUN);
  const blank = { teamId: RUN_TEAMS[0], taskCode: BONUS_TASKS[0], blankCode: BONUS_BLANKS[0] };
  const sheets = `${RUN}/activities/${activityId}/sheets`;
  const photo = jpeg(4096);
  let old;
  let fresh;
  let uploadedAt;
  await restartIntakes({ DEMO_INTAKE_DELIVERY: 'off' });
  try {
    const granted = await call(0, sheets, 'POST', blank, rep);
    assert.equal(granted.status, 201, JSON.stringify(granted.body));
    old = granted.body.sheet;
    assert.equal((await upload(0, granted.body, photo)).status, 201);
    [{ uploaded_at: uploadedAt }] = await intakeRows('SELECT uploaded_at FROM intake_photos WHERE sheet_id = $1', [
      old.id,
    ]);
    await withTournamentClient((client) =>
      client.query('UPDATE answer_sheets SET expires_at = $2 WHERE id = $1', [
        old.id,
        new Date(uploadedAt.getTime() + 1),
      ]),
    );
    const taken = await call(1, sheets, 'POST', blank, second);
    assert.equal(taken.status, 201, JSON.stringify(taken.body));
    fresh = taken.body.sheet;
    const { rows } = await withTournamentClient((client) =>
      client.query('SELECT id, state, reject_reason FROM answer_sheets WHERE id = ANY($1) ORDER BY reserved_at', [
        [old.id, fresh.id],
      ]),
    );
    assert.deepEqual(rows, [
      { id: old.id, state: 'rejected', reject_reason: 'reservation-expired' },
      { id: fresh.id, state: 'awaiting-photo', reject_reason: null },
    ]);
  } finally {
    await restartIntakes();
  }
  const submitted = await sheetState(0, rep, old.id, (sheet) => sheet?.state === 'submitted', 30000, RUN);
  assert.deepEqual([submitted?.state, submitted?.submittedAt], ['submitted', uploadedAt.toISOString()]);
  const replaced = await sheetState(1, second, fresh.id, () => true, 0, RUN);
  assert.deepEqual([replaced.state, replaced.rejectReason], ['rejected', 'photo-conflict']);
  const filter = { activityId, teamIds: [blank.teamId], taskCodes: [blank.taskCode] };
  const card = await cardFor(1, jury, filter, old.id, RUN);
  const read = await fetch(intakeOrigins[0] + card.photoUrl);
  assert.deepEqual(Buffer.from(await read.arrayBuffer()), photo);
  await judge(1, jury, filter, card, 'correct', RUN);
}

async function delayedPhotosAroundFinish(rep, author, shiftMs) {
  const activityId = await runningGameActivity(author, null, RUN);
  const before = await reserve(0, rep, activityId, RUN_TEAMS[0], 0, RUN);
  const after = await reserve(1, rep, activityId, RUN_TEAMS[1], 1, RUN);
  const clock = { DEMO_INTAKE_CLOCK_SHIFT_MS: String(shiftMs) };
  await restartIntakes({ ...clock, DEMO_INTAKE_DELIVERY: 'off' });
  try {
    assert.equal((await upload(0, before, jpeg(2048))).status, 201);
    const [{ uploaded_at: uploadedAt }] = await intakeRows(
      'SELECT uploaded_at FROM intake_photos WHERE sheet_id = $1',
      [before.sheet.id],
    );
    await finishRunActivity(activityId);
    await delay(200);
    assert.equal((await upload(1, after, jpeg(2048))).status, 201);
    const pending = await intakeRows('SELECT attempts FROM intake_outbox WHERE sheet_id = ANY($1)', [
      [before.sheet.id, after.sheet.id],
    ]);
    assert.deepEqual(pending, [{ attempts: 0 }, { attempts: 0 }]);
    await restartIntakes(clock);
    const settled = (sheet) => sheet?.state !== 'awaiting-photo';
    const counted = await sheetState(0, rep, before.sheet.id, settled, 30000, RUN);
    const submittedAt = new Date(Math.max(uploadedAt.getTime(), Date.parse(before.sheet.reservedAt)));
    assert.deepEqual([counted.state, counted.submittedAt], ['submitted', submittedAt.toISOString()]);
    const refused = await sheetState(1, rep, after.sheet.id, settled, 30000, RUN);
    assert.deepEqual([refused.state, refused.rejectReason], ['rejected', 'activity-finished']);
  } finally {
    await restartIntakes();
  }
}

async function finishCutoffUsesUploadTimeAndSkewedCopyStopsTakingPhotos(rep, author) {
  for (const shiftMs of [-250, 250]) await delayedPhotosAroundFinish(rep, author, shiftMs);
  const running = await runningGameActivity(author, null, RUN);
  const granted = await reserve(0, rep, running, RUN_TEAMS[2], 2, RUN);
  await stop(intakes[0].child);
  await startIntake(0, 8, { DEMO_INTAKE_CLOCK_SHIFT_MS: '3000' });
  try {
    const refused = await upload(0, granted, jpeg(2048));
    assert.deepEqual([refused.status, refused.body.code], [503, 'CLOCK_SKEW']);
    assert.equal((await intakeInternal(0, 'GET', '/internal/deliveries')).body.clock.state, 'skewed');
    assert.equal((await intakeInternal(1, 'GET', '/internal/deliveries')).body.clock.state, 'confirmed');
    assert.equal((await upload(1, granted, jpeg(2048))).status, 201);
    const settled = await sheetState(
      0,
      rep,
      granted.sheet.id,
      (sheet) => sheet?.state !== 'awaiting-photo',
      30000,
      RUN,
    );
    assert.equal(settled.state, 'submitted');
  } finally {
    await stop(intakes[0].child);
    await startIntake(0);
  }
}

async function intakeInternal(copy, method, path) {
  const response = await fetch(intakeOrigins[copy] + path, {
    method,
    headers: { 'X-Service-Key': env.DEMO_INTAKE_SERVICE_KEY },
    signal: AbortSignal.timeout(5000),
  });
  return { status: response.status, body: await response.json() };
}

async function slowTournament(origin, waits) {
  const forwarded = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const wait = request.url.startsWith('/internal/sheets/') ? waits : { before: 550, after: 550 };
    await delay(wait.before);
    const answer = await fetch(origin + request.url, {
      method: request.method,
      headers: { 'Content-Type': 'application/json', 'X-Service-Key': request.headers['x-service-key'] },
      ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
    });
    const body = await answer.text();
    if (request.method === 'POST') forwarded.push({ url: request.url, status: answer.status });
    await delay(wait.after);
    response.writeHead(answer.status, { 'Content-Type': 'application/json' }).end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const close = () => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  };
  return { url: `http://127.0.0.1:${server.address().port}`, forwarded, close };
}

async function reviewRows(sheetId) {
  const { rows } = await withTournamentClient((client) =>
    client.query('SELECT submitted_at FROM review_items WHERE sheet_id = $1', [sheetId]),
  );
  return rows;
}

async function slowNetworkNeitherLosesNorRepeatsATimelyPhoto(rep, author) {
  const activityId = await runningGameActivity(author, null, RUN);
  const granted = [];
  for (const [index, team] of RUN_TEAMS.entries()) granted.push(await reserve(0, rep, activityId, team, index, RUN));
  await restartIntakes({ DEMO_INTAKE_DELIVERY: 'off' });
  const uploadedAt = [];
  for (const item of granted) {
    assert.equal((await upload(0, item, jpeg(2048))).status, 201);
    const [row] = await intakeRows('SELECT uploaded_at FROM intake_photos WHERE sheet_id = $1', [item.sheet.id]);
    uploadedAt.push(row.uploaded_at.toISOString());
  }
  const [late, ...others] = granted;
  await finishRunActivity(activityId);
  const hold = (items) =>
    intakeRows("UPDATE intake_outbox SET next_attempt_at = now() + interval '1 hour' WHERE sheet_id = ANY($1)", [
      items.map((item) => item.sheet.id),
    ]);
  const release = (item) =>
    intakeRows('UPDATE intake_outbox SET next_attempt_at = now() WHERE sheet_id = $1', [item.sheet.id]);
  await hold(others);
  const proxies = [];
  const through = async (waits) => {
    const proxy = await slowTournament(origins[0], waits);
    proxies.push(proxy);
    return proxy;
  };
  const accepted = async (item) => {
    const sheet = await sheetState(1, rep, item.sheet.id, (found) => found?.state !== 'awaiting-photo', 30000, RUN);
    assert.equal(sheet.state, 'submitted', JSON.stringify(sheet));
    for (let i = 0; i < 40; i++) {
      const [photo] = await intakeRows('SELECT state FROM intake_photos WHERE sheet_id = $1', [item.sheet.id]);
      if (photo.state === 'accepted') return;
      await delay(100);
    }
    assert.fail('the photo stayed pending');
  };
  try {
    const slow = await through({ before: 1100, after: 0 });
    await restartIntakes({ DEMO_TOURNAMENT_URLS: slow.url });
    await accepted(late);
    assert.deepEqual(
      slow.forwarded.map((call) => call.status),
      [200],
    );
    for (const [index, waits] of [
      { before: 0, after: 3000 },
      { before: 3000, after: 0 },
    ].entries()) {
      const first = await through(waits);
      await restartIntakes({ DEMO_TOURNAMENT_URLS: `${first.url},${origins[1]}` });
      await release(others[index]);
      await accepted(others[index]);
      for (let i = 0; i < 60 && first.forwarded.length === 0; i++) await delay(100);
      assert.deepEqual(
        first.forwarded.map((call) => call.status),
        [200],
      );
    }
    for (const [index, item] of granted.entries())
      assert.deepEqual(
        (await reviewRows(item.sheet.id)).map((row) => row.submitted_at.toISOString()),
        [new Date(Math.max(Date.parse(uploadedAt[index]), Date.parse(item.sheet.reservedAt))).toISOString()],
      );
  } finally {
    await restartIntakes();
    await Promise.all(proxies.map((proxy) => proxy.close()));
  }
}

async function skewHiddenBySlowNetworkDoesNotMoveTheFinish(rep, author) {
  for (const [index, shiftMs] of [1200, -1200].entries()) {
    const activityId = await runningGameActivity(author, null, RUN);
    const before = await reserve(0, rep, activityId, RUN_TEAMS[0], index, RUN);
    const after = await reserve(0, rep, activityId, RUN_TEAMS[1], index, RUN);
    const slow = await slowTournament(origins[0], { before: 0, after: 0 });
    try {
      await restartIntakes({ DEMO_INTAKE_CLOCK_SHIFT_MS: String(shiftMs), DEMO_TOURNAMENT_URLS: slow.url });
      const { clock } = (await intakeInternal(0, 'GET', '/internal/deliveries')).body;
      assert.equal(clock.state, 'uncertain', JSON.stringify(clock));
      const settled = (sheet) => sheet?.state !== 'awaiting-photo';
      assert.equal((await upload(0, before, jpeg(2048), slow.url)).status, 201);
      await finishRunActivity(activityId);
      await delay(1000);
      assert.equal((await upload(0, after, jpeg(2048), slow.url)).status, 201);
      const counted = await sheetState(0, rep, before.sheet.id, settled, 30000, RUN);
      assert.deepEqual([counted.state, counted.rejectReason], ['submitted', null]);
      const refused = await sheetState(0, rep, after.sheet.id, settled, 30000, RUN);
      assert.deepEqual([refused.state, refused.rejectReason], ['rejected', 'activity-finished']);
    } finally {
      await restartIntakes();
      await slow.close();
    }
  }
}

async function answerWithoutDecisionDoesNotSettleAPhoto(rep, author) {
  const activityId = await runningGameActivity(author, null, RUN);
  const granted = await reserve(0, rep, activityId, RUN_TEAMS[0], 0, RUN);
  let asked = 0;
  const maintenance = createServer((request, response) => {
    if (request.url.startsWith('/internal/sheets/')) asked++;
    if (request.url === '/internal/clock') response.end(JSON.stringify({ now: new Date().toISOString() }));
    else response.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Maintenance</title>');
  });
  await new Promise((resolve) => maintenance.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${maintenance.address().port}`;
  const delivery = () =>
    intakeRows(
      `SELECT p.state, o.last_error, o.stalled_at FROM intake_photos p LEFT JOIN intake_outbox o ON o.photo_id = p.id
       WHERE p.sheet_id = $1`,
      [granted.sheet.id],
    );
  try {
    await restartIntakes({ DEMO_TOURNAMENT_URLS: url });
    assert.equal((await upload(0, granted, jpeg(2048), url)).status, 201);
    for (let i = 0; i < 100 && asked < 2; i++) await delay(100);
    assert.ok(asked >= 2);
    assert.deepEqual(await delivery(), [
      {
        state: 'pending',
        last_error: 'Tournament service answered 200 without a decision on this sheet.',
        stalled_at: null,
      },
    ]);
    assert.equal((await sheetState(1, rep, granted.sheet.id, () => true, 0, RUN)).state, 'awaiting-photo');
    await restartIntakes({ DEMO_TOURNAMENT_URLS: `${url},${origins[1]}` });
    const sheet = await sheetState(1, rep, granted.sheet.id, (found) => found?.state !== 'awaiting-photo', 30000, RUN);
    assert.equal(sheet.state, 'submitted');
    assert.equal((await reviewRows(granted.sheet.id)).length, 1);
  } finally {
    await restartIntakes();
    maintenance.closeAllConnections();
    await new Promise((resolve) => maintenance.close(resolve));
  }
}

async function lastingRefusalStopsDeliveryUntilResumed(rep, author) {
  const activityId = await runningGameActivity(author, null, RUN);
  const granted = await reserve(1, rep, activityId, RUN_TEAMS[0], 0, RUN);
  const stalled = async () =>
    (await intakeInternal(1, 'GET', '/internal/deliveries')).body.items.find(
      (item) => item.sheetId === granted.sheet.id,
    );
  const state = async () => {
    const response = await fetch(`${intakeOrigins[1]}/sheets/${granted.sheet.id}/photo`, {
      headers: { Origin: origins[0], Authorization: 'Bearer ' + granted.ticket },
    });
    return (await response.json()).state;
  };
  await restartIntakes({ DEMO_INTAKE_SERVICE_KEY: randomBytes(32).toString('hex') });
  let uploadedAt;
  try {
    assert.equal((await upload(0, granted, jpeg(2048))).status, 201);
    for (let i = 0; i < 50 && (await state()) === 'pending'; i++) await delay(100);
    assert.equal(await state(), 'stalled');
    [{ uploaded_at: uploadedAt }] = await intakeRows('SELECT uploaded_at FROM intake_photos WHERE sheet_id = $1', [
      granted.sheet.id,
    ]);
  } finally {
    await restartIntakes();
  }
  const kept = await stalled();
  assert.equal(kept.error, 'Tournament service answered 403 SERVICE_AUTH_REQUIRED.');
  assert.equal(kept.uploadedAt, uploadedAt.toISOString());
  await delay(1500);
  assert.equal(await state(), 'stalled');
  assert.deepEqual(await intakeInternal(0, 'POST', '/internal/deliveries/resume'), {
    status: 200,
    body: { resumed: 1 },
  });
  const sheet = await sheetState(0, rep, granted.sheet.id, (found) => found?.state !== 'awaiting-photo', 30000, RUN);
  assert.equal(sheet.state, 'submitted');
  assert.equal((await reviewRows(granted.sheet.id)).length, 1);
  assert.equal(await stalled(), undefined);
}

async function photoReachesTheOtherReplicaWhileOneIsStopped(rep) {
  const granted = await reserve(1, rep, stand.gameActivity, GAME_TEAMS[1], 1);
  await stop(tournamentReplicas[0].child);
  try {
    const logged = intakes.map((instance) => instance.output().length);
    assert.equal((await upload(0, granted, jpeg(2048))).status, 201);
    const submitted = await sheetState(1, rep, granted.sheet.id, (sheet) => sheet.state !== 'awaiting-photo', 10000);
    assert.equal(submitted.state, 'submitted');
    const [photo] = await intakeRows('SELECT state FROM intake_photos WHERE sheet_id = $1', [granted.sheet.id]);
    assert.equal(photo.state, 'accepted');
    const reports = intakes.map((instance, index) => instance.output().slice(logged[index])).join('');
    assert.match(reports, /intake outbox \{"accepted":1/);
    assert.doesNotMatch(reports, /"failed":[1-9]/);
  } finally {
    await restartTournament(0);
  }
}

async function photoWaitsForStoppedTournament(rep) {
  const granted = await reserve(1, rep, stand.gameActivity, GAME_TEAMS[0], 2);
  await Promise.all(tournamentReplicas.map((replica) => stop(replica.child)));
  assert.equal((await upload(0, granted, jpeg(2048))).status, 201);
  const [photo] = await intakeRows('SELECT uploaded_at FROM intake_photos WHERE sheet_id = $1', [granted.sheet.id]);
  for (let i = 0; i < 50; i++) {
    const [row] = await intakeRows('SELECT attempts FROM intake_outbox WHERE sheet_id = $1', [granted.sheet.id]);
    if (row.attempts >= 2) break;
    await delay(200);
  }
  const [outbox] = await intakeRows('SELECT attempts, last_error FROM intake_outbox WHERE sheet_id = $1', [
    granted.sheet.id,
  ]);
  assert.ok(outbox.attempts >= 2 && outbox.last_error, JSON.stringify(outbox));
  const { rows: waiting } = await withTournamentClient((client) =>
    client.query('SELECT state FROM answer_sheets WHERE id = $1', [granted.sheet.id]),
  );
  assert.deepEqual(waiting, [{ state: 'awaiting-photo' }]);
  const restartedAt = new Date();
  await Promise.all([restartTournament(0), restartTournament(1)]);
  const submitted = await sheetState(1, rep, granted.sheet.id, (sheet) => sheet.state !== 'awaiting-photo', 70000);
  assert.equal(submitted.state, 'submitted');
  assert.equal(submitted.submittedAt, photo.uploaded_at.toISOString());
  assert.ok(Date.parse(submitted.submittedAt) < restartedAt.getTime());
}

function percentile(sorted, share) {
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))];
}

async function uploadSeries(copies, rep, activityId) {
  const granted = [];
  for (const teamId of GAME_TEAMS)
    for (let n = 0; n < BONUS_TASKS.length; n++) granted.push(await reserve(n % 2, rep, activityId, teamId, n));
  const photos = granted.map(() => jpeg(500 * 1024));
  const durations = [];
  const acceptedAt = new Map();
  let busy = 0;
  let next = 0;
  const delivery = watchDelivery(granted.map((item) => item.sheet.id));
  const startedAt = performance.now();
  await Promise.all(
    Array.from({ length: 12 }, async () => {
      let order = [...copies];
      while (next < granted.length) {
        const index = next++;
        const began = performance.now();
        for (let sent = false; !sent;) {
          for (const [position, copy] of order.entries()) {
            const result = await upload(copy, granted[index], photos[index]);
            if (result.status < 500) {
              assert.equal(result.status, 201, JSON.stringify(result.body));
              if (position > 0) order = [...order.slice(position), ...order.slice(0, position)];
              acceptedAt.set(granted[index].sheet.id, performance.now());
              sent = true;
              break;
            }
            assert.equal(result.status, 503, JSON.stringify(result.body));
            busy++;
          }
          if (!sent) await delay(100);
        }
        durations.push(performance.now() - began);
      }
    }),
  );
  const elapsed = performance.now() - startedAt;
  durations.sort((a, b) => a - b);
  const { submittedAt, outboxMaxAgeMs } = await delivery;
  const delays = [...acceptedAt].map(([sheetId, at]) => submittedAt.get(sheetId) - at).sort((a, b) => a - b);
  return {
    uploads: granted.length,
    busy,
    elapsedMs: Math.round(elapsed),
    uploadsPerSecond: Number(((granted.length * 1000) / elapsed).toFixed(1)),
    p50Ms: Math.round(percentile(durations, 0.5)),
    p95Ms: Math.round(percentile(durations, 0.95)),
    toSubmittedP50Ms: Math.round(percentile(delays, 0.5)),
    toSubmittedP95Ms: Math.round(percentile(delays, 0.95)),
    toSubmittedMaxMs: Math.round(delays.at(-1)),
    outboxMaxAgeMs,
  };
}

async function watchDelivery(sheetIds) {
  const tournament = new pg.Client({ connectionString: tournamentDatabase });
  const intake = new pg.Client({ connectionString: intakeDatabase });
  await Promise.all([tournament.connect(), intake.connect()]);
  const submittedAt = new Map();
  let outboxMaxAgeMs = 0;
  try {
    for (const deadline = Date.now() + 60000; submittedAt.size < sheetIds.length; await delay(25)) {
      assert.ok(Date.now() < deadline, `${sheetIds.length - submittedAt.size} sheets were not submitted`);
      const { rows } = await tournament.query(
        "SELECT id FROM answer_sheets WHERE id = ANY($1) AND state = 'submitted'",
        [sheetIds],
      );
      const seen = performance.now();
      for (const { id } of rows) if (!submittedAt.has(id)) submittedAt.set(id, seen);
      const [{ age }] = (
        await intake.query(
          'SELECT COALESCE(EXTRACT(EPOCH FROM clock_timestamp() - min(uploaded_at)) * 1000, 0)::float8 AS age FROM intake_outbox WHERE sheet_id = ANY($1)',
          [sheetIds],
        )
      ).rows;
      outboxMaxAgeMs = Math.max(outboxMaxAgeMs, Math.round(age));
    }
  } finally {
    await Promise.all([tournament.end(), intake.end()]);
  }
  return { submittedAt, outboxMaxAgeMs };
}

async function intakeSeriesInMirroredOrder(rep, author) {
  const plans = [
    ['one copy', [0], 8],
    ['two copies', [0, 1], 8],
    ['one copy, limit 16', [0], 16],
  ];
  for (const [series, copies, limit] of [...plans, ...[...plans].reverse()]) {
    if (intakes[0].maxUploads !== limit) {
      await stop(intakes[0].child);
      await startIntake(0, limit);
    }
    const activityId = await runningGameActivity(author);
    console.log(`intake series ${JSON.stringify({ series, limit, ...(await uploadSeries(copies, rep, activityId)) })}`);
  }
  if (intakes[0].maxUploads !== 8) {
    await stop(intakes[0].child);
    await startIntake(0);
  }
}

const OWN_ACTIVITIES = "SELECT id FROM activities WHERE tournament_id = 'check-game' AND name LIKE 'Process %'";

async function checkRemovesItsSheetsAndPhotos() {
  const { rows: sheets } = await withTournamentClient((client) =>
    client.query("SELECT id FROM answer_sheets WHERE tournament_id = 'check-game'"),
  );
  const sheetIds = sheets.map((sheet) => sheet.id);
  await intakeRows('DELETE FROM intake_outbox WHERE sheet_id = ANY($1::text[])', [sheetIds]);
  await intakeRows('DELETE FROM intake_photos WHERE sheet_id = ANY($1::text[])', [sheetIds]);
  await withTournamentClient(async (client) => {
    await client.query('BEGIN');
    await client.query(
      "DELETE FROM review_revocations WHERE sheet_id IN (SELECT sheet_id FROM review_items WHERE tournament_id = 'check-game')",
    );
    await client.query("DELETE FROM review_items WHERE tournament_id = 'check-game'");
    await client.query("DELETE FROM answer_sheets WHERE tournament_id = 'check-game'");
    await client.query(`DELETE FROM activity_journal WHERE activity_id IN (${OWN_ACTIVITIES})`);
    await client.query(`DELETE FROM activity_tasks WHERE activity_id IN (${OWN_ACTIVITIES})`);
    await client.query(`DELETE FROM activities WHERE id IN (${OWN_ACTIVITIES})`);
    await client.query('COMMIT');
  });
  const [left] = await intakeRows(
    'SELECT count(*)::int AS photos FROM intake_photos WHERE sheet_id = ANY($1::text[])',
    [sheetIds],
  );
  assert.deepEqual(left, { photos: 0 });
  const { rows } = await withTournamentClient((client) =>
    client.query(
      `SELECT (SELECT count(*)::int FROM answer_sheets WHERE tournament_id = 'check-game') AS sheets, (SELECT count(*)::int FROM (${OWN_ACTIVITIES}) own) AS activities`,
    ),
  );
  assert.deepEqual(rows, [{ sheets: 0, activities: 0 }]);
}

async function onePoolConnectionDoesNotDeadlock() {
  let removed = null;
  try {
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        call(index % 2, '/tournaments/demo/staff', 'POST', { userId: 'leader', roles: ['jury'] }, stand.adminToken),
      ),
    );
    assert.ok(
      results.every((result) => [201, 409].includes(result.status)),
      'One-connection pools must not deadlock on the account directory',
    );
  } finally {
    removed = await restore(async () => {
      const active = await call(1, '/tournaments/demo/staff?status=active', 'GET', undefined, stand.adminToken);
      if (active.status !== 200) return active;
      const leader = active.body.find((member) => member.userId === 'leader');
      if (!leader) return { status: 200 };
      return call(
        1,
        `/tournaments/demo/staff/${leader.id}/exclude`,
        'POST',
        { expectedVersion: leader.version },
        stand.adminToken,
      );
    });
  }
  assert.equal(removed.status, 200, 'the team leader must not stay in the demo staff');
}

async function utf8SurvivesSingleByteChunks() {
  const unicode = { name: 'Ёжики 🦔 ' + randomUUID(), organization: 'Школа №1', leaderName: 'Иван Иванов' };
  const bytes = Buffer.from(JSON.stringify(unicode));
  const created = await new Promise((resolve, reject) => {
    const request = httpRequest(
      origins[0] + '/tournaments/demo/teams',
      {
        method: 'POST',
        headers: {
          Origin: origins[0],
          'X-CSRF-Token': contexts[0].csrf,
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + stand.adminToken,
        },
      },
      (response) => {
        let raw = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => {
          raw += chunk;
        });
        response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(raw) }));
      },
    );
    request.on('error', reject);
    (async () => {
      for (const byte of bytes) {
        request.write(Buffer.from([byte]));
        await delay(1);
      }
      request.end();
    })().catch(reject);
  });
  assert.equal(created.status, 201);
  for (const key of ['name', 'organization', 'leaderName']) assert.equal(created.body[key], unicode[key]);
}

async function loginAttemptsAreLimited() {
  const login = 'wrong-' + randomUUID();
  const attempts = [];
  for (let i = 0; i < 11; i++)
    attempts.push(
      (
        await call(0, '/auth/login?check=rate-limit', 'POST', {
          login,
          password: 'wrong',
          deviceLabel: 'Throttle check',
        })
      ).status,
    );
  assert.deepEqual(attempts.slice(0, 10), Array(10).fill(401));
  assert.equal(attempts[10], 429);
  const parallel = await Promise.all(
    Array.from({ length: 12 }, () =>
      call(0, '/auth/login', 'POST', {
        login: 'parallel-' + randomUUID(),
        password: 'wrong',
        deviceLabel: 'Parallel throttle',
      }),
    ),
  );
  assert.ok(parallel.some((result) => result.status === 429));
  assert.ok(parallel.every((result) => [401, 429].includes(result.status)));
}

async function roleRevocationWaitsForAdmittedConfirmation() {
  const token = stand.adminToken;
  const created = await call(0, '/tournaments/demo/teams', 'POST', newTeam(), token);
  assert.equal(created.status, 201);
  const other = await call(0, '/tournaments/demo/teams', 'POST', newTeam(), token);
  assert.equal(other.status, 201);
  const member = (await call(0, '/tournaments/demo/staff', 'GET', undefined, token)).body.find(
    (item) => item.userId === 'organizer',
  );
  assert.ok(member.roles.includes('administrator') && member.roles.includes('organizer'));
  let restored = null;
  try {
    await withTournamentClient((locker) =>
      withTournamentClient(async (monitor) => {
        async function waitLock(granted, mode) {
          for (let i = 0; i < 100; i++) {
            const { rows } = await monitor.query(
              "SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' AND classid=hashtext('staff')::oid AND objid=hashtext('demo')::oid AND granted=$1 AND mode=$2) AS present",
              [granted, mode],
            );
            if (rows[0].present) return;
            await delay(20);
          }
          throw new Error('Expected lock not observed: ' + mode);
        }
        await locker.query('BEGIN');
        try {
          await locker.query('SELECT id FROM teams WHERE id=$1 FOR UPDATE', [created.body.id]);
          const confirmation = call(0, `/tournaments/demo/teams/${created.body.id}/confirm`, 'POST', {}, token);
          await waitLock(true, 'ShareLock');
          const revocation = call(
            1,
            `/tournaments/demo/staff/${member.id}/roles`,
            'PUT',
            { roles: ['administrator'], expectedVersion: member.version },
            token,
          );
          await waitLock(false, 'ExclusiveLock');
          await locker.query('COMMIT');
          assert.equal((await confirmation).status, 200);
          assert.equal((await revocation).status, 200);
        } finally {
          await locker.query('ROLLBACK').catch(() => {});
        }
      }),
    );
    for (const replica of [0, 1])
      assert.equal(
        (await call(replica, `/tournaments/demo/teams/${other.body.id}/confirm`, 'POST', {}, token)).status,
        403,
      );
  } finally {
    restored = await restore(async () => {
      const current = (await call(1, '/tournaments/demo/staff', 'GET', undefined, token)).body.find(
        (item) => item.id === member.id,
      );
      if (member.roles.every((role) => current.roles.includes(role))) return { status: 200 };
      return call(
        1,
        `/tournaments/demo/staff/${member.id}/roles`,
        'PUT',
        { roles: member.roles, expectedVersion: current.version },
        token,
      );
    });
  }
  assert.equal(restored.status, 200, 'organizer role must be restored');
}

async function identityFailureKeepsPublicPagesAndRestartKeepsSessions() {
  await stop(stand.auth.child);
  assert.equal((await call(1, '/tournaments/demo/teams')).status, 200);
  assert.equal((await call(1, '/tournaments/demo/teams', 'GET', undefined, stand.adminToken)).status, 200);
  assert.equal((await call(0, '/auth/sessions', 'GET', undefined, stand.adminToken)).status, 503);
  assert.equal((await call(0, '/tournaments/demo/staff', 'GET', undefined, stand.adminToken)).status, 503);
  await startIdentity({ DEMO_POOL_MAX: '10' });
  assert.equal((await call(1, '/auth/sessions', 'GET', undefined, stand.adminToken)).status, 200);
}

async function logoutOnOneReplicaClosesSessionOnTheOther() {
  assert.equal((await call(0, `/auth/sessions/${stand.sessionId}`, 'DELETE', undefined, stand.adminToken)).status, 204);
  assert.equal((await call(1, '/auth/sessions', 'GET', undefined, stand.adminToken)).status, 401);
  assert.equal((await call(1, '/tournaments/demo/staff', 'GET', undefined, stand.adminToken)).status, 401);
}

async function tournamentDatabaseHasNoIdentityData() {
  const { rows } = await withTournamentClient((client) =>
    client.query("SELECT to_regclass('auth_sessions') AS sessions, to_regclass('demo_accounts') AS accounts"),
  );
  assert.equal(rows[0].sessions, null);
  assert.equal(rows[0].accounts, null);
}

async function loadThroughOneAndTwoReplicas() {
  for (const [urls, sessions] of [
    [origins.slice(0, 1), 1],
    [origins, 1],
    [origins, 3],
  ]) {
    const load = spawn(process.execPath, ['scripts/load-tournament.mjs'], {
      env: { ...env, LOAD_URLS: urls.join(','), LOAD_SESSIONS: String(sessions) },
      stdio: 'inherit',
    });
    assert.equal(await new Promise((resolve) => load.once('exit', resolve)), 0);
  }
}

const scenarios = [
  ['stand starts identity, two tournament replicas and two intake copies', standStarts],
  ['identity rejects calls without the service key', identityRequiresServiceKey],
  ['organizer signs in through a replica', organizerSignsIn],
  ['closed registration rejects applications on every replica', closedRegistrationRejectsApplicationsOnEveryReplica],
  ['a block on one replica is visible on the other without its reason', blockOnOneReplicaIsVisibleOnTheOther],
  [
    'an activity created on one replica is visible on the other, launch before the tournament starts gives 409',
    () => withSignedIn(['author', 'leader'], activityFromOneReplicaIsVisibleOnTheOther),
  ],
  ['one-connection pools do not deadlock on the account directory', onePoolConnectionDoesNotDeadlock],
  ['UTF-8 body sent byte by byte is stored exactly', utf8SurvivesSingleByteChunks],
  ['login attempts are limited per account and in parallel', loginAttemptsAreLimited],
  ['role revocation waits for an admitted confirmation', roleRevocationWaitsForAdmittedConfirmation],
  [
    'a sheet reserved on replica 0 goes through intake copy 1 to the jury on replica 1, one photo link reads from both copies',
    () => withSignedIn(['rep', 'jury', 'author'], sheetTravelsAcrossReplicasAndIntakeCopies),
  ],
  [
    'bonuses set by the author, verdicts on both replicas reach the public table, finish gives ratings and refuses later sheets',
    () => withSignedIn(['rep', 'jury', 'author'], pointsReachTheTableAndTheRatingAfterFinish),
  ],
  [
    'domino through intake and jury on both replicas: attempts, refusals, X-0 without penalty, finish, equal tournament ratings split by domino',
    () => withSignedIn(['rep', 'jury'], dominoIsPlayedThroughIntakeAndJury),
  ],
  [
    'crosses through intake and jury on both replicas: verdicts in another order raise neighbours retroactively, a cell is taken once, finish gives ratings',
    () => withSignedIn(['rep', 'jury'], crossesIsPlayedThroughIntakeAndJury),
  ],
  [
    'labyrinth through intake and jury on both replicas: a closed column adds 10 only after its last cell is correct, a cell is taken once, finish gives ratings',
    () => withSignedIn(['rep', 'jury'], labyrinthIsPlayedThroughIntakeAndJury),
  ],
  [
    'with intake stopped the tournament keeps lists, login and reservations; the jury gets a card whose photo waits for intake',
    () => withSignedIn(['rep', 'jury'], tournamentWorksAndReviewWaitsWhileIntakeIsStopped),
  ],
  [
    'with intake copy 0 stopped an upload to copy 1 is accepted and the photo link is read from copy 1',
    () => withSignedIn(['rep', 'jury'], juryReadsPhotoFromSecondCopyWhileFirstIsStopped),
  ],
  [
    'with delivery stopped a photo saved in time reaches the jury after another representative takes the expired blank, and that reservation shows the conflict',
    async () => {
      await appointRunRepresentatives();
      await withSignedIn(['leader', 'jury', 'author'], (second, jury, author) =>
        photoSavedInTimeReachesJuryAfterAnotherRepresentativeTakesTheBlank(stand.adminToken, second, jury, author),
      );
    },
  ],
  [
    'with delayed delivery a photo uploaded before the finish counts and one after it is refused, and an intake copy whose clock is 3 s ahead takes no photos while the other copy does',
    () =>
      withSignedIn(['author'], (author) =>
        finishCutoffUsesUploadTimeAndSkewedCopyStopsTakingPhotos(stand.adminToken, author),
      ),
  ],
  [
    'with equal clocks a timely photo reaches the jury once through a network 1.1 s slow and after the first replica times out',
    () => withSignedIn(['author'], (author) => slowNetworkNeitherLosesNorRepeatsATimelyPhoto(stand.adminToken, author)),
  ],
  [
    'with intake clocks 1.2 s off behind a network 1.1 s slow a photo taken just before the finish counts and one taken a second after it is refused',
    () => withSignedIn(['author'], (author) => skewHiddenBySlowNetworkDoesNotMoveTheFinish(stand.adminToken, author)),
  ],
  [
    'a maintenance page with status 200 does not settle a photo: it waits and goes to the other replica',
    () => withSignedIn(['author'], (author) => answerWithoutDecisionDoesNotSettleAPhoto(stand.adminToken, author)),
  ],
  [
    'a lasting 403 from the tournament stops the delivery, keeps the photo and shows the reason until an operator resumes it',
    () => withSignedIn(['author'], (author) => lastingRefusalStopsDeliveryUntilResumed(stand.adminToken, author)),
  ],
  [
    'with tournament replica 0 stopped intake delivers the photo to replica 1 on the first attempt',
    () => withSignedIn(['rep'], photoReachesTheOtherReplicaWhileOneIsStopped),
  ],
  [
    'with both tournament replicas stopped intake keeps the photo and delivers it with its upload time after restart',
    () => withSignedIn(['rep'], photoWaitsForStoppedTournament),
  ],
  [
    'upload series through one copy, two copies and one copy with a limit of 16, in mirrored order',
    () => withSignedIn(['rep', 'author'], intakeSeriesInMirroredOrder),
  ],
  ['identity failure gives 503, restart keeps sessions', identityFailureKeepsPublicPagesAndRestartKeepsSessions],
  ['logout on one replica closes the session on the other', logoutOnOneReplicaClosesSessionOnTheOther],
  ['tournament database holds no identity tables', tournamentDatabaseHasNoIdentityData],
  ['load through one and two replicas, then three sessions of one account', loadThroughOneAndTwoReplicas],
  ['the check removes its sheets, photos and activities from check-game', checkRemovesItsSheetsAndPhotos],
  ['the check leaves no teams or activities of its own in demo and game', checkLeavesDemoTournamentsAsTheyWere],
];

try {
  for (const [name, scenario] of scenarios) {
    try {
      await scenario();
      console.log(`ok - ${name}`);
    } catch (error) {
      console.error(`not ok - ${name}`);
      throw error;
    }
  }
  console.log(`Process checks passed: ${scenarios.length} scenarios.`);
} finally {
  await removeOwnDemoRows().catch((error) => console.error(error));
  if (stand.sessionId && stand.auth?.child.exitCode === null)
    await call(0, `/auth/sessions/${stand.sessionId}`, 'DELETE', undefined, stand.adminToken).catch(() => null);
  await Promise.all(children.map(stop));
  await removeRunTournament().catch((error) => console.error(error));
}
