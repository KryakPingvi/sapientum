import { RESULTS_PAGE_LIMITS } from '@sapientum/contracts/results';

export class ResultsError extends Error {
  constructor(
    readonly code: 'INVALID_INPUT' | 'NOT_FOUND',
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

export interface ResultsPageRequest {
  limit: number;
  offset: number;
}

export function parseResultsPage(input: { limit: string | null; after: string | null }): ResultsPageRequest {
  const limit = input.limit === null ? RESULTS_PAGE_LIMITS.default : Number(input.limit);
  if ((input.limit !== null && !/^[1-9]\d{0,2}$/.test(input.limit)) || limit > RESULTS_PAGE_LIMITS.max) {
    throw new ResultsError('INVALID_INPUT', `limit must be an integer from 1 to ${RESULTS_PAGE_LIMITS.max}.`);
  }
  if (input.after !== null && !/^\d{1,6}$/.test(input.after)) {
    throw new ResultsError('INVALID_INPUT', 'after must be a position in the table.');
  }
  return { limit, offset: input.after === null ? 0 : Number(input.after) };
}

export function resultsPage<T>(rows: readonly T[], page: ResultsPageRequest) {
  const end = page.offset + page.limit;
  return { items: rows.slice(page.offset, end), nextCursor: rows.length > end ? String(end) : null };
}
