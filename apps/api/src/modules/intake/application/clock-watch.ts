import { MAX_CLOCK_SKEW_MS, exceedsSkew, type ClockReading } from '../domain/clock-skew.js';
import { IntakeError } from '../domain/intake-error.js';
import type { TournamentClocks } from './ports.js';

export interface ClockStatus {
  readonly inSync: boolean;
  readonly readings: readonly ClockReading[];
}

export class ClockWatch {
  private last: ClockStatus = { inSync: true, readings: [] };

  constructor(
    private readonly tournament: TournamentClocks,
    private readonly clock: () => Date,
  ) {}

  async check(): Promise<ClockStatus> {
    const readings = await this.tournament.read(this.clock);
    if (readings.length > 0) this.last = { inSync: !readings.every(exceedsSkew), readings };
    return this.last;
  }

  status(): ClockStatus {
    return this.last;
  }

  requireInSync(): void {
    if (!this.last.inSync) {
      throw new IntakeError('CLOCK_SKEW', `Clock differs from the tournament by more than ${MAX_CLOCK_SKEW_MS} ms.`);
    }
  }
}
