import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { score, taskCodes } from '@sapientum/game-rules';
import { PostgresDatabase } from '../apps/api/dist/src/infrastructure/postgres.js';
import { PostgresActivityReviewTasks } from '../apps/api/dist/src/modules/activities/index.js';
import {
  createResultsRoutes,
  PostgresResultsStore,
  postgresTeamScoring,
  ResultsService,
} from '../apps/api/dist/src/modules/results/index.js';
import { PostgresReviewStore, ReviewService } from '../apps/api/dist/src/modules/reviews/index.js';
import {
  AppointFirstAdministrator,
  PostgresStaffStore,
  StaffService,
} from '../apps/api/dist/src/modules/staff/index.js';
import { sendFailure, sendJson } from './stand/http.mjs';

const DATABASE = process.env.LOAD_DATABASE ?? 'postgres://postgres:postgres@127.0.0.1:15435/sapientum_tournament';
const TOURNAMENT = 'load';
const RUNNING = 'load-running';
const FINISHED = ['load-finished-1', 'load-finished-2', 'load-finished-3'];
const PATHS = {
  game: `/tournaments/${TOURNAMENT}/activities/${RUNNING}/results`,
  tournament: `/tournaments/${TOURNAMENT}/results`,
};
const CHECKED_TASKS = taskCodes('crosses').slice(5, 17);
const JUDGED_TASK = 'A1';

const open = (schema, max) =>
  new PostgresDatabase({ connectionString: DATABASE, options: `-c search_path=${schema}`, max });

async function serve(schema) {
  let queries = 0;
  const query = pg.Client.prototype.query;
  pg.Client.prototype.query = function (...args) {
    queries++;
    return query.apply(this, args);
  };
  const route = createResultsRoutes(new ResultsService(new PostgresResultsStore(open(schema, 10))));
  const server = createServer(async (request, response) => {
    try {
      const { status, body } = await route({ method: request.method, url: request.url, principal: null });
      sendJson(response, status, body);
    } catch (error) {
      sendFailure(response, error);
    }
  });
  process.on('message', () => process.send({ queries }));
  server.listen(0, '127.0.0.1', () => process.send({ port: server.address().port }));
}

async function seed(database, teams) {
  const migrations = new URL('../apps/api/migrations/', import.meta.url);
  for (const file of readdirSync(migrations).sort())
    await database.migrate(readFileSync(new URL(file, migrations), 'utf8'));
  const runtime = { newId: randomUUID, now: () => new Date().toISOString() };
  const accounts = { exists: async () => true };
  const staff = new PostgresStaffStore(database);
  await new AppointFirstAdministrator(staff, accounts, runtime).execute({
    tournamentId: TOURNAMENT,
    userId: 'admin',
    actorId: 'owner',
  });
  await new StaffService(staff, accounts, runtime).add({
    actorId: 'admin',
    tournamentId: TOURNAMENT,
    userId: 'jury',
    roles: ['jury'],
  });
  const checked = CHECKED_TASKS.map((taskCode, index) => ({
    blankCode: 'answer',
    taskCode,
    verdict: index % 4 === 3 ? 'wrong' : 'correct',
  }));
  const result = score('crosses', {}, checked);
  await database.transaction(async (sql) => {
    await sql.query(
      `INSERT INTO tournaments (id, name, status, version, created_at, status_changed_at)
       VALUES ($1, 'Load', 'started', 1, now(), now())`,
      [TOURNAMENT],
    );
    await sql.query(
      `INSERT INTO teams (id, tournament_id, leader_id, name, organization, leader_name, status, submitted_at,
         confirmed_at, confirmed_by)
       SELECT 'team-' || lpad(n::text, 4, '0'), $1, 'leader', 'Команда ' || n, 'Школа ' || n % 40, 'Иванов', 'confirmed',
         now(), now(), 'admin'
       FROM generate_series(1, $2::int) AS n`,
      [TOURNAMENT, teams],
    );
    for (const id of [RUNNING, ...FINISHED]) {
      await sql.query(
        `INSERT INTO activities (id, tournament_id, name, type, status, created_at, created_by)
         VALUES ($1, $2, $1, 'crosses', $3, now(), 'author')`,
        [id, TOURNAMENT, id === RUNNING ? 'running' : 'finished'],
      );
      await sql.query(
        `INSERT INTO team_scores (activity_id, team_id, tournament_id, points, tasks)
         SELECT $1, id, $2, $3, $4 FROM teams`,
        [id, TOURNAMENT, result.total, JSON.stringify(result.tasks)],
      );
    }
    await sql.query(
      `INSERT INTO activity_tasks (activity_id, activity_type, code, position, statement, answer, version)
       VALUES ($1, 'crosses', $2, 1, 'Задача', 'Ответ', 1)`,
      [RUNNING, JUDGED_TASK],
    );
    for (const { taskCode, verdict } of [...checked, { taskCode: JUDGED_TASK, verdict: null }])
      await sql.query(
        `INSERT INTO review_items (sheet_id, tournament_id, activity_id, team_id, blank_code, task_code, photo_id,
           submitted_at, reviewer_id, verdict, checked_at)
         SELECT id || '/' || $3, $1, $2, id, 'answer', $3, id || '/' || $3, now(),
           CASE WHEN $4::text IS NULL THEN NULL ELSE 'jury' END, $4, CASE WHEN $4 IS NULL THEN NULL ELSE now() END
         FROM teams`,
        [TOURNAMENT, RUNNING, taskCode, verdict],
      );
  });
  return score('crosses', {}, [...checked, { blankCode: 'answer', taskCode: JUDGED_TASK, verdict: 'correct' }]).total;
}

