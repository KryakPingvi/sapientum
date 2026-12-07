import type { TournamentSheets } from '../application/ports.js';

export class HttpTournamentSheets implements TournamentSheets {
  private baseUrls: string[];

  constructor(
    baseUrls: readonly string[],
    private readonly serviceKey: string,
    private readonly timeoutMs = 1500,
  ) {
    if (serviceKey.length < 32) throw new Error('Service key must have at least 32 characters.');
    if (baseUrls.length === 0) throw new Error('At least one tournament address is required.');
    this.baseUrls = baseUrls.map((url) => new URL(url).href.replace(/\/+$/, ''));
  }

  async photoReady(sheetId: string, photoId: string, uploadedAt: Date, sentAt: Date): Promise<'accepted' | 'rejected'> {
    const order = this.baseUrls;
    let failure: unknown;
    for (const baseUrl of order) {
      let status: number;
      try {
        status = await this.post(baseUrl, sheetId, photoId, uploadedAt, sentAt);
      } catch (error) {
        failure = error;
        continue;
      }
      if (status >= 500) {
        failure = new Error(`Tournament service answered ${status}.`);
        continue;
      }
      if (status !== 200 && status !== 409) throw new Error(`Tournament service answered ${status}.`);
      if (baseUrl !== order[0]) this.baseUrls = [baseUrl, ...order.filter((url) => url !== baseUrl)];
      return status === 200 ? 'accepted' : 'rejected';
    }
    throw failure;
  }

  private async post(
    baseUrl: string,
    sheetId: string,
    photoId: string,
    uploadedAt: Date,
    sentAt: Date,
  ): Promise<number> {
    const response = await fetch(`${baseUrl}/internal/sheets/${encodeURIComponent(sheetId)}/photo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Service-Key': this.serviceKey },
      body: JSON.stringify({ photoId, uploadedAt: uploadedAt.toISOString(), sentAt: sentAt.toISOString() }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    await response.arrayBuffer();
    return response.status;
  }
}
