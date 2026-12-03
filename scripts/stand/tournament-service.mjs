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
  readPostgresTournamentVisible,
} from '../../apps/api/dist/src/modules/tournaments/index.js';
import {
  ActivityService,
  PostgresActivityStore,
  createActivityRoutes,
} from '../../apps/api/dist/src/modules/activities/index.js';

const raceLostOn = (code) => (error) => {
  if (error?.code !== code) throw error;
};

function tournamentsModule(database, runtime) {
  const tournaments = new TournamentService(new PostgresTournamentStore(database), runtime);
  return {
    migrations: ['005-tournaments.sql'],
    setup: async () => {
      const status = () => database.transaction((sql) => readPostgresTournamentStatus(sql, 'demo'));
      if (!(await status()))
        await tournaments.createDraft({ id: 'demo', name: 'Демотурнир' }).catch(raceLostOn('ALREADY_EXISTS'));
      if ((await status()) !== 'draft') return;
      await tournaments
        .changeStatus({ actorId: 'organizer', tournamentId: 'demo', status: 'registration-opened', expectedVersion: 1 })
        .catch(raceLostOn('VERSION_CONFLICT'));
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
      if (await store.run(async ({ members }) => (await members.countMembers('demo')) === 0)) {
        const appointed = await new AppointFirstAdministrator(store, accounts, runtime)
          .execute({ tournamentId: 'demo', userId: 'organizer', actorId: 'demo-owner' })
          .catch(raceLostOn('ALREADY_INITIALIZED'));
        if (appointed) await staff.add({ tournamentId: 'demo', actorId: 'organizer', userId: 'jury', roles: ['jury'] });
      }
      await staff
        .add({ tournamentId: 'demo', actorId: 'organizer', userId: 'author', roles: ['author'] })
        .catch(raceLostOn('DUPLICATE_MEMBER'));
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
    migrations: ['002-teams.sql', '006-team-blocks.sql'],
    routes: [[/^\/tournaments\/[^/]+\/teams(?:\/|$)/, createTeamRoutes(teams)]],
  };
}

function activitiesModule(database, runtime) {
  const activities = new ActivityService(
    new PostgresActivityStore(database, (sql) => ({
      tournaments: {
        status: (tournamentId) => readPostgresTournamentStatus(sql, tournamentId),
        visible: (tournamentId, viewerId) => readPostgresTournamentVisible(sql, tournamentId, viewerId),
      },
    })),
    runtime,
  );
  return {
    migrations: ['007-activities.sql', '008-activity-status.sql'],
    routes: [[/^\/tournaments\/[^/]+\/activities(?:\/|$)/, createActivityRoutes(activities)]],
  };
}

export async function createTournamentService(database, identity) {
  const runtime = { newId: randomUUID, now: () => new Date().toISOString() };
  const modules = [
    staffModule(database, identity.accounts, runtime),
    tournamentsModule(database, runtime),
    teamsModule(database, identity.accounts, runtime),
    activitiesModule(database, runtime),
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