function reviewsOn(database) {
  const store = new PostgresReviewStore(database, (sql) => ({
    tasks: new PostgresActivityReviewTasks(sql),
    photos: { issuePhotoReadLink: async (photoId) => photoId },
    scoring: postgresTeamScoring(sql),
  }));
  return new ReviewService(store, { newId: randomUUID, now: () => new Date().toISOString() });
}

async function judge(reviews, teamId) {
  const actor = { actorId: 'jury', tournamentId: TOURNAMENT, activityId: RUNNING };
  const { card } = await reviews.next({ ...actor, teamIds: [teamId], taskCodes: [JUDGED_TASK] });
  await reviews.checkAndTakeNext({
    ...actor,
    sheetId: card.sheetId,
    verdict: 'correct',
    teamIds: ['nobody'],
    taskCodes: undefined,
  });
  return performance.now();
}

const quantile = (values, part) => {
  const sorted = [...values].sort((a, b) => a - b);
  return +sorted[Math.floor((sorted.length - 1) * part)].toFixed(1);
};

function setting(name, fallback, max) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 1 || value > max) throw new Error(`${name} must be an integer 1..${max}`);
  return value;
}

async function measure() {
  const teams = setting('LOAD_TEAMS', 500, 2000);
  const viewers = setting('LOAD_VIEWERS', 50, 500);
  const seconds = setting('LOAD_SECONDS', 15, 300);
  const schema = `load_${randomUUID().replaceAll('-', '')}`;
  const owner = open('public', 1);
  await owner.migrate(`CREATE SCHEMA ${schema}`);
  const database = open(schema, 2);
  const server = fork(fileURLToPath(import.meta.url), ['serve', schema]);
  const message = () => new Promise((resolve) => server.once('message', resolve));
  try {
    const { port } = await message();
    const pointsAfter = await seed(database, teams);
    const queries = async () => {
      const answer = message();
      server.send('queries');
      return (await answer).queries;
    };
    const read = async (path) => {
      const response = await fetch(`http://127.0.0.1:${port}${path}`);
      const text = await response.text();
      if (response.status !== 200) throw new Error(`${response.status} ${text}`);
      return text;
    };
    const bytes = { game: (await read(PATHS.game)).length, tournament: (await read(PATHS.tournament)).length };
    const before = await queries();
    const started = performance.now();
    const until = started + seconds * 1000;
    const latencies = { game: [], tournament: [] };
    let requests = 0;
    const viewer = async (index) => {
      await delay((index * 1000) / viewers);
      while (performance.now() < until) {
        const began = performance.now();
        for (const kind of ['game', 'tournament']) {
          const asked = performance.now();
          await read(PATHS[kind]);
          requests++;
          latencies[kind].push(performance.now() - asked);
        }
        await delay(Math.max(0, 1000 - (performance.now() - began)));
      }
    };
    const shown = [];
    let late = 0;
    const jury = async () => {
      const reviews = reviewsOn(database);
      for (let team = 1; team <= teams && performance.now() < until; team++) {
        const teamId = `team-${String(team).padStart(4, '0')}`;
        const saved = await judge(reviews, teamId);
        for (;;) {
          const table = JSON.parse(await read(PATHS.game));
          requests++;
          if (table.items.find((item) => item.teamId === teamId).points === pointsAfter) break;
          late++;
        }
        shown.push(performance.now() - saved);
        await delay(500);
      }
    };
    await Promise.all([jury(), ...Array.from({ length: viewers }, (_, index) => viewer(index))]);
    const elapsed = (performance.now() - started) / 1000;
    const sql = (await queries()) - before;
    console.log(
      JSON.stringify(
        {
          teams,
          viewers,
          seconds: +elapsed.toFixed(1),
          requests,
          requestsPerSecond: +(requests / elapsed).toFixed(1),
          gameTable: { p50Ms: quantile(latencies.game, 0.5), p95Ms: quantile(latencies.game, 0.95), chars: bytes.game },
          tournamentTable: {
            p50Ms: quantile(latencies.tournament, 0.5),
            p95Ms: quantile(latencies.tournament, 0.95),
            chars: bytes.tournament,
          },
          sqlQueries: sql,
          sqlPerRequest: +(sql / requests).toFixed(2),
          verdicts: shown.length,
          verdictShownMs: { p50: quantile(shown, 0.5), p95: quantile(shown, 0.95), max: quantile(shown, 1) },
          responsesWithoutSavedVerdict: late,
        },
        null,
        2,
      ),
    );
  } finally {
    server.kill();
    await database.close();
    await owner.migrate(`DROP SCHEMA ${schema} CASCADE`);
    await owner.close();
  }
}

if (process.argv[2] === 'serve') await serve(process.argv[3]);
else await measure();
