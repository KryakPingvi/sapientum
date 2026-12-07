import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { migrate } from './database.mjs';
import {
  IntakeService,
  JoseIntakeTokens,
  OutboxDispatcher,
  PostgresIntakeStore,
  HttpTournamentSheets,
  createIntakeRoutes,
} from '../../apps/api/dist/src/modules/intake/index.js';

export async function createIntakeService(
  database,
  { sheetKey, issuer, tournamentUrls, serviceKey, clockShiftMs = 0 },
) {
  await migrate(database, ['010-intake.sql']);
  const store = new PostgresIntakeStore(database);
  const now = () => new Date(Date.now() + clockShiftMs);
  const intake = new IntakeService(store, new JoseIntakeTokens(sheetKey, issuer), { newId: randomUUID, now });
  const dispatcher = new OutboxDispatcher(store, new HttpTournamentSheets(tournamentUrls, serviceKey), now);
  return { routes: createIntakeRoutes(intake), dispatcher };
}

export async function runOutbox(dispatcher, signal, pollMs = 500) {
  while (!signal.aborted) {
    let claimed = 0;
    try {
      const report = await dispatcher.dispatchOnce();
      claimed = report.accepted + report.rejected + report.failed;
      if (claimed > 0) console.log(`intake outbox ${JSON.stringify(report)}`);
    } catch (error) {
      console.error('Intake outbox failed:', error.message);
    }
    if (claimed === 0) await delay(pollMs, undefined, { signal }).catch(() => {});
  }
}
