import {
  MAX_CLOCK_SKEW_MS,
  clockState,
  earliestTournamentTime,
  type ClockReading,
  type ClockState,
} from '../domain/clock-skew.js';
import { IntakeError } from '../domain/intake-error.js';
import type { TournamentClocks, UploadClock } from './ports.js';

export interface ClockStatus {
  readonly state: ClockState;
  readonly readings: readonly ClockReading[];
}

export class ClockWatch implements UploadClock {
  private readings: readonly ClockReading[] = [];

  constructor(
    private readonly tournament: TournamentClocks,
    private readonly clock: () => Date,
  ) {}

  async check(): Promise<ClockStatus> {
    const readings = await this.tournament.read(this.clock);
    if (readings.length > 0 || clockState(this.readings) !== 'skewed') this.readings = readings;
    return this.status();
  }

  status(): ClockStatus {
    return { state: clockState(this.readings), readings: this.readings };
  }

  earliest(at: Date): Date {
    if (clockState(this.readings) === 'skewed') {
      throw new IntakeError('CLOCK_SKEW', `Clock differs from the tournament by more than ${MAX_CLOCK_SKEW_MS} ms.`);
    }
    return earliestTournamentTime(at, this.readings);
  }
}
