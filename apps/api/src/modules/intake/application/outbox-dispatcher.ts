import type { DeliveryPolicy, OutboxEntry, PhotoOutbox, TournamentSheets } from './ports.js';

export const DEFAULT_DELIVERY_POLICY: DeliveryPolicy = { batch: 20, firstRetryMs: 2000, maxRetryMs: 60_000 };

export interface DispatchReport {
  accepted: number;
  rejected: number;
  failed: number;
}

export class OutboxDispatcher {
  constructor(
    private readonly outbox: PhotoOutbox,
    private readonly tournament: TournamentSheets,
    private readonly clock: () => Date,
    private readonly policy: DeliveryPolicy = DEFAULT_DELIVERY_POLICY,
  ) {}

  async dispatchOnce(): Promise<DispatchReport> {
    const entries = await this.outbox.claim(this.clock(), this.policy);
    const outcomes = await Promise.all(entries.map((entry) => this.deliver(entry)));
    return {
      accepted: outcomes.filter((outcome) => outcome === 'accepted').length,
      rejected: outcomes.filter((outcome) => outcome === 'rejected').length,
      failed: outcomes.filter((outcome) => outcome === 'failed').length,
    };
  }

  private async deliver(entry: OutboxEntry): Promise<'accepted' | 'rejected' | 'failed'> {
    let outcome: 'accepted' | 'rejected';
    try {
      outcome = await this.tournament.photoReady(entry.sheetId, entry.photoId, entry.uploadedAt);
    } catch (error) {
      await this.outbox.postpone(entry.photoId, error instanceof Error ? error.message : String(error));
      return 'failed';
    }
    await this.outbox.settle(entry.photoId, outcome, this.clock());
    return outcome;
  }
}
