import { randomUUID } from 'node:crypto';
import { migrate } from './database.mjs';
import { withSessionAuthentication } from '../../apps/api/dist/src/modules/auth/index.js';
import {
  StaffService,
  PostgresStaffStore,
  AppointFirstAdministrator,
  createStaffRoutes,
} from '../../apps/api/dist/src/modules/staff/index.js';
import { TeamService, PostgresTeamStore, createTeamRoutes } from '../../apps/api/dist/src/modules/teams/index.js';
import {
  PostgresTournamentRegistration,
  PostgresTournamentStore,
  TournamentService,
  createTournamentRoutes,
  readPostgresTournamentStatus,
} from '../../apps/api/dist/src/modules/tournaments/index.js';

function tournamentsModule(database, runtime) {
  const tournaments = new TournamentService(new PostgresTournamentStore(database), runtime);
  return {
    migrations: ['005-tournaments.sql'],
    setup: async () => {
      if (await database.transaction((sql) => readPostgresTournamentStatus(sql, 'demo'))) return;
      await tournaments.createDraft({ id: 'demo', name: 'Демотурнир' });
      await tournaments.changeStatus({ actorId: 'organizer', tournamentId: 'demo', status: 'registration-opened' });
    },
    routes: [[/^\/tournaments\/[^/]+(?:\/status)?$/, createTournamentRoutes(tournaments)]],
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

function teamsModule(database, accounts, runtime) {
  const teams = new TeamService(
    new PostgresTeamStore(database, (sql) => ({ accounts, tournaments: new PostgresTournamentRegistration(sql) })),
    runtime,
  );
  return {
    migrations: ['002-teams.sql'],
    routes: [[/^\/tournaments\/[^/]+\/teams(?:\/|$)/, createTeamRoutes(teams)]],
  };
}

export async function createTournamentService(database, identity) {
  const runtime = { newId: randomUUID, now: () => new Date().toISOString() };
  const modules = [
    staffModule(database, identity.accounts, runtime),
    tournamentsModule(database, runtime),
    teamsModule(database, identity.accounts, runtime),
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
    find: (path) => routes.find(([pattern]) => pattern.test(path))?.[1] ?? null,
  };
}
