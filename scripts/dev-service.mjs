import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { PostgresDatabase } from '../apps/api/dist/src/infrastructure/postgres.js';
import { createIdentityService } from './stand/identity-service.mjs';
import { createIdentityHandler } from './stand/identity-http.mjs';
import { createIdentityClient } from './stand/identity-client.mjs';
import { GAMES, SHEET_ISSUER, createTournamentService } from './stand/tournament-service.mjs';
import { createTournamentHandler } from './stand/tournament-http.mjs';
import { createIntakeService, runClockWatch, runOutbox } from './stand/intake-service.mjs';
import { MAX_UPLOADS_IN_FLIGHT, createIntakeHandler } from './stand/intake-http.mjs';

const requireKey = (name) => {
  const value = process.env[name];
  if (!value || value.length < 32) throw new Error(`${name} (32+ characters) is required`);
  return value;
};
const poolMax = Number(process.env.DEMO_POOL_MAX ?? 10);
if (!Number.isSafeInteger(poolMax) || poolMax < 1 || poolMax > 50) throw new Error('DEMO_POOL_MAX must be 1..50');
const identityOrigin = process.env.DEMO_AUTH_URL ?? 'http://127.0.0.1:3001';
const tournamentOrigins = (process.env.DEMO_TOURNAMENT_URLS ?? 'http://127.0.0.1:3000,http://127.0.0.1:3002').split(
  ',',
);
const intakeUrls = (process.env.DEMO_INTAKE_URLS ?? 'http://127.0.0.1:3003,http://127.0.0.1:3004').split(',');
const sheetKey = () => Buffer.from(requireKey('DEMO_SHEET_KEY_BASE64'), 'base64');
const checkRun = process.env.DEMO_CHECK_RUN;
if (checkRun !== undefined && !/^check-run-[0-9a-f]{8}$/.test(checkRun))
  throw new Error('DEMO_CHECK_RUN must be check-run-<8 hex digits>');
const games = checkRun ? [...GAMES, [checkRun, 'Прогон межпроцессной проверки']] : GAMES;

const services = {
  auth: {
    ports: [3001],
    database: 'postgres://postgres:postgres@127.0.0.1:15434/sapientum_identity',
    start: async (database) => {
      const jwtKey = process.env.DEMO_JWT_KEY_BASE64
        ? Buffer.from(process.env.DEMO_JWT_KEY_BASE64, 'base64')
        : randomBytes(32);
      return {
        handler: createIdentityHandler(
          await createIdentityService(database, { jwtKey }),
          requireKey('DEMO_SERVICE_KEY'),
        ),
      };
    },
  },
  tournament: {
    ports: [3000, 3002],
    database: 'postgres://postgres:postgres@127.0.0.1:15435/sapientum_tournament',
    start: async (database, port) => {
      const identity = createIdentityClient({ origin: identityOrigin, serviceKey: requireKey('DEMO_SERVICE_KEY') });
      const tournament = await createTournamentService(
        database,
        identity,
        {
          sheetKey: sheetKey(),
          intakeServiceKey: requireKey('DEMO_INTAKE_SERVICE_KEY'),
        },
        games,
      );
      return { handler: await createTournamentHandler(tournament, identity, port, { intakeUrls }) };
    },
  },
  intake: {
    ports: [3003, 3004],
    database: 'postgres://postgres:postgres@127.0.0.1:15436/sapientum_intake',
    start: async (database) => {
      const intake = await createIntakeService(database, {
        sheetKey: sheetKey(),
        issuer: SHEET_ISSUER,
        tournamentUrls: tournamentOrigins,
        serviceKey: requireKey('DEMO_INTAKE_SERVICE_KEY'),
        clockShiftMs: Number(process.env.DEMO_INTAKE_CLOCK_SHIFT_MS ?? 0),
      });
      const background = new AbortController();
      const loops = [runClockWatch(intake.clocks, background.signal)];
      if (process.env.DEMO_INTAKE_DELIVERY !== 'off') loops.push(runOutbox(intake.dispatcher, background.signal));
      const maxUploads = Number(process.env.DEMO_INTAKE_MAX_UPLOADS ?? MAX_UPLOADS_IN_FLIGHT);
      if (!Number.isSafeInteger(maxUploads) || maxUploads < 1 || maxUploads > 64)
        throw new Error('DEMO_INTAKE_MAX_UPLOADS must be 1..64');
      return {
        handler: createIntakeHandler(intake.routes, {
          pageOrigins: tournamentOrigins,
          maxUploads,
          internal: intake.internal,
        }),
        stop: async () => {
          background.abort();
          await Promise.all(loops);
        },
      };
    },
  },
};

const role = process.argv[2];
if (!Object.hasOwn(services, role ?? '')) throw new Error(`Choose ${Object.keys(services).join(', ')}`);
const service = services[role];
const port = Number(process.env.DEMO_PORT ?? service.ports[0]);
if (!service.ports.includes(port)) throw new Error(`${role} listens on ${service.ports.join(' or ')}`);
const database = new PostgresDatabase({
  max: poolMax,
  connectionTimeoutMillis: 5000,
  options: '-c statement_timeout=4000 -c lock_timeout=3000',
  connectionString: service.database,
});
const started = await service.start(database, port);
const server = createServer(started.handler);
server.listen(port, '127.0.0.1', () => console.log(`\n${role} PID=${process.pid} http://127.0.0.1:${port} ready`));
server.on('error', async (error) => {
  console.error(error.message);
  await started.stop?.();
  await database.close();
  process.exitCode = 1;
});
for (const signal of ['SIGINT', 'SIGTERM'])
  process.on(signal, () =>
    server.close(async () => {
      await started.stop?.();
      await database.close();
      process.exit(0);
    }),
  );
