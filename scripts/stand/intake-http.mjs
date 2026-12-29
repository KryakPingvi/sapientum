import { failureStatus, sendJson, sendFailure } from './http.mjs';

export const MAX_UPLOADS_IN_FLIGHT = 8;
export const LINGER_MS = 5000;

async function* countedBody(request, received) {
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    received.bytes += chunk.byteLength;
    yield chunk;
  }
}

function allowOrigin(request, response, pageOrigins) {
  const origin = request.headers.origin;
  response.setHeader('Vary', 'Origin');
  if (origin === undefined) return true;
  if (!pageOrigins.includes(origin)) return false;
  response.setHeader('Access-Control-Allow-Origin', origin);
  return true;
}

function lingerAndClose(request, response, lingerMs) {
  response.on('finish', () => {
    const timer = setTimeout(() => request.destroy(), lingerMs);
    request.on('end', () => clearTimeout(timer));
    request.resume();
  });
}

export function createIntakeHandler(
  routes,
  { pageOrigins, maxUploads = MAX_UPLOADS_IN_FLIGHT, lingerMs = LINGER_MS, internal },
) {
  let uploads = 0;
  let draining = false;
  const drainUploads = () => {
    draining = true;
    return uploads;
  };
  const closeUnreadUpload = (request, response, status, bytes) => {
    if (request.method !== 'PUT' || request.readableEnded) return;
    console.warn(`intake: ${status} stopped reading the upload after ${bytes} bytes`);
    lingerAndClose(request, response, lingerMs);
  };
  return async (request, response) => {
    const received = { bytes: 0 };
    try {
      if (!allowOrigin(request, response, pageOrigins)) {
        closeUnreadUpload(request, response, 403, 0);
        return sendJson(response, 403, { code: 'ORIGIN_REJECTED' });
      }
      if (request.method === 'OPTIONS') {
        response.writeHead(204, {
          'Access-Control-Allow-Methods': 'GET, PUT',
          'Access-Control-Allow-Headers': 'Authorization, Content-Type',
          'Access-Control-Max-Age': '600',
          'Cache-Control': 'no-store',
        });
        return response.end();
      }
      if (internal && request.url.startsWith('/internal/')) {
        const serviceKey = request.headers['x-service-key'] ?? null;
        const result = await internal({ method: request.method, url: request.url, serviceKey, drainUploads });
        return sendJson(response, result.status, result.body);
      }
      if (request.method === 'PUT' && (draining || uploads >= maxUploads)) {
        closeUnreadUpload(request, response, 503, 0);
        response.setHeader('Retry-After', '2');
        return sendJson(response, 503, { code: 'INTAKE_BUSY' });
      }
      if (request.method === 'PUT') uploads++;
      let result;
      try {
        result = await routes({
          method: request.method,
          url: request.url,
          authorization: request.headers.authorization ?? null,
          body: countedBody(request, received),
        });
      } finally {
        if (request.method === 'PUT') uploads--;
      }
      closeUnreadUpload(request, response, result.status, received.bytes);
      if (result.body instanceof Uint8Array) {
        response.writeHead(result.status, result.headers);
        return response.end(result.body);
      }
      return sendJson(response, result.status, result.body);
    } catch (error) {
      closeUnreadUpload(request, response, failureStatus(error), received.bytes);
      sendFailure(response, error);
    }
  };
}
