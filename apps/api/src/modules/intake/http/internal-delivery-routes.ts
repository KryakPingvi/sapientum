import type { ClockWatch } from '../application/clock-watch.js';
import type { DeliveryControl } from '../application/delivery-control.js';
import { serviceKeyCheck } from '../../../infrastructure/service-key.js';
import type { IntakeHttpResponse } from './intake-routes.js';

export interface InternalDeliveryRequest {
  method: string;
  url: string;
  serviceKey: string | null;
  drainUploads(): number;
}

export function createInternalDeliveryRoutes(
  control: DeliveryControl,
  clocks: Pick<ClockWatch, 'status'>,
  serviceKey: string,
) {
  const allowed = serviceKeyCheck(serviceKey);
  return async (request: InternalDeliveryRequest): Promise<IntakeHttpResponse> => {
    if (!allowed(request.serviceKey)) return { status: 403, body: { code: 'SERVICE_AUTH_REQUIRED' } };
    const path = new URL(request.url, 'http://localhost').pathname;
    const method = {
      '/internal/deliveries': 'GET',
      '/internal/deliveries/resume': 'POST',
      '/internal/uploads/drain': 'POST',
    }[path];
    if (!method) return { status: 404, body: { code: 'NOT_FOUND' } };
    if (request.method !== method) return { status: 405, body: { code: 'METHOD_NOT_ALLOWED' } };
    if (path === '/internal/uploads/drain') return { status: 200, body: { activeUploads: request.drainUploads() } };
    if (method === 'POST') return { status: 200, body: await control.resume() };
    return { status: 200, body: { ...(await control.summary()), clock: clocks.status() } };
  };
}
