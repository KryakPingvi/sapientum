import { createHash, timingSafeEqual } from 'node:crypto';
import type { SubmissionService } from '../application/submission-service.js';
import { SubmissionError } from '../domain/submission-error.js';
import { SUBMISSION_ERROR_STATUS, type SubmissionHttpResponse } from './submission-routes.js';

export interface InternalSheetRequest {
  method: string;
  url: string;
  body?: unknown;
  serviceKey: string | null;
}

const INTERNAL_STATUS: Partial<Record<SubmissionError['code'], number>> = { SHEET_NOT_FOUND: 409, SHEET_CHANGED: 503 };

const digest = (value: string) => createHash('sha256').update(value).digest();

export function createInternalSheetRoutes(service: SubmissionService, serviceKey: string) {
  if (serviceKey.length < 32) throw new Error('Service key must have at least 32 characters.');
  const expected = digest(serviceKey);
  return async (request: InternalSheetRequest): Promise<SubmissionHttpResponse> => {
    if (request.serviceKey === null || !timingSafeEqual(digest(request.serviceKey), expected)) {
      return { status: 403, body: { code: 'SERVICE_AUTH_REQUIRED' } };
    }
    try {
      const match = /^\/internal\/sheets\/([^/]+)\/photo$/.exec(new URL(request.url, 'http://localhost').pathname);
      if (!match) return { status: 404, body: { code: 'NOT_FOUND' } };
      if (request.method !== 'POST') return { status: 405, body: { code: 'METHOD_NOT_ALLOWED' } };
      const body = request.body;
      if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        throw new SubmissionError('INVALID_INPUT', 'Expected a JSON object.');
      }
      const fields = body as Record<string, unknown>;
      const sheet = await service.photoReady({
        sheetId: decodeURIComponent(match[1]!),
        photoId: fields.photoId,
        uploadedAt: fields.uploadedAt,
        sentAt: fields.sentAt,
      });
      if (sheet.state === 'submitted') return { status: 200, body: { sheetId: sheet.id, state: sheet.state } };
      return { status: 409, body: { code: 'SHEET_REJECTED', reason: sheet.rejectReason } };
    } catch (error) {
      if (error instanceof SubmissionError) {
        const status = INTERNAL_STATUS[error.code] ?? SUBMISSION_ERROR_STATUS[error.code];
        return { status, body: { code: error.code, message: error.message } };
      }
      if (error instanceof URIError) return { status: 400, body: { code: 'INVALID_INPUT' } };
      throw error;
    }
  };
}
