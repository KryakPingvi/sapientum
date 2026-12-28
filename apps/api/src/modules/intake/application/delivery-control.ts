import type { DeliverySummary } from '@sapientum/contracts/sheets';
import type { PhotoDeliveries } from './ports.js';

export const STALLED_SHOWN = 100;

export class DeliveryControl {
  constructor(
    private readonly deliveries: PhotoDeliveries,
    private readonly clock: () => Date,
  ) {}

  summary(): Promise<DeliverySummary> {
    return this.deliveries.summary(STALLED_SHOWN);
  }

  async resume(): Promise<{ resumed: number }> {
    return { resumed: await this.deliveries.resume(this.clock()) };
  }
}
