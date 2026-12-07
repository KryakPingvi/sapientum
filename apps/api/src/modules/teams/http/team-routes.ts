import { StaffError } from '../../staff/index.js';
import type { TeamService } from '../application/team-service.js';
import { TeamError } from '../domain/team-error.js';

export interface TeamHttpRequest {
  method: string;
  url: string;
  body?: unknown;
  /** Provided by trusted session middleware. Never read identity from request body. */
  principal: { userId: string } | null;
}

export interface TeamHttpResponse {
  status: number;
  body: unknown;
}

const ERROR_STATUS = {
  INVALID_INPUT: 400,
  USER_NOT_FOUND: 404,
  TOURNAMENT_NOT_FOUND: 404,
  NOT_FOUND: 404,
  REGISTRATION_CLOSED: 409,
  TOURNAMENT_FINISHED: 409,
  DUPLICATE_NAME: 409,
  ALREADY_CONFIRMED: 409,
  NOT_CONFIRMED: 409,
  ALREADY_BLOCKED: 409,
  NOT_BLOCKED: 409,
} as const;

function objectBody(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TeamError('INVALID_INPUT', 'Expected a JSON object.');
  }
  return value as Record<string, unknown>;
}

export function createTeamRoutes(service: TeamService) {
  return async (request: TeamHttpRequest): Promise<TeamHttpResponse> => {
    try {
      const url = new URL(request.url, 'http://localhost');
      const blocks = /^\/tournaments\/([^/]+)\/teams\/blocks$/.exec(url.pathname);
      if (blocks) {
        if (request.method !== 'GET') return { status: 405, body: { code: 'METHOD_NOT_ALLOWED' } };
        if (!request.principal) return { status: 401, body: { code: 'UNAUTHENTICATED' } };
        return {
          status: 200,
          body: await service.activeBlocks({
            actorId: request.principal.userId,
            tournamentId: decodeURIComponent(blocks[1]!),
            limit: url.searchParams.get('limit'),
            after: url.searchParams.get('after'),
          }),
        };
      }
      const match = /^\/tournaments\/([^/]+)\/teams(?:\/([^/]+)\/(confirm|block|unblock))?$/.exec(url.pathname);
      if (!match) return { status: 404, body: { code: 'NOT_FOUND' } };
      const tournamentId = decodeURIComponent(match[1]!);
      const teamId = match[2] ? decodeURIComponent(match[2]) : undefined;
      if (!teamId && request.method === 'GET') {
        return {
          status: 200,
          body: await service.listPublic({
            tournamentId,
            status: url.searchParams.get('status') ?? 'all',
            limit: url.searchParams.get('limit'),
            after: url.searchParams.get('after'),
            viewerId: request.principal?.userId ?? null,
          }),
        };
      }
      if (request.method !== 'POST') return { status: 405, body: { code: 'METHOD_NOT_ALLOWED' } };
      if (!request.principal) return { status: 401, body: { code: 'UNAUTHENTICATED' } };
      const actorId = request.principal.userId;
      if (teamId) {
        const input = { actorId, tournamentId, teamId };
        if (match[3] === 'confirm') return { status: 200, body: await service.confirm(input) };
        if (match[3] === 'unblock') return { status: 200, body: await service.unblock(input) };
        return { status: 200, body: await service.block({ ...input, reason: objectBody(request.body).reason }) };
      }
      const fields = objectBody(request.body);
      return {
        status: 201,
        body: await service.submit({
          actorId,
          tournamentId,
          name: fields.name,
          organization: fields.organization,
          leaderName: fields.leaderName,
        }),
      };
    } catch (error) {
      if (error instanceof TeamError)
        return { status: ERROR_STATUS[error.code], body: { code: error.code, message: error.message } };
      if (error instanceof StaffError && error.code === 'FORBIDDEN')
        return { status: 403, body: { code: error.code, message: error.message } };
      if (error instanceof URIError) return { status: 400, body: { code: 'INVALID_INPUT' } };
      throw error;
    }
  };
}
