import { StaffError } from '../../staff/index.js';
import type { ActivityService } from '../application/activity-service.js';
import { ActivityError } from '../domain/activity-error.js';

export interface ActivityHttpRequest {
  method: string;
  url: string;
  body?: unknown;
  principal: { userId: string } | null;
}

export interface ActivityHttpResponse {
  status: number;
  body: unknown;
}

const ERROR_STATUS = {
  INVALID_INPUT: 400,
  TOURNAMENT_NOT_FOUND: 404,
  NOT_FOUND: 404,
  TASK_NOT_FOUND: 404,
  BANK_TASK_NOT_FOUND: 404,
  BANK_TASK_IN_USE: 409,
  VERSION_CONFLICT: 409,
  TOURNAMENT_FINISHED: 409,
  NOT_DRAFT: 409,
  INVALID_TRANSITION: 409,
  TASKS_INCOMPLETE: 409,
  TOURNAMENT_NOT_STARTED: 409,
} as const;

const PATH =
  /^\/tournaments\/([^/]+)\/activities(?:\/([^/]+)(?:\/(tasks|swap|status|journal|bonuses|bank|import|export)(?:\/([^/]+))?)?)?$/;

interface Route {
  tournamentId: string;
  activityId: string | undefined;
  section: string | undefined;
  code: string | undefined;
  query: URLSearchParams;
}

function parse(url: string): Route | null {
  const parsed = new URL(url, 'http://localhost');
  const match = PATH.exec(parsed.pathname);
  if (!match || (match[4] !== undefined && match[3] !== 'tasks')) return null;
  const decode = (value: string | undefined) => (value === undefined ? undefined : decodeURIComponent(value));
  return {
    tournamentId: decodeURIComponent(match[1]!),
    activityId: decode(match[2]),
    section: match[3],
    code: decode(match[4]),
    query: parsed.searchParams,
  };
}

function fields(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new ActivityError('INVALID_INPUT', 'Expected a JSON object.');
  }
  return body as Record<string, unknown>;
}

async function publicRead(
  service: ActivityService,
  route: Route,
  viewerId: string | null,
): Promise<ActivityHttpResponse> {
  const { tournamentId, activityId, query } = route;
  if (activityId !== undefined) {
    return { status: 200, body: await service.getPublic({ tournamentId, activityId, viewerId }) };
  }
  const page = { tournamentId, limit: query.get('limit'), after: query.get('after'), viewerId };
  return { status: 200, body: await service.listPublic(page) };
}

async function staffAction(
  service: ActivityService,
  route: Route,
  request: ActivityHttpRequest,
  actorId: string,
): Promise<ActivityHttpResponse | null> {
  const { tournamentId, activityId, section, code } = route;
  if (activityId === undefined) {
    if (request.method !== 'POST') return null;
    const { name, type } = fields(request.body);
    return { status: 201, body: await service.create({ actorId, tournamentId, name, type }) };
  }
  const target = { actorId, tournamentId, activityId };
  if (section === 'bank' && request.method === 'GET') {
    return { status: 200, body: await service.availableTasks(target) };
  }
  if (section === 'import' && request.method === 'POST') {
    return { status: 200, body: await service.importTasks({ ...target, items: fields(request.body).items }) };
  }
  if (section === 'export' && request.method === 'GET') {
    return { status: 200, body: await service.exportTasks(target) };
  }
  if (section === 'tasks' && code === undefined && request.method === 'GET') {
    return { status: 200, body: await service.getWithTasks(target) };
  }
  if (section === 'tasks' && code !== undefined && request.method === 'PUT') {
    const { statement, answer, expectedVersion } = fields(request.body);
    return { status: 200, body: await service.writeTask({ ...target, code, statement, answer, expectedVersion }) };
  }
  if (section === 'swap' && request.method === 'POST') {
    const { first, second, firstVersion, secondVersion } = fields(request.body);
    return { status: 200, body: await service.swapTasks({ ...target, first, second, firstVersion, secondVersion }) };
  }
  if (section === 'bonuses' && request.method === 'PUT') {
    return { status: 200, body: await service.setBonuses({ ...target, bonuses: fields(request.body).bonuses }) };
  }
  if (section === 'status' && request.method === 'POST') {
    return { status: 200, body: await service.changeStatus({ ...target, status: fields(request.body).status }) };
  }
  if (section === 'journal' && request.method === 'GET') {
    const page = { limit: route.query.get('limit'), after: route.query.get('after') };
    return { status: 200, body: await service.journal({ ...target, ...page }) };
  }
  return null;
}

export function createActivityRoutes(service: ActivityService) {
  return async (request: ActivityHttpRequest): Promise<ActivityHttpResponse> => {
    try {
      const route = parse(request.url);
      if (!route) return { status: 404, body: { code: 'NOT_FOUND' } };
      if (request.method === 'GET' && route.section === undefined)
        return await publicRead(service, route, request.principal?.userId ?? null);
      if (!request.principal) return { status: 401, body: { code: 'UNAUTHENTICATED' } };
      const response = await staffAction(service, route, request, request.principal.userId);
      return response ?? { status: 405, body: { code: 'METHOD_NOT_ALLOWED' } };
    } catch (error) {
      if (error instanceof ActivityError) {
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
