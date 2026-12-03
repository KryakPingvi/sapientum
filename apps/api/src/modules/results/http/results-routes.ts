import { StaffError } from '../../staff/index.js';
import type { ResultsService } from '../application/results-service.js';
import { ResultsError } from '../domain/results-error.js';

export interface ResultsHttpRequest {
  method: string;
  url: string;
  principal: { userId: string } | null;
}

export interface ResultsHttpResponse {
  status: number;
  body: unknown;
}

const ERROR_STATUS = { INVALID_INPUT: 400, NOT_FOUND: 404 } as const;

const PATH = /^\/tournaments\/([^/]+)\/(?:results|activities\/([^/]+)\/results(?:\/teams\/([^/]+)\/bonuses)?)$/;

async function route(service: ResultsService, request: ResultsHttpRequest): Promise<ResultsHttpResponse> {
  const url = new URL(request.url, 'http://localhost');
  const match = PATH.exec(url.pathname);
  if (!match) return { status: 404, body: { code: 'NOT_FOUND' } };
  if (request.method !== 'GET') return { status: 405, body: { code: 'METHOD_NOT_ALLOWED' } };
  const [tournamentId, activityId, teamId] = match.slice(1).map((part) => part && decodeURIComponent(part));
  const viewerId = request.principal?.userId ?? null;
  const page = { viewerId, limit: url.searchParams.get('limit'), after: url.searchParams.get('after') };
  if (activityId === undefined) {
    return { status: 200, body: await service.tournamentResults({ tournamentId: tournamentId!, ...page }) };
  }
  if (teamId === undefined) {
    return { status: 200, body: await service.activityTable({ tournamentId: tournamentId!, activityId, ...page }) };
  }
  if (!request.principal) return { status: 401, body: { code: 'UNAUTHENTICATED' } };
  const actorId = request.principal.userId;
  return {
    status: 200,
    body: await service.bonusBalance({ actorId, tournamentId: tournamentId!, activityId, teamId }),
  };
}

export function createResultsRoutes(service: ResultsService) {
  return async (request: ResultsHttpRequest): Promise<ResultsHttpResponse> => {
    try {
      return await route(service, request);
    } catch (error) {
      if (error instanceof ResultsError) {
        return { status: ERROR_STATUS[error.code], body: { code: error.code, message: error.message } };
      }
      if (error instanceof StaffError && error.code === 'FORBIDDEN') {
        return { status: 403, body: { code: error.code, message: error.message } };
      }
      if (error instanceof URIError) return { status: 400, body: { code: 'INVALID_INPUT' } };
      throw error;
    }
  };
}
