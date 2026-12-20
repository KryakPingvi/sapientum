export type ActivityErrorCode =
  | 'INVALID_INPUT'
  | 'TOURNAMENT_NOT_FOUND'
  | 'TOURNAMENT_FINISHED'
  | 'NOT_FOUND'
  | 'TASK_NOT_FOUND'
  | 'BANK_TASK_NOT_FOUND'
  | 'BANK_TASK_IN_USE'
  | 'VERSION_CONFLICT'
  | 'NOT_DRAFT'
  | 'INVALID_TRANSITION'
  | 'TASKS_INCOMPLETE'
  | 'TOURNAMENT_NOT_STARTED';

export class ActivityError extends Error {
  constructor(
    readonly code: ActivityErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ActivityError';
  }
}
