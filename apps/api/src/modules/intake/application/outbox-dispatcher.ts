import type { SettledPhotoState } from '@sapientum/contracts/sheets';
import { DeliveryRefused } from '../domain/delivery-refused.js';
import type { DeliveryPolicy, OutboxEntry, PhotoOutbox, TournamentSheets } from './ports.js';

export const DEFAULT_DELIVERY_POLICY: DeliveryPolicy = {
  batch: 4,
  firstRetryMs: 2000,
  maxRetryMs: 60_000,
  jitter: 0.25,
};

export interface DispatchReport {
  accepted: number;
  rejected: number;
  failed: number;
  stalled: number;
  errors: string[];
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
    const outcomes = await Promise.allSettled(entries.map((entry) => this.deliver(entry)));
    const count = (outcome: string) =>
      outcomes.filter((settled) => (settled.status === 'fulfilled' ? settled.value : 'failed') === outcome).length;
    const errors = outcomes.flatMap((settled) => (settled.status === 'rejected' ? [describe(settled.reason)] : []));
    return {
      accepted: count('accepted'),
      rejected: count('rejected'),
      failed: count('failed'),
      stalled: count('stalled'),
      errors,
    };
  }

  private async deliver(entry: OutboxEntry): Promise<SettledPhotoState | 'failed' | 'stalled'> {
    let outcome: SettledPhotoState;
    try {
      outcome = await this.tournament.photoReady(entry.sheetId, entry.photoId, entry.uploadedAt);
    } catch (error) {
      if (error instanceof DeliveryRefused) {
        await this.outbox.stall(entry.photoId, describe(error), this.clock());
        return 'stalled';
      }
      await this.outbox.postpone(entry.photoId, describe(error));
      return 'failed';
    }
    await this.outbox.settle(entry.photoId, outcome, this.clock());
    return outcome;
  }
}
