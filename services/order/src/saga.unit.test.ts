import { randomUUID } from 'node:crypto';
import {
  OutboxRelay,
  type EventPublisher,
  type OutboxRowRecord,
  type OutboxStore,
  type PublishMessage,
} from '@stocksafe/common';
import { createEventEnvelope, EVENT_TOPICS } from '@stocksafe/events';
import { describe, expect, it, vi } from 'vitest';
import {
  OrderSagaHandler,
  type OrderSagaRow,
  type OrderSagaStore,
  type OrderSagaTx,
  type OutboxEmission,
} from './sagaHandler.js';

class InMemoryOrderSagaStore implements OrderSagaStore {
  public readonly processed = new Set<string>();
  public readonly orders = new Map<string, OrderSagaRow>();
  public readonly outbox: OutboxEmission[] = [];

  public async withTransaction<T>(fn: (tx: OrderSagaTx) => Promise<T>): Promise<T> {
    const processedCopy = new Set(this.processed);
    const ordersCopy = new Map(this.orders);
    const outboxCopy = [...this.outbox];

    const tx: OrderSagaTx = {
      recordProcessedEvent: async (event) => {
        if (processedCopy.has(event.eventId)) return false;
        processedCopy.add(event.eventId);
        return true;
      },
      getOrderForUpdate: async (orderId) => ordersCopy.get(orderId) ?? null,
      updateOrderStatus: async ({ orderId, status }) => {
        const current = ordersCopy.get(orderId);
        if (current) {
          ordersCopy.set(orderId, { ...current, status });
        }
      },
      enqueueOutbox: async (emission) => {
        outboxCopy.push(emission);
      },
    };

    const result = await fn(tx);
    // Commit staged state on success only.
    this.processed.clear();
    for (const id of processedCopy) this.processed.add(id);
    this.orders.clear();
    for (const [k, v] of ordersCopy) this.orders.set(k, v);
    this.outbox.length = 0;
    this.outbox.push(...outboxCopy);
    return result;
  }
}

class InMemoryOutboxStore implements OutboxStore {
  public readonly rows: OutboxRowRecord[] = [];

  public addPending(
    topic: string,
    orderId: string,
    eventType: string,
    payload: Record<string, unknown>,
  ) {
    this.rows.push({
      id: randomUUID(),
      topic,
      messageKey: orderId,
      eventType,
      payload,
      attempts: 0,
      createdAt: new Date(),
      publishedAt: null,
      nextAttemptAt: new Date(0),
      lastError: null,
    });
  }

  public async claimPending(limit: number): Promise<OutboxRowRecord[]> {
    return this.rows
      .filter((r) => r.publishedAt === null && r.nextAttemptAt.getTime() <= Date.now())
      .slice(0, limit);
  }

  public async markPublished(id: string): Promise<void> {
    const idx = this.rows.findIndex((r) => r.id === id);
    const existing = this.rows[idx];
    if (idx !== -1 && existing) {
      this.rows[idx] = { ...existing, publishedAt: new Date(), lastError: null };
    }
  }

  public async markRetry(params: {
    readonly id: string;
    readonly attempts: number;
    readonly nextAttemptAt: Date;
    readonly lastError: string;
  }): Promise<void> {
    const idx = this.rows.findIndex((r) => r.id === params.id);
    const existing = this.rows[idx];
    if (idx !== -1 && existing) {
      this.rows[idx] = {
        ...existing,
        attempts: params.attempts,
        nextAttemptAt: params.nextAttemptAt,
        lastError: params.lastError,
      };
    }
  }
}

