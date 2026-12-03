import {
  SessionError,
  IdentityUnavailableError,
  RemoteSessionAuthenticator,
} from '../../apps/api/dist/src/modules/auth/index.js';

export function createIdentityClient({ origin, serviceKey, timeoutMs = 1500 }) {
  async function call(operation, body) {
    try {
      const response = await fetch(`${origin}/internal/${operation}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Service-Key': serviceKey },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status === 401) throw new SessionError('UNAUTHENTICATED', 'Inactive session');
      if (!response.ok) throw new Error('Identity service rejected request');
      return await response.json();
    } catch (error) {
      if (error instanceof SessionError) throw error;
      throw new IdentityUnavailableError('Identity service unavailable');
    }
  }
  async function expect(operation, body, valid) {
    const result = await call(operation, body);
    if (!valid(result)) throw new IdentityUnavailableError(`Invalid identity ${operation} response`);
    return result;
  }
  return {
    authenticator: new RemoteSessionAuthenticator(call),
    accounts: {
      exists: async (id) => (await expect('account', { id }, (result) => typeof result?.exists === 'boolean')).exists,
    },
    route: (request) =>
      expect(
        'route',
        request,
        (result) => Number.isInteger(result?.status) && result.status >= 200 && result.status < 600,
      ),
  };
}
