import type { SessionPrincipal } from '@sapientum/contracts/sessions';
import { SessionError } from '../domain/session.js';

export interface SessionAuthenticator {
  authenticate(accessToken: string): Promise<SessionPrincipal>;
}

export class IdentityUnavailableError extends Error {
  readonly code = 'SERVICE_UNAVAILABLE';

  constructor(message: string) {
    super(message);
    this.name = 'IdentityUnavailableError';
  }
}

interface Request {
  method: string;
  url: string;
  body?: unknown;
  principal: { userId: string } | null;
}

interface Response {
  status: number;
  body: unknown;
}

/** Wraps domain HTTP adapters. Anonymous requests still reach public routes. */
export function withSessionAuthentication(
  authenticator: SessionAuthenticator,
  handler: (request: Request) => Promise<Response>,
) {
  return async (request: Omit<Request, 'principal'> & { accessToken: string }): Promise<Response> => {
    let principal = null;
    try {
      principal = request.accessToken ? await authenticator.authenticate(request.accessToken) : null;
    } catch (error) {
      if (error instanceof SessionError && error.code === 'UNAUTHENTICATED')
        return { status: 401, body: { code: error.code } };
      if (error instanceof IdentityUnavailableError) return { status: 503, body: { code: error.code } };
      throw error;
    }
    return handler({ ...request, principal });
  };
}
