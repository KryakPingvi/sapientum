import type { TournamentSheets } from '../application/ports.js';

export class HttpTournamentSheets implements TournamentSheets {
  private readonly baseUrl: string;

  constructor(
    baseUrl: string,
    private readonly serviceKey: string,
    private readonly timeoutMs = 1500,
  ) {
    if (serviceKey.length < 32) throw new Error('Service key must have at least 32 characters.');
    this.baseUrl = new URL(baseUrl).href.replace(/\/+$/, '');
  }

  async photoReady(sheetId: string, photoId: string, uploadedAt: Date): Promise<'accepted' | 'rejected'> {
    const response = await fetch(`${this.baseUrl}/internal/sheets/${encodeURIComponent(sheetId)}/photo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Service-Key': this.serviceKey },
      body: JSON.stringify({ photoId, uploadedAt: uploadedAt.toISOString() }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    await response.arrayBuffer();
    if (response.status === 200) return 'accepted';
    if (response.status === 409) return 'rejected';
    throw new Error(`Tournament service answered ${response.status}.`);
  }
}
