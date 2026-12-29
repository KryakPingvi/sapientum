import { randomUUID } from 'node:crypto';
import { databaseClock } from '../../apps/api/dist/src/infrastructure/postgres.js';
import { migrate } from './database.mjs';
import { withSessionAuthentication } from '../../apps/api/dist/src/modules/auth/index.js';
import {
  StaffService,
  PostgresStaffStore,
  AppointFirstAdministrator,
  createStaffRoutes,
} from '../../apps/api/dist/src/modules/staff/index.js';
import {
  TeamService,
  PostgresTeamStore,
  createTeamRoutes,
  postgresTeamCanPlay,
} from '../../apps/api/dist/src/modules/teams/index.js';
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
  PostgresActivityIntake,
  PostgresTournamentActivities,
  PostgresActivityReviewTasks,
  PostgresActivityStore,
  createActivityRoutes,
  demoTaskBank,
} from '../../apps/api/dist/src/modules/activities/index.js';
import {
  JoseUploadTickets,
  PhotoReadLinks,
  PostgresSheetHistory,
  PostgresSubmissionStore,
  SubmissionService,
  createInternalClockRoute,
  createInternalSheetRoutes,
  createSubmissionRoutes,
} from '../../apps/api/dist/src/modules/submissions/index.js';
import {
  PostgresReviewQueue,
  PostgresReviewStore,
  PostgresReviewVerdicts,
  ReviewService,
  createReviewRoutes,
} from '../../apps/api/dist/src/modules/reviews/index.js';
import {
  PostgresResultsStore,
  ResultsService,
  createResultsRoutes,
  postgresTeamScoring,
} from '../../apps/api/dist/src/modules/results/index.js';
import {
  BrowserPrinter,
  PostgresPrintStore,
  PrintService,
  createPrintRoutes,
} from '../../apps/api/dist/src/modules/printing/index.js';

export const SHEET_ISSUER = 'sapientum-tournament';
export const GAMES = [
  ['game', 'Демоигра'],
  ['check-game', 'Игра межпроцессной проверки'],
];
const TEAM_NAMES = ['Алгоритм', 'Гипотеза', 'Лемма'];

const raceLostOn =
  (...codes) =>
  (error) => {
    if (!codes.includes(error?.code)) throw error;
  };

function tournamentsModule(database, runtime) {
  const tournaments = new TournamentService(
    new PostgresTournamentStore(database, (sql) => ({ activities: new PostgresTournamentActivities(sql) })),
    runtime,
  );
  return {
    tournaments,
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
    store,
    staff,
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
    routes: [
      [/^\/tournaments\/[^/]+\/staff(?:\/|$)/, createStaffRoutes(staff)],
      [
        /^\/tournaments\/[^/]+\/viewer$/,
        async ({ method, url, principal }) => {
          if (method !== 'GET') return { status: 405, body: { code: 'METHOD_NOT_ALLOWED' } };
          if (!principal) return { status: 200, body: { userId: null, roles: [] } };
          const id = new URL(url, 'http://localhost').pathname.split('/')[2];
          const member = await store.run(async ({ members }) =>
            (await members.findByUser(id, principal.userId))?.snapshot(),
          );
          return {
            status: 200,
            body: { userId: principal.userId, roles: member?.status === 'active' ? member.roles : [] },
          };
        },
      ],
    ],
  };
}

function teamsModule(database, accounts, runtime) {
  const store = new PostgresTeamStore(database, (sql) => ({
    accounts,
    tournaments: new PostgresTournamentRegistration(sql),
  }));
  return {
    store,
    migrations: ['002-teams.sql', '006-team-blocks.sql'],
    routes: [[/^\/tournaments\/[^/]+\/teams(?:\/|$)/, createTeamRoutes(new TeamService(store, runtime))]],
  };
}

function activitiesModule(database, runtime) {
  const store = new PostgresActivityStore(database, (sql) => ({
    bank: demoTaskBank,
    tournaments: {
      status: (tournamentId) => readPostgresTournamentStatus(sql, tournamentId),
      visible: (tournamentId, viewerId) => readPostgresTournamentVisible(sql, tournamentId, viewerId),
    },
  }));
  return {
    store,
    migrations: [
      '007-activities.sql',
      '008-activity-status.sql',
      '012-activity-finish-bonuses.sql',
      '015-labyrinth.sql',
      '017-task-bank.sql',
    ],
    routes: [[/^\/tournaments\/[^/]+\/activities(?:\/|$)/, createActivityRoutes(new ActivityService(store, runtime))]],
  };
}

