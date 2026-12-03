export class ReviewError extends Error {
  constructor(
    readonly code:
      'INVALID_INPUT' | 'NOT_FOUND' | 'ALREADY_CHECKED' | 'LEASE_NOT_HELD' | 'LEASE_EXPIRED' | 'HOLDER_CHANGED',
    message: string,
  ) {
    super(message);
    this.name = 'ReviewError';
  }
}
