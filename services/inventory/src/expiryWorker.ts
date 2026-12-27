import { insertOutboxEvent } from '@stocksafe/common';
import { createEventEnvelope, EVENT_TOPICS } from '@stocksafe/events';
import type { Pool } from 'pg';

export interface ExpireResult {
  readonly expiredCount: number;
  readonly affectedOrderIds: string[];
}

export interface ExpiryStore {
  /**
   * Claims and expires due ACTIVE reservations atomically one order at a time.
   * Uses `FOR UPDATE SKIP LOCKED` + `status = 'ACTIVE'` guards so concurrent workers
   * can never release the same stock twice, and mid-batch crashes leave remaining
   * rows untouched for the next tick.
   */
  expireNextOrder(): Promise<string | null>;
}

export class PostgresExpiryStore implements ExpiryStore {
  public constructor(private readonly pool: Pool) {}

  public async expireNextOrder(): Promise<string | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const candidate = await client.query<{ order_id: string }>(
        `SELECT order_id
         FROM inventory.reservations
         WHERE status = 'ACTIVE' AND expires_at <= NOW()
         ORDER BY expires_at ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED`,
      );
      const orderId = candidate.rows[0]?.order_id;
      if (!orderId) {
        await client.query('COMMIT');
        return null;
      }

      const rows = await client.query<{ id: string; product_id: string; quantity: number }>(
        `SELECT id, product_id, quantity
         FROM inventory.reservations
         WHERE order_id = $1 AND status = 'ACTIVE'
         ORDER BY product_id ASC
         FOR UPDATE SKIP LOCKED`,
        [orderId],
      );

      let releasedCount = 0;
      for (const row of rows.rows) {
        const transitioned = await client.query(
          `UPDATE inventory.reservations
           SET status = 'EXPIRED', updated_at = NOW()
           WHERE id = $1 AND status = 'ACTIVE'`,
          [row.id],
        );
        if (transitioned.rowCount !== 1) {
          continue;
        }
        const restocked = await client.query(
          `UPDATE inventory.stock
           SET reserved_qty = reserved_qty - $1,
               available_qty = available_qty + $1,
               updated_at = NOW()
           WHERE product_id = $2 AND reserved_qty >= $1`,
          [row.quantity, row.product_id],
        );
        if (restocked.rowCount !== 1) {
          throw new Error(`Stock invariant error expiring reservation ${row.id}`);
        }
        releasedCount += 1;
      }

      if (releasedCount > 0) {
        await insertOutboxEvent(client, 'inventory', {
          topic: EVENT_TOPICS.INVENTORY_EVENTS,
          event: createEventEnvelope({
            orderId,
            type: 'StockReleased',
            payload: { releasedCount },
          }),
        });
      }

      await client.query('COMMIT');
      return releasedCount > 0 ? orderId : null;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
}

export class ReservationExpiryWorker {
  public constructor(
    private readonly store: ExpiryStore,
    private readonly batchSize = 50,
  ) {}

  public async runOnce(): Promise<ExpireResult> {
    const affectedOrderIds: string[] = [];
    for (let i = 0; i < this.batchSize; i += 1) {
      const orderId = await this.store.expireNextOrder();
      if (!orderId) {
        break;
      }
      affectedOrderIds.push(orderId);
    }
    return { expiredCount: affectedOrderIds.length, affectedOrderIds };
  }
}
