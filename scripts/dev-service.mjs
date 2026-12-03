import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { PostgresDatabase } from '../apps/api/dist/src/infrastructure/postgres.js';
import { createIdentityService } from './stand/identity-service.mjs';
import { createIdentityHandler } from './stand/identity-http.mjs';
import { createIdentityClient } from './stand/identity-client.mjs';
import { createTournamentService } from './stand/tournament-service.mjs';
import { createTournamentHandler } from './stand/tournament-http.mjs';

const serviceKey = process.env.DEMO_SERVICE_KEY;
if (!serviceKey || serviceKey.length < 32) throw new Error('DEMO_SERVICE_KEY (32+ characters) is required');
const poolMax = Number(process.env.DEMO_POOL_MAX ?? 10);
if (!Number.isSafeInteger(poolMax) || poolMax < 1 || poolMax > 50) throw new Error('DEMO_POOL_MAX must be 1..50');
const identityOrigin = process.env.DEMO_AUTH_URL ?? 'http://127.0.0.1:3001';

const services = {
  auth: {
    ports: [3001],
    database: 'postgres://postgres:postgres@127.0.0.1:55434/sapientum_identity',
    start: async (database) => {
      const jwtKey = process.env.DEMO_JWT_KEY_BASE64
        ? Buffer.from(process.env.DEMO_JWT_KEY_BASE64, 'base64')
        : randomBytes(32);
      return createIdentityHandler(await createIdentityService(database, { jwtKey }), serviceKey);
    },
  },
  tournament: {
    ports: [3000, 3002],
    database: 'postgres://postgres:postgres@127.0.0.1:55435/sapientum_tournament',
    start: async (database, port) => {
      const identity = createIdentityClient({ origin: identityOrigin, serviceKey });
      return createTournamentHandler(await createTournamentService(database, identity), identity, port);
    },
  },
};

const role = process.argv[2];
if (!Object.hasOwn(services, role ?? '')) throw new Error(`Choose ${Object.keys(services).join(' or ')}`);
const service = services[role];
const port = Number(process.env.DEMO_PORT ?? service.ports[0]);
if (!service.ports.includes(port)) throw new Error(`${role} listens on ${service.ports.join(' or ')}`);
const database = new PostgresDatabase({
  max: poolMax,
  connectionTimeoutMillis: 1000,
  options: '-c statement_timeout=4000 -c lock_timeout=3000',
  connectionString: service.database,
});
const server = createServer(await service.start(database, port));
server.listen(port, '127.0.0.1', () => console.log(`\n${role} PID=${process.pid} http://127.0.0.1:${port} ready`));
server.on('error', async (error) => {
  console.error(error.message);
  await database.close();
  process.exitCode = 1;
});
for (const signal of ['SIGINT', 'SIGTERM'])
  process.on(signal, () =>
    server.close(async () => {
      await database.close();
      process.exit(0);
    }),
  );
