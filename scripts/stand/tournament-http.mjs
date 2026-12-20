import { randomBytes } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { readJson } from '../dev-security.mjs';
import { sendJson, sendFailure } from './http.mjs';

const REFRESH_COOKIE = /(?:^|;\s*)sapientum_demo_refresh=([A-Za-z0-9_-]+)/;

function refreshCookieHeader(cookie) {
  return cookie
    ? `sapientum_demo_refresh=${cookie.value}; HttpOnly; SameSite=Strict; Path=/auth; Expires=${new Date(cookie.expiresAt).toUTCString()}`
    : 'sapientum_demo_refresh=; HttpOnly; SameSite=Strict; Path=/auth; Max-Age=0';
}

async function proxyAuth(identity, request, response, base) {
  const result = await identity.route({
    ...base,
    refreshToken: REFRESH_COOKIE.exec(request.headers.cookie ?? '')?.[1] ?? '',
    userAgent: request.headers['user-agent'] ?? 'Manual check',
    ip: request.socket.remoteAddress ?? 'loopback',
  });
  if (result.refreshCookie !== undefined) response.setHeader('Set-Cookie', refreshCookieHeader(result.refreshCookie));
  return result;
}

export async function createTournamentHandler(tournament, identity, port, { intakeUrls }) {
  const origin = `http://127.0.0.1:${port}`;
  const csrf = randomBytes(32).toString('hex');
  const ui = new URL('../ui/', import.meta.url);
  const files = await readdir(ui, { withFileTypes: true });
  const pages = new Map([
    ['/', new URL('index.html', ui)],
    ['/results', new URL('index.html', ui)],
    ['/phone', new URL('../phone.html', import.meta.url)],
    ['/jury', new URL('../jury.html', import.meta.url)],
    ['/ui/qrcode.js', new URL('../../node_modules/qrcode-generator/dist/qrcode.mjs', import.meta.url)],
    ['/ui/jsqr.js', new URL('../../node_modules/jsqr/dist/jsQR.js', import.meta.url)],
  ]);
  for (const file of files) {
    if (file.isFile() && /^[a-z0-9-]+\.(css|js|svg)$/.test(file.name))
      pages.set('/ui/' + file.name, new URL(file.name, ui));
  }
  const types = { js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml' };
  return async (request, response) => {
    try {
      if (request.headers.host !== `127.0.0.1:${port}`) return sendJson(response, 403, { code: 'INVALID_HOST' });
      const path = new URL(request.url, origin).pathname;
      const method = request.method;
      if (method === 'GET' && pages.has(path)) {
        const data = await readFile(pages.get(path));
        const type = types[path.split('.').pop()] ?? 'text/html';
        response.writeHead(200, {
          'Content-Type': type + '; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        return response.end(data);
      }
      if (method === 'GET' && path === '/dev/context') return sendJson(response, 200, { csrf, intakeUrls });
      const internal = path.startsWith('/internal/') ? tournament.internal(path) : null;
      if (internal) {
        const result = await internal({
          method,
          url: request.url,
          body: await readJson(request),
          serviceKey: request.headers['x-service-key'] ?? null,
        });
        return sendJson(response, result.status, result.body);
      }
      const csrfVerified = request.headers.origin === origin && request.headers['x-csrf-token'] === csrf;
      if (!['GET', 'HEAD'].includes(method) && !csrfVerified) return sendJson(response, 403, { code: 'CSRF_REJECTED' });
      const base = {
        method,
        url: request.url,
        body: await readJson(request),
        accessToken: request.headers.authorization?.replace(/^Bearer /, '') ?? '',
        csrfVerified,
      };
      const route = path.startsWith('/auth/')
        ? () => proxyAuth(identity, request, response, base)
        : tournament.find(path);
      if (!route) return sendJson(response, 404, { code: 'NOT_FOUND' });
      const result = await route(base);
      if (result.status === 204) {
        response.writeHead(204, { 'Cache-Control': 'no-store' });
        return response.end();
      }
      return sendJson(response, result.status, result.body);
    } catch (error) {
      sendFailure(response, error);
    }
  };
}
