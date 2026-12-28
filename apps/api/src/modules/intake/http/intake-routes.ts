import { MAX_SHEET_PHOTO_BYTES } from '@sapientum/contracts/sheets';
import type { IntakeService } from '../application/intake-service.js';
import { IntakeError } from '../domain/intake-error.js';

export interface IntakeHttpRequest {
  method: string;
  url: string;
  authorization: string | null;
  body: AsyncIterable<Uint8Array>;
}

export interface IntakeHttpResponse {
  status: number;
  headers?: Record<string, string>;
  body: unknown;
}

const ERROR_STATUS = {
  INVALID_INPUT: 400,
  INVALID_TICKET: 401,
  NOT_FOUND: 404,
  TOO_LARGE: 413,
  NOT_JPEG: 415,
  CLOCK_SKEW: 503,
} as const;

export async function readLimited(body: AsyncIterable<Uint8Array>, limit: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.byteLength;
    if (size > limit) throw new IntakeError('TOO_LARGE', `Photo must not exceed ${limit} bytes.`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export function createIntakeRoutes(service: IntakeService) {
  return async (request: IntakeHttpRequest): Promise<IntakeHttpResponse> => {
    try {
      const url = new URL(request.url, 'http://localhost');
      const upload = /^\/sheets\/([^/]+)\/photo$/.exec(url.pathname);
      const photo = /^\/photos\/([^/]+)$/.exec(url.pathname);
      if (upload) {
        const target = {
          ticket: /^Bearer (\S+)$/.exec(request.authorization ?? '')?.[1] ?? null,
          sheetId: decodeURIComponent(upload[1]!),
        };
        if (request.method === 'GET') return { status: 200, body: await service.state(target) };
        if (request.method !== 'PUT') return { status: 405, body: { code: 'METHOD_NOT_ALLOWED' } };
        const saved = await service.upload({
          ...target,
          body: () => readLimited(request.body, MAX_SHEET_PHOTO_BYTES),
        });
        const { created, ...body } = saved;
        return { status: created ? 201 : 200, body };
      }
      if (photo) {
        if (request.method !== 'GET') return { status: 405, body: { code: 'METHOD_NOT_ALLOWED' } };
        const bytes = await service.read({
          photoId: decodeURIComponent(photo[1]!),
          access: url.searchParams.get('access'),
        });
        return {
          status: 200,
          headers: {
            'Content-Type': 'image/jpeg',
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'private, max-age=300',
          },
          body: bytes,
        };
      }
      return { status: 404, body: { code: 'NOT_FOUND' } };
    } catch (error) {
      if (error instanceof IntakeError)
        return { status: ERROR_STATUS[error.code], body: { code: error.code, message: error.message } };
      if (error instanceof URIError) return { status: 400, body: { code: 'INVALID_INPUT' } };
      throw error;
    }
  };
}
