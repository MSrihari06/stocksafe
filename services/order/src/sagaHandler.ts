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
import { assertValidOrderTransition, type OrderStatus } from './stateMachine.js';

export interface OutboxEmission {
  readonly topic: EventTopic;
  readonly event: DomainEvent;
}

export interface OrderSagaRow {
  readonly id: string;
  readonly userId: string;
  readonly status: OrderStatus;
  readonly totalAmountMinor: number;
  readonly currency: string | null;
}

export interface OrderSagaTx {
  recordProcessedEvent(event: DomainEvent): Promise<boolean>;
  getOrderForUpdate(orderId: string): Promise<OrderSagaRow | null>;
  updateOrderStatus(params: {
    readonly orderId: string;
    readonly status: OrderStatus;
    readonly reservationExpiresAt?: Date;
  }): Promise<void>;
  enqueueOutbox(emission: OutboxEmission): Promise<void>;
}

export interface OrderSagaStore {
  withTransaction<T>(fn: (tx: OrderSagaTx) => Promise<T>): Promise<T>;
}

export class PostgresOrderSagaStore implements OrderSagaStore {
  public constructor(private readonly pool: Pool) {}

  public async withTransaction<T>(fn: (tx: OrderSagaTx) => Promise<T>): Promise<T> {
    const client: PoolClient = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const tx: OrderSagaTx = {
        async recordProcessedEvent(event: DomainEvent): Promise<boolean> {
          const inserted = await client.query(
            `INSERT INTO orders.processed_events (event_id, event_type, order_id)
             VALUES ($1, $2, $3)
             ON CONFLICT (event_id) DO NOTHING
             RETURNING event_id`,
            [event.eventId, event.type, event.orderId],
          );
          return inserted.rowCount === 1;
        },
        async getOrderForUpdate(orderId: string): Promise<OrderSagaRow | null> {
          const res = await client.query<{
            id: string;
            user_id: string;
            status: OrderStatus;
            total_amount_minor: number;
            currency: string | null;
          }>(
            `SELECT id, user_id, status, total_amount_minor, currency
             FROM orders.orders
             WHERE id = $1
             FOR UPDATE`,
            [orderId],
          );
          const row = res.rows[0];
          if (!row) return null;
          return {
            id: row.id,
            userId: row.user_id,
            status: row.status,
            totalAmountMinor: row.total_amount_minor,
            currency: row.currency,
          };
        },
        async updateOrderStatus(params): Promise<void> {
          if (params.reservationExpiresAt) {
            await client.query(
              `UPDATE orders.orders
               SET status = $1, reservation_expires_at = $2, updated_at = NOW()
               WHERE id = $3`,
              [params.status, params.reservationExpiresAt, params.orderId],
            );
          } else {
            await client.query(
              `UPDATE orders.orders
               SET status = $1, updated_at = NOW()
               WHERE id = $2`,
              [params.status, params.orderId],
            );
          }
        },
        async enqueueOutbox(emission: OutboxEmission): Promise<void> {
          await insertOutboxEvent(client, 'orders', {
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

export class OrderSagaHandler {
  public constructor(private readonly store: OrderSagaStore) {}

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

          const order = await tx.getOrderForUpdate(event.orderId);
          if (!order) {
            return 'processed';
          }

          switch (event.type) {
            case 'StockReserved': {
              if (order.status !== 'PENDING') {
                return 'processed';
              }
              assertValidOrderTransition(order.status, 'RESERVED');
              await tx.updateOrderStatus({
                orderId: order.id,
                status: 'RESERVED',
                reservationExpiresAt: new Date(event.payload.expiresAt),
              });
              await tx.enqueueOutbox({
                topic: EVENT_TOPICS.ORDER_EVENTS,
                event: createEventEnvelope({
                  orderId: order.id,
                  type: 'OrderStatusChanged',
                  payload: {
                    userId: order.userId,
                    previousStatus: order.status,
                    status: 'RESERVED' as const,
                    totalAmountMinor: order.totalAmountMinor,
                    currency: order.currency,
                  },
                }),
              });
              return 'processed';
            }

            case 'StockReservationFailed': {
              if (order.status !== 'PENDING') {
                return 'processed';
              }
              assertValidOrderTransition(order.status, 'CANCELLED');
              await tx.updateOrderStatus({ orderId: order.id, status: 'CANCELLED' });
              await tx.enqueueOutbox({
                topic: EVENT_TOPICS.ORDER_EVENTS,
                event: createEventEnvelope({
                  orderId: order.id,
                  type: 'OrderStatusChanged',
                  payload: {
                    userId: order.userId,
                    previousStatus: order.status,
                    status: 'CANCELLED' as const,
                    totalAmountMinor: order.totalAmountMinor,
                    currency: order.currency,
                  },
                }),
              });
              return 'processed';
            }

            case 'PaymentCaptured': {
              if (order.status === 'PAID' || order.status === 'CONFIRMED') {
                return 'processed';
              }
              if (order.status === 'CANCELLED') {
                // Late payment after cancellation/expiry: NEVER reopen order; request refund.
                await tx.enqueueOutbox({
                  topic: EVENT_TOPICS.ORDER_COMMANDS,
                  event: createEventEnvelope({
                    orderId: order.id,
                    type: 'RefundRequested',
                    payload: {
                      providerPaymentId: event.payload.providerPaymentId,
                      amountMinor: event.payload.amountMinor,
                      currency: event.payload.currency,
                      reason: 'ORDER_CANCELLED' as const,
                    },
                  }),
                });
                return 'processed';
              }
              assertValidOrderTransition(order.status, 'PAID');
              await tx.updateOrderStatus({ orderId: order.id, status: 'PAID' });
              await tx.enqueueOutbox({
                topic: EVENT_TOPICS.ORDER_COMMANDS,
                event: createEventEnvelope({
                  orderId: order.id,
                  type: 'ConfirmStockRequested',
                  payload: { paymentId: event.payload.paymentId },
                }),
              });
              await tx.enqueueOutbox({
                topic: EVENT_TOPICS.ORDER_EVENTS,
                event: createEventEnvelope({
                  orderId: order.id,
                  type: 'OrderStatusChanged',
                  payload: {
                    userId: order.userId,
                    previousStatus: order.status,
                    status: 'PAID' as const,
                    totalAmountMinor: order.totalAmountMinor,
                    currency: order.currency,
                  },
                }),
              });
              return 'processed';
            }

            case 'PaymentFailed': {
              // Recoverable attempt failure: order stays RESERVED until expiry so user can retry.
              return 'processed';
            }

            case 'StockConfirmed': {
              if (order.status === 'CONFIRMED') {
                return 'processed';
              }
              assertValidOrderTransition(order.status, 'CONFIRMED');
              await tx.updateOrderStatus({ orderId: order.id, status: 'CONFIRMED' });
              await tx.enqueueOutbox({
                topic: EVENT_TOPICS.ORDER_EVENTS,
                event: createEventEnvelope({
                  orderId: order.id,
                  type: 'OrderStatusChanged',
                  payload: {
                    userId: order.userId,
                    previousStatus: order.status,
                    status: 'CONFIRMED' as const,
                    totalAmountMinor: order.totalAmountMinor,
                    currency: order.currency,
                  },
                }),
              });
              return 'processed';
            }

            case 'StockReleased': {
              if (order.status === 'CANCELLED' || order.status === 'CONFIRMED') {
                return 'processed';
              }
              assertValidOrderTransition(order.status, 'CANCELLED');
              await tx.updateOrderStatus({ orderId: order.id, status: 'CANCELLED' });
              await tx.enqueueOutbox({
                topic: EVENT_TOPICS.ORDER_EVENTS,
                event: createEventEnvelope({
                  orderId: order.id,
                  type: 'OrderStatusChanged',
                  payload: {
                    userId: order.userId,
                    previousStatus: order.status,
                    status: 'CANCELLED' as const,
                    totalAmountMinor: order.totalAmountMinor,
                    currency: order.currency,
                  },
                }),
              });
              return 'processed';
            }

            case 'RefundCompleted':
            case 'ReserveStockRequested':
            case 'ConfirmStockRequested':
            case 'ReleaseStockRequested':
            case 'RefundRequested':
            case 'OrderStatusChanged':
              return 'processed';
          }
        }),
      commitOffset: params.commitOffset,
    });
  }
}
