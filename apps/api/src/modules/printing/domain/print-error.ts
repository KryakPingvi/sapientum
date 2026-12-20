export class PrintError extends Error {
  constructor(
    readonly code:
      | 'INVALID_INPUT'
      | 'NOT_FOUND'
      | 'ACTIVITY_NOT_PRINTABLE'
      | 'TASKS_INCOMPLETE'
      | 'TEAM_NOT_ELIGIBLE'
      | 'NO_PLAYING_TEAMS',
    message: string,
  ) {
    super(message);
    this.name = 'PrintError';
  }
}

export function requirePrintId(id: unknown): asserts id is string {
  if (typeof id !== 'string' || id.trim().length === 0 || id.length > 200 || id.includes('\0')) {
    throw new PrintError('INVALID_INPUT', 'Identifier must be a nonempty string of at most 200 characters.');
  }
}
