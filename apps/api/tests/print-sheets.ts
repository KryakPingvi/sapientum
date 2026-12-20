import assert from 'node:assert/strict';
import type { PrintDocument } from '@sapientum/contracts/printing';

export function cut<Card>({ pages }: PrintDocument<Card>, perPage: number): Card[] {
  assert.ok(pages.every((page) => page.length === perPage));
  const result: Card[] = [];
  for (let slot = 0; slot < perPage; slot++) {
    for (const page of pages) {
      const card = page[slot]!;
      if (card !== null) result.push(card);
    }
  }
  return result;
}
