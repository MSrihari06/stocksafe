import { AppError, insertOutboxEvent } from '@stocksafe/common';
import { createEventEnvelope, EVENT_TOPICS } from '@stocksafe/events';
import type { Pool } from 'pg';
import { assertValidOrderTransition, type OrderStatus } from './stateMachine.js';

export interface OrderRecord {
  readonly id: string;
  readonly userId: string;
  readonly status: OrderStatus;
  readonly totalAmountMinor: number;
  readonly currency: string | null;
  readonly reservationExpiresAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface OrderItemRecord {
  readonly id: string;
  readonly orderId: string;
  readonly productId: string;
  readonly productNameSnapshot: string;
  readonly unitPriceMinor: number;
  readonly quantity: number;
  readonly lineTotalMinor: number;
}

export interface IdempotencyRecord {
  readonly id: string;
  readonly userId: string;
  readonly key: string;
  readonly requestHash: string;
  readonly orderId: string | null;
  readonly statusCode: number | null;
  readonly responseBody: Record<string, unknown> | null;
  readonly state: 'IN_PROGRESS' | 'COMPLETED';
  readonly createdAt: Date;
  readonly expiresAt: Date;
}

export type ClaimIdempotencyResult =
  { readonly acquired: true } | { readonly acquired: false; readonly existing: IdempotencyRecord };

export interface ReserveOrderTxParams {
  readonly orderId: string;
  readonly userId: string;
  readonly idempotencyKey: string;
  readonly currency: string;
  readonly totalAmountMinor: number;
  readonly reservationExpiresAt: Date;
  readonly items: readonly OrderItemRecord[];
  readonly buildResponseBody: (
    order: OrderRecord,
    items: readonly OrderItemRecord[],
  ) => Record<string, unknown>;
}

export interface MarkOrderPaidResult {
  readonly order: OrderRecord;
  readonly changed: boolean;
  readonly requiresRefund: boolean;
}

export interface OrderRepository {
  claimIdempotencyKey(params: {
    readonly id: string;
    readonly userId: string;
    readonly key: string;
    readonly requestHash: string;
    readonly expiresAt: Date;
  }): Promise<ClaimIdempotencyResult>;
  completeIdempotencyKey(params: {
    readonly userId: string;
    readonly key: string;
    readonly orderId: string | null;
    readonly statusCode: number;
    readonly responseBody: Record<string, unknown>;
  }): Promise<void>;
  deleteIdempotencyKey(params: { readonly userId: string; readonly key: string }): Promise<void>;
  createPendingOrder(params: {
    readonly id: string;
    readonly userId: string;
  }): Promise<OrderRecord>;
  markOrderReservedAndCompleteKey(params: ReserveOrderTxParams): Promise<OrderRecord>;
  transitionOrderStatus(params: {
    readonly orderId: string;
    readonly to: OrderStatus;
  }): Promise<OrderRecord>;
  listOrdersByUser(params: {
    readonly userId: string;
    readonly page: number;
    readonly limit: number;
  }): Promise<{ items: OrderRecord[]; total: number }>;
  listAllOrders(params: {
    readonly page: number;
    readonly limit: number;
    readonly search?: string;
    readonly status?: OrderStatus;
  }): Promise<{ items: OrderRecord[]; total: number }>;
  findOrderByIdForUser(params: {
    readonly orderId: string;
    readonly userId: string;
  }): Promise<{ order: OrderRecord; items: OrderItemRecord[] } | null>;
  findOrderByIdInternal(orderId: string): Promise<OrderRecord | null>;
  markOrderPaid(orderId: string): Promise<MarkOrderPaidResult>;
}

interface OrderRow {
  id: string;
  user_id: string;
  status: OrderStatus;
  total_amount_minor: number;
  currency: string | null;
  reservation_expires_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

interface OrderItemRow {
  id: string;
  order_id: string;
  product_id: string;
  product_name_snapshot: string;
  unit_price_minor: number;
  quantity: number;
  line_total_minor: number;
}

interface IdempotencyRow {
  id: string;
  user_id: string;
  key: string;
  request_hash: string;
  order_id: string | null;
  status_code: number | null;
  response_body: Record<string, unknown> | null;
  state: 'IN_PROGRESS' | 'COMPLETED';
  created_at: Date;
  expires_at: Date;
}

function mapOrder(row: OrderRow): OrderRecord {
  return {
    id: row.id,
    userId: row.user_id,
    status: row.status,
    totalAmountMinor: row.total_amount_minor,
    currency: row.currency,
    reservationExpiresAt: row.reservation_expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapOrderItem(row: OrderItemRow): OrderItemRecord {
  return {
    id: row.id,
    orderId: row.order_id,
    productId: row.product_id,
    productNameSnapshot: row.product_name_snapshot,
    unitPriceMinor: row.unit_price_minor,
    quantity: row.quantity,
    lineTotalMinor: row.line_total_minor,
  };
}

function mapIdempotency(row: IdempotencyRow): IdempotencyRecord {
  return {
    id: row.id,
    userId: row.user_id,
    key: row.key,
    requestHash: row.request_hash,
    orderId: row.order_id,
    statusCode: row.status_code,
    responseBody: row.response_body,
    state: row.state,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

export class PostgresOrderRepository implements OrderRepository {
  public constructor(private readonly pool: Pool) {}

  public async claimIdempotencyKey(params: {
    readonly id: string;
    readonly userId: string;
    readonly key: string;
    readonly requestHash: string;
    readonly expiresAt: Date;
  }): Promise<ClaimIdempotencyResult> {
    const inserted = await this.pool.query(
      `INSERT INTO orders.idempotency_keys (id, user_id, key, request_hash, state, expires_at)
       VALUES ($1, $2, $3, $4, 'IN_PROGRESS', $5)
       ON CONFLICT (user_id, key) DO NOTHING
       RETURNING id`,
      [params.id, params.userId, params.key, params.requestHash, params.expiresAt],
    );
    if (inserted.rowCount === 1) {
      return { acquired: true };
    }

    const existingResult = await this.pool.query<IdempotencyRow>(
      `SELECT id, user_id, key, request_hash, order_id, status_code, response_body, state, created_at, expires_at
       FROM orders.idempotency_keys
       WHERE user_id = $1 AND key = $2`,
      [params.userId, params.key],
    );
    const existingRow = existingResult.rows[0];
    if (!existingRow) {
      throw new AppError(409, 'IDEMPOTENCY_IN_PROGRESS', 'Request is currently being processed');
    }
    return { acquired: false, existing: mapIdempotency(existingRow) };
  }

  public async completeIdempotencyKey(params: {
    readonly userId: string;
    readonly key: string;
    readonly orderId: string | null;
    readonly statusCode: number;
    readonly responseBody: Record<string, unknown>;
  }): Promise<void> {
    await this.pool.query(
      `UPDATE orders.idempotency_keys
       SET order_id = $1,
           status_code = $2,
           response_body = $3::jsonb,
           state = 'COMPLETED'
       WHERE user_id = $4 AND key = $5`,
      [
        params.orderId,
        params.statusCode,
        JSON.stringify(params.responseBody),
        params.userId,
        params.key,
      ],
    );
  }

  public async deleteIdempotencyKey(params: {
    readonly userId: string;
    readonly key: string;
  }): Promise<void> {
    await this.pool.query(
      `DELETE FROM orders.idempotency_keys
       WHERE user_id = $1 AND key = $2 AND state = 'IN_PROGRESS'`,
      [params.userId, params.key],
    );
  }

  public async createPendingOrder(params: {
    readonly id: string;
    readonly userId: string;
  }): Promise<OrderRecord> {
    const result = await this.pool.query<OrderRow>(
      `INSERT INTO orders.orders (id, user_id, status, total_amount_minor)
       VALUES ($1, $2, 'PENDING', 0)
       RETURNING id, user_id, status, total_amount_minor, currency, reservation_expires_at, created_at, updated_at`,
      [params.id, params.userId],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error('Failed to create pending order');
    }
    return mapOrder(row);
  }

  public async markOrderReservedAndCompleteKey(params: ReserveOrderTxParams): Promise<OrderRecord> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const locked = await client.query<{ status: OrderStatus }>(
        'SELECT status FROM orders.orders WHERE id = $1 FOR UPDATE',
        [params.orderId],
      );
      const currentStatus = locked.rows[0]?.status;
      if (!currentStatus) {
        throw new AppError(404, 'NOT_FOUND', 'Order not found');
      }
      assertValidOrderTransition(currentStatus, 'RESERVED');

      const updatedOrderResult = await client.query<OrderRow>(
        `UPDATE orders.orders
         SET status = 'RESERVED',
             total_amount_minor = $1,
             currency = $2,
             reservation_expires_at = $3,
             updated_at = NOW()
         WHERE id = $4 AND status = 'PENDING'
         RETURNING id, user_id, status, total_amount_minor, currency, reservation_expires_at, created_at, updated_at`,
        [params.totalAmountMinor, params.currency, params.reservationExpiresAt, params.orderId],
      );
      const orderRow = updatedOrderResult.rows[0];
      if (!orderRow) {
        throw new AppError(
          409,
          'INVALID_ORDER_STATE_TRANSITION',
          'Order could not transition to RESERVED',
        );
      }

      for (const item of params.items) {
        await client.query(
          `INSERT INTO orders.order_items (
             id, order_id, product_id, product_name_snapshot, unit_price_minor, quantity, line_total_minor
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            item.id,
            item.orderId,
            item.productId,
            item.productNameSnapshot,
            item.unitPriceMinor,
            item.quantity,
            item.lineTotalMinor,
          ],
        );
      }

      const order = mapOrder(orderRow);
      const responseBody = params.buildResponseBody(order, params.items);

      // Persist order state + idempotency completion + outbox event in the same transaction.
      await client.query(
        `UPDATE orders.idempotency_keys
         SET order_id = $1,
             status_code = 201,
             response_body = $2::jsonb,
             state = 'COMPLETED'
         WHERE user_id = $3 AND key = $4`,
        [order.id, JSON.stringify(responseBody), params.userId, params.idempotencyKey],
      );

      await insertOutboxEvent(client, 'orders', {
        topic: EVENT_TOPICS.ORDER_EVENTS,
        event: createEventEnvelope({
          orderId: order.id,
          type: 'OrderStatusChanged',
          payload: {
            userId: order.userId,
            previousStatus: 'PENDING',
            status: 'RESERVED',
            totalAmountMinor: order.totalAmountMinor,
            currency: order.currency,
          },
        }),
      });

      await client.query('COMMIT');
      return order;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  public async transitionOrderStatus(params: {
    readonly orderId: string;
    readonly to: OrderStatus;
  }): Promise<OrderRecord> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const locked = await client.query<{ status: OrderStatus }>(
        'SELECT status FROM orders.orders WHERE id = $1 FOR UPDATE',
        [params.orderId],
      );
      const current = locked.rows[0]?.status;
      if (!current) {
        throw new AppError(404, 'NOT_FOUND', 'Order not found');
      }
      assertValidOrderTransition(current, params.to);

      const updated = await client.query<OrderRow>(
        `UPDATE orders.orders
         SET status = $1, updated_at = NOW()
         WHERE id = $2 AND status = $3
         RETURNING id, user_id, status, total_amount_minor, currency, reservation_expires_at, created_at, updated_at`,
        [params.to, params.orderId, current],
      );
      await client.query('COMMIT');
      const row = updated.rows[0];
      if (!row) {
        throw new AppError(
          409,
          'INVALID_ORDER_STATE_TRANSITION',
          'Order state changed concurrently',
        );
      }
      return mapOrder(row);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  public async listOrdersByUser(params: {
    readonly userId: string;
    readonly page: number;
    readonly limit: number;
  }): Promise<{ items: OrderRecord[]; total: number }> {
    const countResult = await this.pool.query<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM orders.orders WHERE user_id = $1',
      [params.userId],
    );
    const total = Number(countResult.rows[0]?.count ?? '0');

    const offset = (params.page - 1) * params.limit;
    const rowsResult = await this.pool.query<OrderRow>(
      `SELECT id, user_id, status, total_amount_minor, currency, reservation_expires_at, created_at, updated_at
       FROM orders.orders
       WHERE user_id = $1
       ORDER BY created_at DESC, id ASC
       LIMIT $2 OFFSET $3`,
      [params.userId, params.limit, offset],
    );
    return { items: rowsResult.rows.map(mapOrder), total };
  }

  public async listAllOrders(params: {
    readonly page: number;
    readonly limit: number;
    readonly search?: string;
    readonly status?: OrderStatus;
  }): Promise<{ items: OrderRecord[]; total: number }> {
    const clauses: string[] = [];
    const values: unknown[] = [];
    if (params.status) {
      values.push(params.status);
      clauses.push(`status = $${values.length}`);
    }
    if (params.search && params.search.length > 0) {
      values.push(`%${params.search}%`);
      const idx = values.length;
      clauses.push(`(id::text ILIKE $${idx} OR user_id::text ILIKE $${idx})`);
    }
    const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const countResult = await this.pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM orders.orders ${whereClause}`,
      values,
    );
    const total = Number(countResult.rows[0]?.count ?? '0');

    const offset = (params.page - 1) * params.limit;
    const rowValues = [...values, params.limit, offset];
    const rowsResult = await this.pool.query<OrderRow>(
      `SELECT id, user_id, status, total_amount_minor, currency, reservation_expires_at, created_at, updated_at
       FROM orders.orders
       ${whereClause}
       ORDER BY created_at DESC, id ASC
       LIMIT $${rowValues.length - 1} OFFSET $${rowValues.length}`,
      rowValues,
    );
    return { items: rowsResult.rows.map(mapOrder), total };
  }

  public async findOrderByIdForUser(params: {
    readonly orderId: string;
    readonly userId: string;
  }): Promise<{ order: OrderRecord; items: OrderItemRecord[] } | null> {
    const orderResult = await this.pool.query<OrderRow>(
      `SELECT id, user_id, status, total_amount_minor, currency, reservation_expires_at, created_at, updated_at
       FROM orders.orders
       WHERE id = $1 AND user_id = $2`,
      [params.orderId, params.userId],
    );
    const orderRow = orderResult.rows[0];
    if (!orderRow) {
      return null;
    }

    const itemsResult = await this.pool.query<OrderItemRow>(
      `SELECT id, order_id, product_id, product_name_snapshot, unit_price_minor, quantity, line_total_minor
       FROM orders.order_items
       WHERE order_id = $1
       ORDER BY product_id ASC`,
      [params.orderId],
    );

    return {
      order: mapOrder(orderRow),
      items: itemsResult.rows.map(mapOrderItem),
    };
  }

  public async findOrderByIdInternal(orderId: string): Promise<OrderRecord | null> {
    const result = await this.pool.query<OrderRow>(
      `SELECT id, user_id, status, total_amount_minor, currency, reservation_expires_at, created_at, updated_at
       FROM orders.orders
       WHERE id = $1`,
      [orderId],
    );
    const row = result.rows[0];
    return row ? mapOrder(row) : null;
  }

  public async markOrderPaid(orderId: string): Promise<MarkOrderPaidResult> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const locked = await client.query<OrderRow>(
        `SELECT id, user_id, status, total_amount_minor, currency, reservation_expires_at, created_at, updated_at
         FROM orders.orders
         WHERE id = $1
         FOR UPDATE`,
        [orderId],
      );
      const row = locked.rows[0];
      if (!row) {
        throw new AppError(404, 'NOT_FOUND', 'Order not found');
      }

      if (row.status === 'PAID' || row.status === 'CONFIRMED') {
        await client.query('COMMIT');
        return { order: mapOrder(row), changed: false, requiresRefund: false };
      }

      if (row.status === 'CANCELLED') {
        await client.query('COMMIT');
        return { order: mapOrder(row), changed: false, requiresRefund: true };
      }

      assertValidOrderTransition(row.status, 'PAID');
      const updated = await client.query<OrderRow>(
        `UPDATE orders.orders
         SET status = 'PAID', updated_at = NOW()
         WHERE id = $1 AND status = 'RESERVED'
         RETURNING id, user_id, status, total_amount_minor, currency, reservation_expires_at, created_at, updated_at`,
        [orderId],
      );
      const updatedRow = updated.rows[0];
      if (!updatedRow) {
        throw new AppError(
          409,
          'INVALID_ORDER_STATE_TRANSITION',
          'Order state changed concurrently',
        );
      }

      const paidOrder = mapOrder(updatedRow);
      await insertOutboxEvent(client, 'orders', {
        topic: EVENT_TOPICS.ORDER_COMMANDS,
        event: createEventEnvelope({
          orderId: paidOrder.id,
          type: 'ConfirmStockRequested',
          payload: { paymentId: orderId },
        }),
      });
      await insertOutboxEvent(client, 'orders', {
        topic: EVENT_TOPICS.ORDER_EVENTS,
        event: createEventEnvelope({
          orderId: paidOrder.id,
          type: 'OrderStatusChanged',
          payload: {
            userId: paidOrder.userId,
            previousStatus: 'RESERVED',
            status: 'PAID',
            totalAmountMinor: paidOrder.totalAmountMinor,
            currency: paidOrder.currency,
          },
        }),
      });

      await client.query('COMMIT');
      return { order: paidOrder, changed: true, requiresRefund: false };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
}
