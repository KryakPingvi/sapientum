import { timingSafeEqual } from 'node:crypto';
import { readJson } from '../dev-security.mjs';
import { sendJson, sendFailure } from './http.mjs';

function trustedService(request, serviceKey) {
  const supplied = request.headers['x-service-key'];
  return (
    typeof supplied === 'string' &&
    Buffer.byteLength(supplied) === Buffer.byteLength(serviceKey) &&
    timingSafeEqual(Buffer.from(supplied), Buffer.from(serviceKey))
  );
}

export function createIdentityHandler(identity, serviceKey) {
  const operations = {
    '/internal/metrics': async () => identity.activity,
    '/internal/authenticate': (data) => identity.authenticate(data?.accessToken),
    '/internal/account': async (data) => ({ exists: await identity.accountExists(data?.id) }),
    '/internal/route': (data) => identity.route(data),
  };
  return async (request, response) => {
    try {
      if (!trustedService(request, serviceKey)) return sendJson(response, 403, { code: 'SERVICE_AUTH_REQUIRED' });
      if (request.method !== 'POST') return sendJson(response, 405, { code: 'METHOD_NOT_ALLOWED' });
      const data = await readJson(request);
      const operation = Object.hasOwn(operations, request.url) ? operations[request.url] : null;
      if (!operation) return sendJson(response, 404, { code: 'NOT_FOUND' });
      return sendJson(response, 200, await operation(data));
    } catch (error) {
      sendFailure(response, error);
    }
  };
}
