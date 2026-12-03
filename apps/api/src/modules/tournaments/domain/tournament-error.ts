export class TournamentError extends Error {
  constructor(
    readonly code:
      | 'INVALID_INPUT'
      | 'NOT_FOUND'
      | 'ALREADY_EXISTS'
      | 'INVALID_TRANSITION'
      | 'VERSION_CONFLICT'
      | 'ACTIVITIES_RUNNING',
    message: string,
  ) {
    super(message);
    this.name = 'TournamentError';
  }
}