describe('Order saga orchestrator & outbox (Step 4)', () => {
  it('orchestrates happy path PENDING -> RESERVED -> PAID -> CONFIRMED with outbox events', async () => {
    const store = new InMemoryOrderSagaStore();
    const orderId = randomUUID();
    const userId = randomUUID();
    store.orders.set(orderId, {
      id: orderId,
      userId,
      status: 'PENDING',
      totalAmountMinor: 25000,
      currency: 'INR',
    });

    const handler = new OrderSagaHandler(store);
    const commitOffset = vi.fn(async () => undefined);

    const reservedEvt = createEventEnvelope({
      orderId,
      type: 'StockReserved',
      payload: {
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        items: [
          {
            productId: randomUUID(),
            productName: 'Shoe',
            unitPriceMinor: 25000,
            currency: 'INR',
            quantity: 1,
          },
        ],
      },
    });
    expect(
      await handler.handleRawMessage({ rawValue: JSON.stringify(reservedEvt), commitOffset }),
    ).toBe('processed');
    expect(store.orders.get(orderId)?.status).toBe('RESERVED');

    const paidEvt = createEventEnvelope({
      orderId,
      type: 'PaymentCaptured',
      payload: {
        paymentId: randomUUID(),
        providerPaymentId: 'pay_1',
        amountMinor: 25000,
        currency: 'INR',
      },
    });
    expect(
      await handler.handleRawMessage({ rawValue: JSON.stringify(paidEvt), commitOffset }),
    ).toBe('processed');
    expect(store.orders.get(orderId)?.status).toBe('PAID');

    const confirmedEvt = createEventEnvelope({
      orderId,
      type: 'StockConfirmed',
      payload: { confirmedCount: 1 },
    });
    expect(
      await handler.handleRawMessage({ rawValue: JSON.stringify(confirmedEvt), commitOffset }),
    ).toBe('processed');
    expect(store.orders.get(orderId)?.status).toBe('CONFIRMED');
    expect(commitOffset).toHaveBeenCalledTimes(3);

    expect(store.outbox.map((e) => e.event.type)).toEqual([
      'OrderStatusChanged',
      'ConfirmStockRequested',
      'OrderStatusChanged',
      'OrderStatusChanged',
    ]);
  });

  it('ignores duplicate event and handles consumer crash before offset commit safely', async () => {
    const store = new InMemoryOrderSagaStore();
    const orderId = randomUUID();
    store.orders.set(orderId, {
      id: orderId,
      userId: randomUUID(),
      status: 'RESERVED',
      totalAmountMinor: 5000,
      currency: 'INR',
    });

    const handler = new OrderSagaHandler(store);
    const paidEvt = createEventEnvelope({
      orderId,
      type: 'PaymentCaptured',
      payload: {
        paymentId: randomUUID(),
        providerPaymentId: 'pay_dup',
        amountMinor: 5000,
        currency: 'INR',
      },
    });

    // Simulate process crash right after DB commit, BEFORE commitOffset succeeds.
    await expect(
      handler.handleRawMessage({
        rawValue: JSON.stringify(paidEvt),
        commitOffset: async () => {
          throw new Error('simulated crash before Kafka offset commit');
        },
      }),
    ).rejects.toThrow(/simulated crash/);

    expect(store.orders.get(orderId)?.status).toBe('PAID');
    expect(store.outbox).toHaveLength(2); // ConfirmStockRequested + OrderStatusChanged

    // Kafka redelivers exact same event after restart: processed_events deduplicates.
    const commitAfterRestart = vi.fn(async () => undefined);
    const redelivery = await handler.handleRawMessage({
      rawValue: JSON.stringify(paidEvt),
      commitOffset: commitAfterRestart,
    });
    expect(redelivery).toBe('duplicate');
    expect(commitAfterRestart).toHaveBeenCalledTimes(1);
    expect(store.outbox).toHaveLength(2); // NO duplicate outbox rows emitted!
  });

  it('emits RefundRequested when PaymentCaptured arrives for an already CANCELLED order', async () => {
    const store = new InMemoryOrderSagaStore();
    const orderId = randomUUID();
    store.orders.set(orderId, {
      id: orderId,
      userId: randomUUID(),
      status: 'CANCELLED',
      totalAmountMinor: 5000,
      currency: 'INR',
    });

    const handler = new OrderSagaHandler(store);
    const latePaid = createEventEnvelope({
      orderId,
      type: 'PaymentCaptured',
      payload: {
        paymentId: randomUUID(),
        providerPaymentId: 'pay_late',
        amountMinor: 5000,
        currency: 'INR',
      },
    });
    await handler.handleRawMessage({
      rawValue: JSON.stringify(latePaid),
      commitOffset: async () => undefined,
    });

    expect(store.orders.get(orderId)?.status).toBe('CANCELLED');
    expect(store.outbox).toHaveLength(1);
    expect(store.outbox[0]?.event.type).toBe('RefundRequested');
  });

  it('keeps outbox row pending while Kafka is down and publishes keyed by orderId on recovery', async () => {
    const outboxStore = new InMemoryOutboxStore();
    const orderId = randomUUID();
    const event = createEventEnvelope({
      orderId,
      type: 'OrderStatusChanged',
      payload: {
        userId: randomUUID(),
        previousStatus: 'PENDING',
        status: 'RESERVED',
        totalAmountMinor: 9900,
        currency: 'INR',
      },
    });
    outboxStore.addPending(
      EVENT_TOPICS.ORDER_EVENTS,
      orderId,
      event.type,
      event as unknown as Record<string, unknown>,
    );

    let kafkaDown = true;
    const publishedMessages: PublishMessage[] = [];
    const publisher: EventPublisher = {
      publish: async (msg) => {
        if (kafkaDown) {
          throw new Error('ECONNREFUSED redpanda:9092');
        }
        publishedMessages.push(msg);
      },
    };

    let fakeNow = 1_000_000;
    const relay = new OutboxRelay({
      store: outboxStore,
      publisher,
      baseBackoffMs: 1_000,
      now: () => fakeNow,
    });

    // Kafka is down during the order -> row stays unpublished with backoff retry scheduled.
    const failStats = await relay.runOnce();
    expect(failStats).toEqual({ claimed: 1, published: 0, failed: 1 });
    expect(outboxStore.rows[0]?.publishedAt).toBeNull();
    expect(outboxStore.rows[0]?.attempts).toBe(1);
    expect(outboxStore.rows[0]?.lastError).toContain('ECONNREFUSED');

    // Kafka recovers -> relay drains backlog with orderId partition key.
    kafkaDown = false;
    fakeNow += 5_000;
    outboxStore.rows[0] = {
      ...(outboxStore.rows[0] as OutboxRowRecord),
      nextAttemptAt: new Date(0),
    };
    const okStats = await relay.runOnce();
    expect(okStats).toEqual({ claimed: 1, published: 1, failed: 0 });
    expect(outboxStore.rows[0]?.publishedAt).not.toBeNull();
    expect(publishedMessages).toHaveLength(1);
    expect(publishedMessages[0]?.key).toBe(orderId);
    expect(publishedMessages[0]?.topic).toBe(EVENT_TOPICS.ORDER_EVENTS);
  });
});
