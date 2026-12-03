import { sendJson, sendFailure } from './http.mjs';

function countedBody(request, received) {
  return {
    [Symbol.asyncIterator]() {
      const chunks = request[Symbol.asyncIterator]();
      return {
        next: async () => {
          const step = await chunks.next();
          if (!step.done) received.bytes += step.value.byteLength;
          return step;
        },
        return: async () => ({ done: true, value: undefined }),
      };
    },
  };
}

function allowOrigin(request, response, pageOrigin) {
  const origin = request.headers.origin;
  response.setHeader('Vary', 'Origin');
  if (origin === undefined) return true;
  if (origin !== pageOrigin) return false;
  response.setHeader('Access-Control-Allow-Origin', origin);
  return true;
}

export function createIntakeHandler(routes, { pageOrigin }) {
  return async (request, response) => {
    try {
      if (!allowOrigin(request, response, pageOrigin)) return sendJson(response, 403, { code: 'ORIGIN_REJECTED' });
      if (request.method === 'OPTIONS') {
        response.writeHead(204, {
          'Access-Control-Allow-Methods': 'GET, PUT',
          'Access-Control-Allow-Headers': 'Authorization, Content-Type',
          'Access-Control-Max-Age': '600',
          'Cache-Control': 'no-store',
        });
        return response.end();
      }
      const received = { bytes: 0 };
      const result = await routes({
        method: request.method,
        url: request.url,
        authorization: request.headers.authorization ?? null,
        body: countedBody(request, received),
      });
      if (request.method === 'PUT' && !request.readableEnded) {
        console.warn(`intake: ${result.status} closed the upload after ${received.bytes} bytes`);
        response.setHeader('Connection', 'close');
        response.on('finish', () => request.destroy());
      }
      if (result.body instanceof Uint8Array) {
        response.writeHead(result.status, result.headers);
        return response.end(result.body);
      }
      return sendJson(response, result.status, result.body);
    } catch (error) {
      sendFailure(response, error);
    }
  };
}
