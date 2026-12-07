import { StaffError } from '../../staff/index.js';
import type { TournamentService } from '../application/tournament-service.js';
import { TournamentError } from '../domain/tournament-error.js';

export interface TournamentHttpRequest {
  method: string;
  url: string;
  body?: unknown;
  principal: { userId: string } | null;
}

export interface TournamentHttpResponse {
  status: number;
  body: unknown;
}

const ERROR_STATUS = {
  INVALID_INPUT: 400,
  NOT_FOUND: 404,
  ALREADY_EXISTS: 409,
  INVALID_TRANSITION: 409,
  VERSION_CONFLICT: 409,
  ACTIVITIES_RUNNING: 409,
} as const;

export function createTournamentRoutes(service: TournamentService) {
  return async (request: TournamentHttpRequest): Promise<TournamentHttpResponse> => {
    try {
      const url = new URL(request.url, 'http://localhost');
      const match = /^\/tournaments\/([^/]+)(\/status)?$/.exec(url.pathname);
      if (!match) return { status: 404, body: { code: 'NOT_FOUND' } };
      const tournamentId = decodeURIComponent(match[1]!);
      if (!match[2] && request.method === 'GET') {
        return { status: 200, body: await service.getPublic(tournamentId, request.principal?.userId ?? null) };
      }
      if (!match[2] || request.method !== 'POST') return { status: 405, body: { code: 'METHOD_NOT_ALLOWED' } };
      if (!request.principal) return { status: 401, body: { code: 'UNAUTHENTICATED' } };
      const body = request.body;
      if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        throw new TournamentError('INVALID_INPUT', 'Expected a JSON object.');
      }
      const { status, expectedVersion } = body as Record<string, unknown>;
      return {
        status: 200,
        body: await service.changeStatus({ actorId: request.principal.userId, tournamentId, status, expectedVersion }),
      };
    } catch (error) {
      if (error instanceof TournamentError)
        return { status: ERROR_STATUS[error.code], body: { code: error.code, message: error.message } };
      if (error instanceof StaffError && error.code === 'FORBIDDEN')
        return { status: 403, body: { code: error.code, message: error.message } };
      if (error instanceof URIError) return { status: 400, body: { code: 'INVALID_INPUT' } };
      throw error;
    }
  };
}
