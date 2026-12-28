import type { TournamentClocks } from '../application/ports.js';
import { readClock, type ClockReading } from '../domain/clock-skew.js';
import type { TournamentClient } from './tournament-client.js';

export class HttpTournamentClocks implements TournamentClocks {
  constructor(private readonly client: TournamentClient) {}

  async read(clock: () => Date): Promise<readonly ClockReading[]> {
    const answers = await Promise.allSettled(this.client.baseUrls.map((baseUrl) => this.ask(baseUrl, clock)));
    return answers.flatMap((answer) => (answer.status === 'fulfilled' ? [answer.value] : []));
  }

  private async ask(baseUrl: string, clock: () => Date): Promise<ClockReading> {
    const askedAt = clock();
    const { status, body } = await this.client.request(`${baseUrl}/internal/clock`, 'GET');
    const answeredAt = clock();
    const tournamentAt = new Date(String((body as { now?: unknown } | null)?.now));
    if (status !== 200 || Number.isNaN(tournamentAt.getTime())) throw new Error(`Tournament clock answered ${status}.`);
    return readClock({ askedAt, tournamentAt, answeredAt });
  }
}
