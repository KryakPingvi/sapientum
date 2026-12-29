import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { migrate } from './database.mjs';
import {
  ClockWatch,
  DeliveryControl,
  HttpTournamentClocks,
  HttpTournamentSheets,
  IntakeService,
  JoseIntakeTokens,
  OutboxDispatcher,
  PostgresIntakeStore,
  TournamentClient,
  createIntakeRoutes,
  createInternalDeliveryRoutes,
} from '../../apps/api/dist/src/modules/intake/index.js';

export const intakeMigrations = [
  '010-intake.sql',
  '018-intake-stalled.sql',
  '020-intake-claims.sql',
  '021-intake-uploads.sql',
];

export async function createIntakeService(
  database,
  { sheetKey, issuer, tournamentUrls, serviceKey, clockShiftMs = 0 },
) {
  await migrate(database, intakeMigrations);
  const store = new PostgresIntakeStore(database);
  const now = () => new Date(Date.now() + clockShiftMs);
  const client = new TournamentClient(tournamentUrls, serviceKey);
  const clocks = new ClockWatch(new HttpTournamentClocks(client), now);
  await clocks.check();
  const intake = new IntakeService(store, new JoseIntakeTokens(sheetKey, issuer), { newId: randomUUID, now }, clocks);
  return {
    routes: createIntakeRoutes(intake),
    internal: createInternalDeliveryRoutes(new DeliveryControl(store), clocks, serviceKey),
    dispatcher: new OutboxDispatcher(store, new HttpTournamentSheets(client, now)),
    clocks,
  };
}

export async function runOutbox(dispatcher, signal, pollMs = 500) {
  while (!signal.aborted) {
    let claimed = 0;
    try {
      const report = await dispatcher.dispatchOnce();
      claimed = report.accepted + report.rejected + report.failed + report.stalled + report.superseded;
      if (claimed > 0) console.log(`intake outbox ${JSON.stringify(report)}`);
    } catch (error) {
      console.error('Intake outbox failed:', error.message);
    }
    if (claimed === 0) await delay(pollMs, undefined, { signal }).catch(() => {});
  }
}

export async function runClockWatch(clocks, signal, { everyMs = 10_000, untilFirstMs = 1000 } = {}) {
  let known = clocks.status();
  while (!signal.aborted) {
    await delay(known.readings.length > 0 ? everyMs : untilFirstMs, undefined, { signal }).catch(() => {});
    if (signal.aborted) return;
    const status = await clocks.check();
    if (status.state !== known.state) console.warn(`intake clock ${JSON.stringify(status)}`);
    known = status;
  }
}
