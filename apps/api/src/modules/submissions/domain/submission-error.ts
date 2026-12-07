export type SubmissionErrorCode =
  | 'INVALID_INPUT'
  | 'TOURNAMENT_NOT_STARTED'
  | 'TEAM_NOT_ELIGIBLE'
  | 'ACTIVITY_NOT_RUNNING'
  | 'BLANK_TAKEN'
  | 'RULES_REJECTED'
  | 'SHEET_LIMIT_REACHED'
  | 'SHEET_NOT_FOUND'
  | 'SHEET_CHANGED'
  | 'PHOTO_CONFLICT'
  | 'CLOCK_SKEW';

export class SubmissionError extends Error {
  constructor(
    readonly code: SubmissionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'SubmissionError';
  }
}
