import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  OutboxRelay,
  PostgresOutboxStore,
  runMigrations,
  type PublishMessage,
} from '@stocksafe/common';
import { createEventEnvelope, EVENT_TOPICS } from '@stocksafe/events';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { OrderSagaHandler, PostgresOrderSagaStore } from '../services/order/src/sagaHandler.js';

const silentLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };

describe('Step 4 PostgreSQL integration: outbox relay & idempotent consumer', () => {
  let pool: Pool;

  beforeAll(async () => {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error('DATABASE_URL is required for Step 4 integration tests.');
    }
    pool = new Pool({ connectionString: databaseUrl });
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    await runMigrations({
      pool,
      schema: 'orders',
      migrationsDir: path.resolve(currentDir, '../services/order/migrations'),
      logger: silentLogger,
    });
  });

  beforeEach(async () => {
    await pool.query(
      'TRUNCATE TABLE orders.processed_events, orders.outbox, orders.idempotency_keys, orders.order_items, orders.orders CASCADE',
    );
  });

  afterAll(async () => {
    if (pool) await pool.end();
  });

  it('commits state + outbox atomically, handles duplicate after crash, and relays keyed by orderId', async () => {
    const orderId = randomUUID();
    const userId = randomUUID();
    await pool.query(
      `INSERT INTO orders.orders (id, user_id, status, total_amount_minor, currency, reservation_expires_at)
       VALUES ($1, $2, 'RESERVED', 15000, 'INR', NOW() + INTERVAL '10 minutes')`,
      [orderId, userId],
    );

    const sagaStore = new PostgresOrderSagaStore(pool);
    const handler = new OrderSagaHandler(sagaStore);
    const paidEvt = createEventEnvelope({
      orderId,
      type: 'PaymentCaptured',
      payload: {
        paymentId: randomUUID(),
        providerPaymentId: 'pay_pg_step4',
        amountMinor: 15000,
        currency: 'INR',
      },
    });

    await expect(
      handler.handleRawMessage({
        rawValue: JSON.stringify(paidEvt),
        commitOffset: async () => {
          throw new Error('crash before offset commit');
        },
      }),
    ).rejects.toThrow(/crash before offset commit/);

    expect(
      await handler.handleRawMessage({
        rawValue: JSON.stringify(paidEvt),
        commitOffset: async () => undefined,
      }),
    ).toBe('duplicate');

    const sent: PublishMessage[] = [];
    const relay = new OutboxRelay({
      store: new PostgresOutboxStore(pool, 'orders'),
      publisher: {
        publish: async (msg) => {
          sent.push(msg);
        },
      },
    });

    const stats = await relay.runOnce();
    expect(stats).toEqual({ claimed: 2, published: 2, failed: 0 });
    expect(sent.every((m) => m.key === orderId)).toBe(true);
    expect(sent.some((m) => m.topic === EVENT_TOPICS.ORDER_COMMANDS)).toBe(true);
    expect(sent.some((m) => m.topic === EVENT_TOPICS.ORDER_EVENTS)).toBe(true);
  });
});
