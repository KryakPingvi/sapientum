import type { TournamentClockResponse } from '@sapientum/contracts/sheets';
import { serviceKeyCheck } from '../../../infrastructure/service-key.js';
import type { InternalSheetRequest } from './internal-sheet-routes.js';
import type { SubmissionHttpResponse } from './submission-routes.js';

export function createInternalClockRoute(now: () => Date | Promise<Date>, serviceKey: string) {
  const allowed = serviceKeyCheck(serviceKey);
  return async (request: InternalSheetRequest): Promise<SubmissionHttpResponse> => {
    if (!allowed(request.serviceKey)) return { status: 403, body: { code: 'SERVICE_AUTH_REQUIRED' } };
    if (request.method !== 'GET') return { status: 405, body: { code: 'METHOD_NOT_ALLOWED' } };
    const body: TournamentClockResponse = { now: (await now()).toISOString() };
    return { status: 200, body };
  };
}
