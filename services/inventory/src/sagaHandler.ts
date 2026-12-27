import {
  insertOutboxEvent,
  processMessageAtLeastOnce,
  type ProcessMessageOutcome,
} from '@stocksafe/common';
import {
  createEventEnvelope,
  EVENT_TOPICS,
  parseDomainEvent,
  type DomainEvent,
  type EventTopic,
} from '@stocksafe/events';
import type { Pool, PoolClient } from 'pg';

export interface InventorySagaTx {
  recordProcessedEvent(event: DomainEvent): Promise<boolean>;
  confirmActiveReservations(orderId: string): Promise<number>;
  releaseActiveReservations(orderId: string): Promise<number>;
  enqueueOutbox(emission: {
    readonly topic: EventTopic;
    readonly event: DomainEvent;
  }): Promise<void>;
}

export interface InventorySagaStore {
  withTransaction<T>(fn: (tx: InventorySagaTx) => Promise<T>): Promise<T>;
}

export class PostgresInventorySagaStore implements InventorySagaStore {
  public constructor(private readonly pool: Pool) {}

  public async withTransaction<T>(fn: (tx: InventorySagaTx) => Promise<T>): Promise<T> {
    const client: PoolClient = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const tx: InventorySagaTx = {
        async recordProcessedEvent(event: DomainEvent): Promise<boolean> {
          const inserted = await client.query(
            `INSERT INTO inventory.processed_events (event_id, event_type, order_id)
             VALUES ($1, $2, $3)
             ON CONFLICT (event_id) DO NOTHING
             RETURNING event_id`,
            [event.eventId, event.type, event.orderId],
          );
          return inserted.rowCount === 1;
        },
        async confirmActiveReservations(orderId: string): Promise<number> {
          const rowsResult = await client.query<{
            id: string;
            product_id: string;
            quantity: number;
          }>(
            `SELECT id, product_id, quantity
             FROM inventory.reservations
             WHERE order_id = $1 AND status = 'ACTIVE'
             ORDER BY product_id ASC
             FOR UPDATE`,
            [orderId],
          );
          let count = 0;
          for (const row of rowsResult.rows) {
            const transitioned = await client.query(
              `UPDATE inventory.reservations
               SET status = 'CONSUMED', updated_at = NOW()
               WHERE id = $1 AND status = 'ACTIVE'`,
              [row.id],
            );
            if (transitioned.rowCount !== 1) continue;
            const moved = await client.query(
              `UPDATE inventory.stock
               SET reserved_qty = reserved_qty - $1,
                   sold_qty = sold_qty + $1,
                   updated_at = NOW()
               WHERE product_id = $2 AND reserved_qty >= $1`,
              [row.quantity, row.product_id],
            );
            if (moved.rowCount !== 1) {
              throw new Error(`Stock invariant error confirming product ${row.product_id}`);
            }
            count += 1;
          }
          return count;
        },
        async releaseActiveReservations(orderId: string): Promise<number> {
          const rowsResult = await client.query<{
            id: string;
            product_id: string;
            quantity: number;
          }>(
            `SELECT id, product_id, quantity
             FROM inventory.reservations
             WHERE order_id = $1 AND status = 'ACTIVE'
             ORDER BY product_id ASC
             FOR UPDATE`,
            [orderId],
          );
          let count = 0;
          for (const row of rowsResult.rows) {
            const transitioned = await client.query(
              `UPDATE inventory.reservations
               SET status = 'RELEASED', updated_at = NOW()
               WHERE id = $1 AND status = 'ACTIVE'`,
              [row.id],
            );
            if (transitioned.rowCount !== 1) continue;
            const released = await client.query(
              `UPDATE inventory.stock
               SET reserved_qty = reserved_qty - $1,
                   available_qty = available_qty + $1,
                   updated_at = NOW()
               WHERE product_id = $2 AND reserved_qty >= $1`,
              [row.quantity, row.product_id],
            );
            if (released.rowCount !== 1) {
              throw new Error(`Stock invariant error releasing product ${row.product_id}`);
            }
            count += 1;
          }
          return count;
        },
        async enqueueOutbox(emission): Promise<void> {
          await insertOutboxEvent(client, 'inventory', {
            topic: emission.topic,
            event: emission.event,
          });
        },
      };
      const result = await fn(tx);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
}

export class InventorySagaHandler {
  public constructor(private readonly store: InventorySagaStore) {}

  public async handleRawMessage(params: {
    readonly rawValue: string;
    readonly commitOffset: () => Promise<void>;
  }): Promise<ProcessMessageOutcome> {
    const event = parseDomainEvent(JSON.parse(params.rawValue));
    return processMessageAtLeastOnce({
      event: {
        eventId: event.eventId,
        eventType: event.type,
        orderId: event.orderId,
      },
      runAtomically: () =>
        this.store.withTransaction(async (tx) => {
          const isNew = await tx.recordProcessedEvent(event);
          if (!isNew) {
            return 'duplicate';
          }

          if (event.type === 'ConfirmStockRequested') {
            const confirmedCount = await tx.confirmActiveReservations(event.orderId);
            await tx.enqueueOutbox({
              topic: EVENT_TOPICS.INVENTORY_EVENTS,
              event: createEventEnvelope({
                orderId: event.orderId,
                type: 'StockConfirmed',
                payload: { confirmedCount },
              }),
            });
          } else if (event.type === 'ReleaseStockRequested') {
            const releasedCount = await tx.releaseActiveReservations(event.orderId);
            await tx.enqueueOutbox({
              topic: EVENT_TOPICS.INVENTORY_EVENTS,
              event: createEventEnvelope({
                orderId: event.orderId,
                type: 'StockReleased',
                payload: { releasedCount },
              }),
            });
          }
          return 'processed';
        }),
      commitOffset: params.commitOffset,
    });
  }
}
