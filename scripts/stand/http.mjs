export function sendJson(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
}

const FAILURES = {
  INVALID_JSON: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  BODY_TOO_LARGE: 413,
  SERVICE_UNAVAILABLE: 503,
};

const DATABASE_WAITS = new Set([
  'timeout exceeded when trying to connect',
  'Connection terminated due to connection timeout',
]);
const DATABASE_TIMEOUT_CODES = new Set(['57014', '55P03']);
export const DATABASE_RETRY_SECONDS = 2;

function databaseBusy(error) {
  return error instanceof Error && (DATABASE_WAITS.has(error.message) || DATABASE_TIMEOUT_CODES.has(error.code));
}

export function failureStatus(error) {
  if (databaseBusy(error)) return 503;
  return Object.hasOwn(FAILURES, error?.code ?? '') ? FAILURES[error.code] : 500;
}

export function sendFailure(response, error) {
  if (databaseBusy(error)) {
    console.error(`database busy: ${error.message}`);
    response.setHeader('Retry-After', String(DATABASE_RETRY_SECONDS));
    return sendJson(response, 503, { code: 'DATABASE_BUSY' });
  }
  const status = failureStatus(error);
  if (status !== 500) return sendJson(response, status, { code: error.code });
  console.error(error);
  sendJson(response, 500, { code: 'INTERNAL_ERROR' });
}
