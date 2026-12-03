import { randomUUID } from 'node:crypto';
import { migrate } from './database.mjs';
import { withSessionAuthentication } from '../../apps/api/dist/src/modules/auth/index.js';
import {
  StaffService,
  PostgresStaffStore,
  AppointFirstAdministrator,
  createStaffRoutes,
  requirePostgresStaffPermission,
} from '../../apps/api/dist/src/modules/staff/index.js';
import { TeamService, PostgresTeamStore, createTeamRoutes } from '../../apps/api/dist/src/modules/teams/index.js';

function demoTournamentModule(database) {
  return {
    migrations: [],
    setup: () =>
      database.migrate(
        "CREATE TABLE IF NOT EXISTS demo_tournaments (id TEXT PRIMARY KEY, registration_open BOOLEAN NOT NULL); INSERT INTO demo_tournaments VALUES ('demo', true) ON CONFLICT DO NOTHING;",
      ),
    routes: [
      [
        /^\/dev\/registration$/,
        async ({ method, body, principal }) => {
          if (method !== 'POST') return { status: 405, body: { code: 'METHOD_NOT_ALLOWED' } };
          if (!principal) return { status: 401, body: { code: 'UNAUTHENTICATED' } };
          if (typeof body?.open !== 'boolean') return { status: 400, body: { code: 'INVALID_INPUT' } };
          await database.transaction(async (sql) => {
            await requirePostgresStaffPermission(sql, 'demo', principal.userId, 'tournament.manage');
            await sql.query("UPDATE demo_tournaments SET registration_open=$1 WHERE id='demo'", [body.open]);
          });
          return { status: 200, body: { registrationOpen: body.open } };
        },
      ],
    ],
    registrationOpen: () =>
      database.transaction(
        async (sql) =>
          (await sql.query("SELECT registration_open FROM demo_tournaments WHERE id='demo'")).rows[0].registration_open,
      ),
    registration: (sql) => async (id) => {
      const { rows } = await sql.query('SELECT registration_open FROM demo_tournaments WHERE id=$1 FOR SHARE', [id]);
      return rows[0] ? { open: rows[0].registration_open } : null;
    },
  };
}

function staffModule(database, accounts, runtime) {
  const store = new PostgresStaffStore(database);
  const staff = new StaffService(store, accounts, runtime);
  return {
    migrations: ['001-staff.sql'],
    setup: async () => {
      if (!(await store.run(async ({ members }) => (await members.countMembers('demo')) === 0))) return;
      await new AppointFirstAdministrator(store, accounts, runtime).execute({
        tournamentId: 'demo',
        userId: 'organizer',
        actorId: 'demo-owner',
      });
      await staff.add({ tournamentId: 'demo', actorId: 'organizer', userId: 'jury', roles: ['jury'] });
    },
    routes: [[/^\/tournaments\/[^/]+\/staff(?:\/|$)/, createStaffRoutes(staff)]],
  };
}

function teamsModule(database, accounts, runtime, tournaments) {
  const teams = new TeamService(
    new PostgresTeamStore(database, (sql) => ({
      accounts,
      tournaments: { registration: tournaments.registration(sql) },
    })),
    runtime,
  );
  return {
    migrations: ['002-teams.sql'],
    routes: [[/^\/tournaments\/[^/]+\/teams(?:\/|$)/, createTeamRoutes(teams)]],
  };
}

export async function createTournamentService(database, identity) {
  const runtime = { newId: randomUUID, now: () => new Date().toISOString() };
  const tournaments = demoTournamentModule(database);
  const modules = [
    tournaments,
    staffModule(database, identity.accounts, runtime),
    teamsModule(database, identity.accounts, runtime, tournaments),
  ];
  await migrate(
    database,
    modules.flatMap((module) => module.migrations),
  );
  for (const module of modules) await module.setup?.();
  const routes = modules
    .flatMap((module) => module.routes)
    .map(([pattern, handler]) => [pattern, withSessionAuthentication(identity.authenticator, handler)]);
  return {
    registrationOpen: tournaments.registrationOpen,
    find: (path) => routes.find(([pattern]) => pattern.test(path))?.[1] ?? null,
  };
}
