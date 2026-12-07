export type IntakeErrorCode = 'INVALID_INPUT' | 'INVALID_TICKET' | 'NOT_FOUND' | 'TOO_LARGE' | 'NOT_JPEG';

export class IntakeError extends Error {
  constructor(
    readonly code: IntakeErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'IntakeError';
  }
}