function sheetsModule(database, sheets) {
  const submissions = new SubmissionService(
    new PostgresSubmissionStore(database, (sql) => ({
      tournaments: { status: (tournamentId) => readPostgresTournamentStatus(sql, tournamentId) },
      teams: { canPlay: (tournamentId, teamId) => postgresTeamCanPlay(sql, tournamentId, teamId) },
      activities: new PostgresActivityIntake(sql),
      history: new PostgresSheetHistory(sql, new PostgresReviewVerdicts(sql)),
      reviewQueue: new PostgresReviewQueue(sql),
    })),
    new JoseUploadTickets(sheets.sheetKey, SHEET_ISSUER),
    { newId: randomUUID, now: () => new Date() },
  );
  return {
    migrations: [
      '009-answer-sheets.sql',
      '014-sheet-activity-finished.sql',
      '016-sheet-photo-conflict.sql',
      '022-reservation-order.sql',
    ],
    routes: [
      [/^\/tournaments\/[^/]+\/(?:activities\/[^/]+\/sheets|sheets\/mine)$/, createSubmissionRoutes(submissions)],
    ],
    internal: [
      [/^\/internal\/sheets\//, createInternalSheetRoutes(submissions, sheets.intakeServiceKey)],
      [/^\/internal\/clock$/, createInternalClockRoute(() => database.read(databaseClock), sheets.intakeServiceKey)],
    ],
  };
}

function reviewsModule(database, runtime, sheets) {
  const photos = new PhotoReadLinks(sheets.sheetKey, SHEET_ISSUER);
  const store = new PostgresReviewStore(database, (sql) => ({
    tasks: new PostgresActivityReviewTasks(sql),
    photos,
    scoring: postgresTeamScoring(sql),
  }));
  return {
    migrations: ['011-review-queue.sql'],
    routes: [[/^\/tournaments\/[^/]+\/reviews(?:\/|$)/, createReviewRoutes(new ReviewService(store, runtime))]],
  };
}

function printingModule(database) {
  const service = new PrintService(new PostgresPrintStore(database), new BrowserPrinter());
  return {
    migrations: [],
    routes: [[/^\/tournaments\/[^/]+\/activities\/[^/]+\/print\/(?:tasks|blanks)$/, createPrintRoutes(service)]],
  };
}

function resultsModule(database) {
  return {
    migrations: ['013-results.sql', '019-results-version.sql'],
    routes: [
      [
        /^\/tournaments\/[^/]+\/(?:results(?:\/|$)|activities\/[^/]+\/results$)/,
        createResultsRoutes(new ResultsService(new PostgresResultsStore(database))),
      ],
    ],
  };
}

const DEMO_ACTIVITIES = [
  ['bonuses', 'Бонусы'],
  ['domino', 'Домино'],
  ['crosses', 'Крестики-нолики'],
  ['labyrinth', 'Лабиринт'],
];

function bonusDigitSum(code) {
  return (Number(code[0]) - 3) * 8 + Number(code.slice(2)) + 1;
}

function demoTask(sum) {
  let count = 0;
  for (let number = 100; number < 1000; number++)
    if ([...String(number)].reduce((total, digit) => total + Number(digit), 0) === sum) count++;
  return {
    statement: `Сколько существует трёхзначных чисел с суммой цифр ${sum}?`,
    answer: `${count}`,
  };
}

function withId(runtime, id) {
  return { ...runtime, newId: () => id };
}

async function seedGame(game, title, runtime, { tournaments, staff, staffStore, teamStore, activityStore, accounts }) {
  const read = () => tournaments.getPublic(game, 'organizer').catch(raceLostOn('NOT_FOUND'));
  const move = async (from, to) => {
    const tournament = await read();
    if (tournament?.status !== from) return;
    await tournaments
      .changeStatus({ actorId: 'organizer', tournamentId: game, status: to, expectedVersion: tournament.version })
      .catch(raceLostOn('VERSION_CONFLICT', 'INVALID_TRANSITION'));
  };
  const created = await tournaments.createDraft({ id: game, name: title }).catch(raceLostOn('ALREADY_EXISTS'));
  if (!created) return;
  await new AppointFirstAdministrator(staffStore, accounts, runtime)
    .execute({ tournamentId: game, userId: 'organizer', actorId: 'demo-owner' })
    .catch(raceLostOn('ALREADY_INITIALIZED'));
  for (const [userId, role] of [
    ['jury', 'jury'],
    ['author', 'author'],
    ['rep', 'representative'],
  ])
    await staff
      .add({ tournamentId: game, actorId: 'organizer', userId, roles: [role] })
      .catch(raceLostOn('DUPLICATE_MEMBER'));
  await move('draft', 'registration-opened');
  if ((await read()).status === 'registration-opened') {
    for (const [index, name] of TEAM_NAMES.entries()) {
      const id = `${game}-team-${index + 1}`;
      await new TeamService(teamStore, withId(runtime, id))
        .submit({ actorId: 'leader', tournamentId: game, name, organization: 'Школа 57', leaderName: 'Ирина Петрова' })
        .catch(raceLostOn('DUPLICATE_NAME', '23505', 'REGISTRATION_CLOSED', 'TOURNAMENT_FINISHED'));
      await new TeamService(teamStore, runtime)
        .confirm({ actorId: 'organizer', tournamentId: game, teamId: id })
        .catch(raceLostOn('ALREADY_CONFIRMED', 'NOT_FOUND', 'TOURNAMENT_FINISHED'));
    }
  }
  await move('registration-opened', 'registration-closed');
  await move('registration-closed', 'started');
  for (const [type, name] of DEMO_ACTIVITIES) await seedActivity(game, type, name, runtime, activityStore);
}

async function seedActivity(game, type, name, runtime, activityStore) {
  const activityId = `${game}-${type}`;
  const activities = new ActivityService(activityStore, withId(runtime, activityId));
  await activities
    .create({ actorId: 'organizer', tournamentId: game, name, type })
    .catch(raceLostOn('23505', 'TOURNAMENT_FINISHED'));
  const target = { tournamentId: game, activityId };
  const card = await activities.getWithTasks({ ...target, actorId: 'author' }).catch(raceLostOn('NOT_FOUND'));
  if (card?.status !== 'draft') return;
  for (const [index, task] of card.tasks.entries()) {
    if (task.statement !== null) continue;
    await activities
      .writeTask({
        ...target,
        actorId: 'author',
        code: task.code,
        ...demoTask(type === 'bonuses' ? bonusDigitSum(task.code) : (index % 26) + 2),
        expectedVersion: task.version,
      })
      .catch(raceLostOn('VERSION_CONFLICT', 'NOT_DRAFT'));
  }
  await activities
    .changeStatus({ ...target, actorId: 'author', status: 'planned' })
    .catch(raceLostOn('INVALID_TRANSITION'));
  await activities
    .changeStatus({ ...target, actorId: 'organizer', status: 'running' })
    .catch(raceLostOn('INVALID_TRANSITION', 'TOURNAMENT_NOT_STARTED', 'TOURNAMENT_FINISHED'));
}

export async function createTournamentService(database, identity, sheets, games = GAMES) {
  const runtime = { newId: randomUUID, now: () => new Date().toISOString() };
  const staff = staffModule(database, identity.accounts, runtime);
  const tournaments = tournamentsModule(database, runtime);
  const teams = teamsModule(database, identity.accounts, runtime);
  const activities = activitiesModule(database, runtime);
  const modules = [
    staff,
    tournaments,
    teams,
    sheetsModule(database, sheets),
    printingModule(database),
    resultsModule(database),
    activities,
    reviewsModule(database, runtime, sheets),
  ];
  await migrate(database, modules.flatMap((module) => module.migrations).sort());
  for (const module of modules) await module.setup?.();
  for (const [game, title] of games)
    await seedGame(game, title, runtime, {
      tournaments: tournaments.tournaments,
      staff: staff.staff,
      staffStore: staff.store,
      teamStore: teams.store,
      activityStore: activities.store,
      accounts: identity.accounts,
    });
  const routes = modules
    .flatMap((module) => module.routes)
    .map(([pattern, handler]) => [pattern, withSessionAuthentication(identity.authenticator, handler)]);
  const internal = modules.flatMap((module) => module.internal ?? []);
  return {
    find: (path) => routes.find(([pattern]) => pattern.test(path))?.[1] ?? null,
    internal: (path) => internal.find(([pattern]) => pattern.test(path))?.[1] ?? null,
  };
}
