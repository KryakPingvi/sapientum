import { randomBytes, timingSafeEqual } from 'node:crypto';
import { passwordDigest, loginGuard } from '../dev-security.mjs';
import { migrate } from './database.mjs';
import {
  SessionService,
  JoseAccessTokens,
  PostgresSessionStore,
  secureSessionRuntime,
  createSessionRoutes,
} from '../../apps/api/dist/src/modules/auth/index.js';

const DEMO_ACCOUNTS = ['organizer', 'leader', 'jury', 'author', 'rep'];

async function seedDemoAccounts(database) {
  await database.migrate(
    `CREATE TABLE IF NOT EXISTS demo_accounts (id TEXT PRIMARY KEY, salt TEXT NOT NULL, password_hash TEXT NOT NULL);
     CREATE TABLE IF NOT EXISTS demo_login_windows (key TEXT PRIMARY KEY, started_at TIMESTAMPTZ NOT NULL, hits INTEGER NOT NULL);`,
  );
  await database.transaction(async (sql) => {
    for (const id of DEMO_ACCOUNTS) {
      const salt = randomBytes(16).toString('hex');
      await sql.query('INSERT INTO demo_accounts VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [
        id,
        salt,
        (await passwordDigest('demo12345', salt)).toString('hex'),
      ]);
    }
  });
}

function demoCredentials(database) {
  return {
    verify: async (login, password) => {
      const row = await database.transaction(async (sql) => {
        const { rows } = await sql.query('SELECT * FROM demo_accounts WHERE id=$1', [login]);
        return rows[0];
      });
      const digest = await passwordDigest(password, row?.salt ?? 'missing-account');
      return row && timingSafeEqual(digest, Buffer.from(row.password_hash, 'hex')) ? row.id : null;
    },
  };
}

function countedTouches(store, activity) {
  return {
    run: (operation) =>
      store.run((context) =>
        operation({
          ...context,
          sessions: Object.assign(Object.create(context.sessions), {
            touch: async (...args) => {
              await context.sessions.touch(...args);
              activity.sessionRowUpdates++;
            },
          }),
        }),
      ),
  };
}

export async function createIdentityService(database, { jwtKey }) {
  await migrate(database, ['003-sessions.sql', '004-session-maintenance.sql']);
  await seedDemoAccounts(database);
  const activity = { sessionRowUpdates: 0 };
  const store = new PostgresSessionStore(database, (sql) => ({
    isEnabled: async (id) => (await sql.query('SELECT 1 FROM demo_accounts WHERE id=$1', [id])).rowCount === 1,
  }));
  const sessions = new SessionService(
    countedTouches(store, activity),
    demoCredentials(database),
    new JoseAccessTokens(jwtKey, 'sapientum-demo', 'sapientum-demo'),
    secureSessionRuntime,
  );
  const routes = createSessionRoutes(sessions);
  const guardedLogin = loginGuard(database);
  const cleanup = setInterval(
    () => sessions.purgeEnded().catch((error) => console.error('Session cleanup failed:', error.message)),
    60000,
  );
  cleanup.unref();
  return {
    activity,
    authenticate: (accessToken) => sessions.authenticate(accessToken),
    accountExists: (id) =>
      database.transaction(
        async (sql) => (await sql.query('SELECT 1 FROM demo_accounts WHERE id=$1', [id])).rowCount === 1,
      ),
    route: (request) =>
      new URL(request.url, 'http://localhost').pathname === '/auth/login' && request.method === 'POST'
        ? guardedLogin(request, () => routes(request))
        : routes(request),
  };
}
