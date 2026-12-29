export const MAX_CLOCK_SKEW_MS = 1000;

export interface ClockReading {
  readonly offsetMs: number;
  readonly errorMs: number;
}

export type ClockState = 'confirmed' | 'uncertain' | 'skewed';

const NOT_MEASURED: ClockReading = { offsetMs: 0, errorMs: MAX_CLOCK_SKEW_MS };

export function readClock(input: { askedAt: Date; tournamentAt: Date; answeredAt: Date }): ClockReading {
  const asked = input.askedAt.getTime();
  const answered = input.answeredAt.getTime();
  return { offsetMs: input.tournamentAt.getTime() - (asked + answered) / 2, errorMs: Math.abs(answered - asked) / 2 };
}

function exceedsSkew({ offsetMs, errorMs }: ClockReading): boolean {
  return Math.abs(offsetMs) - errorMs > MAX_CLOCK_SKEW_MS;
}

function confirmsSync({ offsetMs, errorMs }: ClockReading): boolean {
  return Math.abs(offsetMs) + errorMs <= MAX_CLOCK_SKEW_MS;
}

export function clockState(readings: readonly ClockReading[]): ClockState {
  if (readings.length === 0) return 'uncertain';
  if (readings.every(exceedsSkew)) return 'skewed';
  return readings.every(confirmsSync) ? 'confirmed' : 'uncertain';
}

export function earliestTournamentTime(at: Date, readings: readonly ClockReading[]): Date {
  const known = readings.length > 0 ? readings : [NOT_MEASURED];
  const shifts = known.filter((reading) => !exceedsSkew(reading)).map(({ offsetMs, errorMs }) => offsetMs - errorMs);
  return new Date(Math.floor(at.getTime() + Math.min(...shifts)));
}
