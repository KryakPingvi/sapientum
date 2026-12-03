export class ResultsError extends Error {
  constructor(
    readonly code: 'INVALID_INPUT' | 'NOT_FOUND' | 'LEASE_NOT_HELD',
    message: string,
  ) {
    super(message);
    this.name = 'ResultsError';
  }
}

export function requireResultsId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 200) {
    throw new ResultsError('INVALID_INPUT', 'Identifier must be a nonempty string of at most 200 characters.');
  }
}
