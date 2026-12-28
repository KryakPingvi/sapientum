export const MAX_CLOCK_SKEW_MS = 1000;

export interface ClockReading {
  readonly offsetMs: number;
  readonly errorMs: number;
}

export function readClock(input: { askedAt: Date; tournamentAt: Date; answeredAt: Date }): ClockReading {
  const asked = input.askedAt.getTime();
  const answered = input.answeredAt.getTime();
  return { offsetMs: input.tournamentAt.getTime() - (asked + answered) / 2, errorMs: Math.abs(answered - asked) / 2 };
}

export function exceedsSkew({ offsetMs, errorMs }: ClockReading): boolean {
  return Math.abs(offsetMs) - errorMs > MAX_CLOCK_SKEW_MS;
}
