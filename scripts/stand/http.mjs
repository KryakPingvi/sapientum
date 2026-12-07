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

export function sendFailure(response, error) {
  const status = Object.hasOwn(FAILURES, error?.code ?? '') ? FAILURES[error.code] : null;
  if (status) return sendJson(response, status, { code: error.code });
  console.error(error);
  sendJson(response, 500, { code: 'INTERNAL_ERROR' });
}
