import {
  PHOTO_REFUSAL_CODES,
  type PhotoReadyRequest,
  type PhotoReadyResponse,
  type PhotoRefusalCode,
  type SettledPhotoState,
} from '@sapientum/contracts/sheets';
import type { ReadyPhoto, TournamentSheets } from '../application/ports.js';
import { DeliveryRefused } from '../domain/delivery-refused.js';
import type { TournamentClient } from './tournament-client.js';

type Answer = Awaited<ReturnType<TournamentClient['request']>>;

const TEMPORARY = [408, 429];

export class HttpTournamentSheets implements TournamentSheets {
  readonly budgetMs: number;
  private order: readonly string[];

  constructor(
    private readonly client: TournamentClient,
    private readonly clock: () => Date,
  ) {
    this.budgetMs = client.budgetMs;
    this.order = client.baseUrls;
  }

  async photoReady(photo: ReadyPhoto): Promise<SettledPhotoState> {
    const order = this.order;
    let failure: unknown;
    for (const baseUrl of order) {
      try {
        const outcome = await this.post(baseUrl, photo);
        if (baseUrl !== order[0]) this.order = [baseUrl, ...order.filter((url) => url !== baseUrl)];
        return outcome;
      } catch (error) {
        if (failure === undefined || !(error instanceof DeliveryRefused)) failure = error;
      }
    }
    throw failure;
  }

  private async post(baseUrl: string, photo: ReadyPhoto): Promise<SettledPhotoState> {
    const body: PhotoReadyRequest = {
      photoId: photo.photoId,
      uploadedAt: photo.uploadedAt.toISOString(),
      ...(photo.earliestUploadedAt && { earliestUploadedAt: photo.earliestUploadedAt.toISOString() }),
      sentAt: this.clock().toISOString(),
    };
    const url = `${baseUrl}/internal/sheets/${encodeURIComponent(photo.sheetId)}/photo`;
    const answer = await this.client.request(url, 'POST', body);
    const outcome = decision(answer, photo.sheetId);
    if (outcome) return outcome;
    const message = `Tournament service answered ${[answer.status, errorCode(answer.body)].filter(Boolean).join(' ')}`;
    if (answer.status < 400 || answer.status === 409) throw new Error(`${message} without a decision on this sheet.`);
    if (answer.status >= 500 || TEMPORARY.includes(answer.status)) throw new Error(`${message}.`);
    throw new DeliveryRefused(`${message}.`);
  }
}

function decision({ status, body }: Answer, sheetId: string): SettledPhotoState | null {
  const { sheetId: answered, state } = (body ?? {}) as Partial<PhotoReadyResponse>;
  if (status === 200 && answered === sheetId && state === 'submitted') return 'accepted';
  const refused = status === 409 && PHOTO_REFUSAL_CODES.includes(errorCode(body) as PhotoRefusalCode);
  if (refused && (answered === undefined || answered === sheetId)) return 'rejected';
  return null;
}

function errorCode(body: unknown): string {
  const code = (body as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : '';
}
