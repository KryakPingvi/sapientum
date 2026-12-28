import type { PrintDocument } from '@sapientum/contracts/printing';
import { StaffError } from '../../staff/index.js';
import type { PrintService } from '../application/print-service.js';
import { PrintError } from '../domain/print-error.js';

export interface PrintHttpRequest {
  method: string;
  url: string;
  body?: unknown;
  principal: { userId: string } | null;
}

export interface PrintHttpResponse {
  status: number;
  body: unknown;
}

const ERROR_STATUS = {
  INVALID_INPUT: 400,
  NOT_FOUND: 404,
  ACTIVITY_NOT_PRINTABLE: 409,
  TASKS_INCOMPLETE: 409,
  TEAM_NOT_ELIGIBLE: 409,
  NO_PLAYING_TEAMS: 409,
} as const;

const PATH = /^\/tournaments\/([^/]+)\/activities\/([^/]+)\/print\/(tasks|blanks)$/;

function fields(body: unknown, ...allowed: string[]): Record<string, unknown> {
  if (
    typeof body !== 'object' ||
    body === null ||
    Array.isArray(body) ||
    Object.keys(body).some((name) => !allowed.includes(name))
  ) {
    throw new PrintError('INVALID_INPUT', 'Unexpected print parameters.');
  }
  return body as Record<string, unknown>;
}

export function createPrintRoutes(service: PrintService<PrintDocument>) {
  return async (request: PrintHttpRequest): Promise<PrintHttpResponse> => {
    try {
      const match = PATH.exec(new URL(request.url, 'http://localhost').pathname);
      if (!match) return { status: 404, body: { code: 'NOT_FOUND' } };
      if (request.method !== 'POST') return { status: 405, body: { code: 'METHOD_NOT_ALLOWED' } };
      if (!request.principal) return { status: 401, body: { code: 'UNAUTHENTICATED' } };
      const target = {
        actorId: request.principal.userId,
        tournamentId: decodeURIComponent(match[1]!),
        activityId: decodeURIComponent(match[2]!),
      };
      const body =
        match[3] === 'tasks'
          ? await service.tasks({ copies: undefined, ...fields(request.body, 'copies', 'after'), ...target })
          : await service.blanks({ ...fields(request.body, 'teamId', 'after'), ...target });
      return { status: 200, body };
    } catch (error) {
      if (error instanceof PrintError)
        return { status: ERROR_STATUS[error.code], body: { code: error.code, message: error.message } };
      if (error instanceof StaffError && error.code === 'FORBIDDEN')
        return { status: 403, body: { code: error.code, message: error.message } };
      if (error instanceof URIError) return { status: 400, body: { code: 'INVALID_INPUT' } };
      throw error;
    }
  };
}
