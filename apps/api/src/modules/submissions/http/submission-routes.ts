import { StaffError } from '../../staff/index.js';
import type { SubmissionService } from '../application/submission-service.js';
import { SubmissionError } from '../domain/submission-error.js';

export interface SubmissionHttpRequest {
  method: string;
  url: string;
  body?: unknown;
  principal: { userId: string } | null;
}

export interface SubmissionHttpResponse {
  status: number;
  body: unknown;
}

export const SUBMISSION_ERROR_STATUS = {
  INVALID_INPUT: 400,
  SHEET_NOT_FOUND: 404,
  TOURNAMENT_NOT_STARTED: 409,
  TEAM_NOT_ELIGIBLE: 409,
  ACTIVITY_NOT_RUNNING: 409,
  BLANK_TAKEN: 409,
  RULES_REJECTED: 409,
  SHEET_LIMIT_REACHED: 409,
  SHEET_CHANGED: 409,
  PHOTO_CONFLICT: 409,
  CLOCK_SKEW: 503,
} as const;

export function createSubmissionRoutes(service: SubmissionService) {
  return async (request: SubmissionHttpRequest): Promise<SubmissionHttpResponse> => {
    try {
      const url = new URL(request.url, 'http://localhost');
      const match = /^\/tournaments\/([^/]+)\/(?:activities\/([^/]+)\/sheets|sheets\/mine)$/.exec(url.pathname);
      if (!match) return { status: 404, body: { code: 'NOT_FOUND' } };
      const tournamentId = decodeURIComponent(match[1]!);
      const activityId = match[2] ? decodeURIComponent(match[2]) : undefined;
      if (request.method !== (activityId ? 'POST' : 'GET')) {
        return { status: 405, body: { code: 'METHOD_NOT_ALLOWED' } };
      }
      if (!request.principal) return { status: 401, body: { code: 'UNAUTHENTICATED' } };
      const actorId = request.principal.userId;
      if (!activityId) {
        return {
          status: 200,
          body: await service.listMine({ actorId, tournamentId, limit: url.searchParams.get('limit') }),
        };
      }
      const body = request.body;
      if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        throw new SubmissionError('INVALID_INPUT', 'Expected a JSON object.');
      }
      const fields = body as Record<string, unknown>;
      return {
        status: 201,
        body: await service.requestTicket({
          actorId,
          tournamentId,
          activityId,
          teamId: fields.teamId,
          blankCode: fields.blankCode,
          taskCode: fields.taskCode,
        }),
      };
    } catch (error) {
      if (error instanceof SubmissionError)
        return { status: SUBMISSION_ERROR_STATUS[error.code], body: { code: error.code, message: error.message } };
      if (error instanceof StaffError && error.code === 'FORBIDDEN')
        return { status: 403, body: { code: error.code, message: error.message } };
      if (error instanceof URIError) return { status: 400, body: { code: 'INVALID_INPUT' } };
      throw error;
    }
  };
}
