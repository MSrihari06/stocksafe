import { randomUUID } from 'node:crypto';
import { createEventEnvelope } from '@stocksafe/events';
import { describe, expect, it, vi } from 'vitest';
import {
  InventorySagaHandler,
  type InventorySagaStore,
  type InventorySagaTx,
} from './sagaHandler.js';

describe('Inventory saga handler idempotency (Step 4)', () => {
  it('confirms stock once and skips duplicate ConfirmStockRequested events', async () => {
    const processed = new Set<string>();
    const outbox: string[] = [];
    const confirmSpy = vi.fn(async () => 2);
    const releaseSpy = vi.fn(async () => 0);

    const store: InventorySagaStore = {
      async withTransaction<T>(fn: (tx: InventorySagaTx) => Promise<T>): Promise<T> {
        return fn({
          recordProcessedEvent: async (evt) => {
            if (processed.has(evt.eventId)) return false;
            processed.add(evt.eventId);
            return true;
          },
          confirmActiveReservations: confirmSpy,
          releaseActiveReservations: releaseSpy,
          enqueueOutbox: async ({ event }) => {
            outbox.push(event.type);
          },
        });
      },
    };

    const handler = new InventorySagaHandler(store);
    const commitOffset = vi.fn(async () => undefined);
    const cmd = createEventEnvelope({
      orderId: randomUUID(),
      type: 'ConfirmStockRequested',
      payload: { paymentId: randomUUID() },
    });

    expect(await handler.handleRawMessage({ rawValue: JSON.stringify(cmd), commitOffset })).toBe(
      'processed',
    );
    expect(await handler.handleRawMessage({ rawValue: JSON.stringify(cmd), commitOffset })).toBe(
      'duplicate',
    );
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(outbox).toEqual(['StockConfirmed']);
    expect(commitOffset).toHaveBeenCalledTimes(2);
  });
});
