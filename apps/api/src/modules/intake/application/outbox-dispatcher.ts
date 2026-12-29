import type { SettledPhotoState } from '@sapientum/contracts/sheets';
import { DeliveryRefused } from '../domain/delivery-refused.js';
import type { DeliveryPolicy, OutboxEntry, PhotoOutbox, TournamentSheets } from './ports.js';

export const DEFAULT_DELIVERY_POLICY: DeliveryPolicy = {
  batch: 4,
  firstRetryMs: 2000,
  maxRetryMs: 60_000,
  jitter: 0.25,
  settleMs: 10_000,
};

export interface DispatchReport {
  accepted: number;
  rejected: number;
  failed: number;
  stalled: number;
  superseded: number;
  errors: string[];
}

type DeliveryOutcome = SettledPhotoState | 'failed' | 'stalled' | 'superseded';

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
    const leaseMs = this.tournament.budgetMs + this.policy.settleMs;
    const entries = await this.outbox.claim(this.clock(), this.policy.batch, leaseMs);
    const outcomes = await Promise.allSettled(entries.map((entry) => this.deliver(entry)));
    const count = (outcome: DeliveryOutcome) =>
      outcomes.filter((settled) => (settled.status === 'fulfilled' ? settled.value : 'failed') === outcome).length;
    const errors = outcomes.flatMap((settled) => (settled.status === 'rejected' ? [describe(settled.reason)] : []));
    return {
      accepted: count('accepted'),
      rejected: count('rejected'),
      failed: count('failed'),
      stalled: count('stalled'),
      superseded: count('superseded'),
      errors,
    };
  }

  private async deliver(entry: OutboxEntry): Promise<DeliveryOutcome> {
    let outcome: SettledPhotoState;
    try {
      outcome = await this.tournament.photoReady(entry);
    } catch (error) {
      if (error instanceof DeliveryRefused) {
        return (await this.outbox.stall(entry, describe(error), this.clock())) ? 'stalled' : 'superseded';
      }
      return (await this.outbox.postpone(entry, describe(error), this.retryAt(entry.attempts)))
        ? 'failed'
        : 'superseded';
    }
    return (await this.outbox.settle(entry, outcome, this.clock())) ? outcome : 'superseded';
  }

  private retryAt(attempts: number): Date {
    const { firstRetryMs, maxRetryMs, jitter } = this.policy;
    const pause = Math.min(maxRetryMs, firstRetryMs * 2 ** (attempts - 1)) * (1 - jitter * Math.random());
    return new Date(this.clock().getTime() + pause);
  }
}
