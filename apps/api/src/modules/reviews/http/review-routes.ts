import { StaffError } from '../../staff/index.js';
import type { ReviewService } from '../application/review-service.js';
import { ReviewError } from '../domain/review-error.js';

export interface ReviewHttpRequest {
  method: string;
  url: string;
  body?: unknown;
  principal: { userId: string } | null;
}

export interface ReviewHttpResponse {
  status: number;
  body: unknown;
}

const ERROR_STATUS = {
  INVALID_INPUT: 400,
  NOT_FOUND: 404,
  ALREADY_CHECKED: 409,
  LEASE_NOT_HELD: 409,
  LEASE_EXPIRED: 409,
  HOLDER_CHANGED: 409,
  TASK_UNAVAILABLE: 409,
} as const;

const ROUTE = /^\/tournaments\/([^/]+)\/reviews\/(?:(next|checked|held|pending)|([^/]+)\/(verdict|revoke))$/;

function fields(body: unknown): Record<string, unknown> {
  if (body === undefined) return {};
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new ReviewError('INVALID_INPUT', 'Expected a JSON object.');
  }
  return body as Record<string, unknown>;
}

export function createReviewRoutes(service: ReviewService) {
  return async (request: ReviewHttpRequest): Promise<ReviewHttpResponse> => {
    try {
      const url = new URL(request.url, 'http://localhost');
      const match = ROUTE.exec(url.pathname);
      if (!match) return { status: 404, body: { code: 'NOT_FOUND' } };
      const tournamentId = decodeURIComponent(match[1]!);
      const action = match[2] ?? match[4]!;
      const summary = action === 'checked' || action === 'held' || action === 'pending';
      const expected = summary ? 'GET' : 'POST';
      if (request.method !== expected) return { status: 405, body: { code: 'METHOD_NOT_ALLOWED' } };
      if (!request.principal) return { status: 401, body: { code: 'UNAUTHENTICATED' } };
      const actorId = request.principal.userId;
      if (summary) {
        const page = {
          actorId,
          tournamentId,
          limit: url.searchParams.get('limit'),
          after: url.searchParams.get('after'),
        };
        const read = {
          checked: () => service.checked(page),
          held: () => service.held(page),
          pending: () => service.pending(page),
        }[action as 'checked' | 'held' | 'pending'];
        return { status: 200, body: await read() };
      }
      const body = fields(request.body);
      const filter = {
        actorId,
        tournamentId,
        activityId: body.activityId,
        teamIds: body.teamIds,
        taskCodes: body.taskCodes,
      };
      if (action === 'next') return { status: 200, body: await service.next(filter) };
      const sheetId = decodeURIComponent(match[3]!);
      if (action === 'verdict') {
        return { status: 200, body: await service.checkAndTakeNext({ ...filter, sheetId, verdict: body.verdict }) };
      }
      return {
        status: 200,
        body: await service.revoke({ actorId, tournamentId, sheetId, reviewerId: body.reviewerId }),
      };
    } catch (error) {
      if (error instanceof ReviewError)
        return { status: ERROR_STATUS[error.code], body: { code: error.code, message: error.message } };
      if (error instanceof StaffError && error.code === 'FORBIDDEN')
        return { status: 403, body: { code: error.code, message: error.message } };
      if (error instanceof URIError) return { status: 400, body: { code: 'INVALID_INPUT' } };
      throw error;
    }
  };
}
