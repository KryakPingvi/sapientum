import type { SessionPrincipal } from '@sapientum/contracts/sessions';
import { IdentityUnavailableError, type SessionAuthenticator } from '../http/with-session-authentication.js';

export type IdentityCall = (operation: 'authenticate', body: { accessToken: string }) => Promise<unknown>;

export class RemoteSessionAuthenticator implements SessionAuthenticator {
  constructor(private readonly call: IdentityCall) {}

  async authenticate(accessToken: string): Promise<SessionPrincipal> {
    const result = await this.call('authenticate', { accessToken });
    const { userId, sessionId } = (result ?? {}) as Record<string, unknown>;
    if (typeof userId !== 'string' || !userId || typeof sessionId !== 'string' || !sessionId)
      throw new IdentityUnavailableError('Invalid identity response.');
    return { userId, sessionId };
  }
}
