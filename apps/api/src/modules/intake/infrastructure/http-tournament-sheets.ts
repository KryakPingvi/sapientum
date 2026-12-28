import type { SettledPhotoState } from '@sapientum/contracts/sheets';
import type { TournamentSheets } from '../application/ports.js';
import { DeliveryRefused } from '../domain/delivery-refused.js';
import type { TournamentClient } from './tournament-client.js';

const OUTCOMES: Readonly<Record<number, SettledPhotoState>> = { 200: 'accepted', 409: 'rejected' };
const TEMPORARY = [408, 429];

export class HttpTournamentSheets implements TournamentSheets {
  private order: readonly string[];

  constructor(private readonly client: TournamentClient) {
    this.order = client.baseUrls;
  }

  async photoReady(sheetId: string, photoId: string, uploadedAt: Date): Promise<SettledPhotoState> {
    const order = this.order;
    const body = { photoId, uploadedAt: uploadedAt.toISOString() };
    let failure: unknown;
    for (const baseUrl of order) {
      try {
        const outcome = await this.post(`${baseUrl}/internal/sheets/${encodeURIComponent(sheetId)}/photo`, body);
        if (baseUrl !== order[0]) this.order = [baseUrl, ...order.filter((url) => url !== baseUrl)];
        return outcome;
      } catch (error) {
        if (failure === undefined || !(error instanceof DeliveryRefused)) failure = error;
      }
    }
    throw failure;
  }

  private async post(url: string, body: { photoId: string; uploadedAt: string }): Promise<SettledPhotoState> {
    const answer = await this.client.request(url, 'POST', body);
    const outcome = OUTCOMES[answer.status];
    if (outcome) return outcome;
    const message = `Tournament service answered ${[answer.status, errorCode(answer.body)].filter(Boolean).join(' ')}.`;
    if (answer.status >= 500 || TEMPORARY.includes(answer.status)) throw new Error(message);
    throw new DeliveryRefused(message);
  }
}

function errorCode(body: unknown): string {
  const code = (body as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : '';
}
