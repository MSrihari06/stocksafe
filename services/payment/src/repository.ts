import { AppError } from '@stocksafe/common';
import type { Pool } from 'pg';

export const PAYMENT_STATUSES = [
  'INITIATING',
  'CREATED',
  'AUTHORIZED',
  'CAPTURED',
  'FAILED',
  'REFUND_REQUIRED',
  'REFUNDED',
] as const;

export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export interface PaymentRecord {
  readonly id: string;
  readonly orderId: string;
  readonly userId: string;
  readonly provider: 'razorpay';
  readonly providerOrderId: string | null;
  readonly providerPaymentId: string | null;
  readonly amountMinor: number;
  readonly currency: string;
  readonly status: PaymentStatus;
  readonly failureCode: string | null;
  readonly failureReason: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export type ClaimPaymentSlotResult =
  | { readonly acquired: true; readonly payment: PaymentRecord }
  | { readonly acquired: false; readonly existing: PaymentRecord };

export type WebhookProcessOutcome =
  | 'already_processed'
  | 'ignored_event_type'
  | 'ignored_unknown_order'
  | 'ignored_out_of_order'
  | 'already_settled'
  | 'authorized'
  | 'failed'
  | 'captured'
  | 'refund_required';

export interface WebhookEventParams {
  readonly eventId: string;
  readonly eventType: string;
  readonly payloadHash: string;
  readonly providerOrderId: string | null;
  readonly providerPaymentId: string | null;
  readonly amountMinor: number | null;
  readonly currency: string | null;
  readonly failureCode: string | null;
  readonly failureReason: string | null;
  readonly onCapture: (orderId: string) => Promise<{ readonly requiresRefund: boolean }>;
}

export interface PaymentRepository {
  claimPaymentSlot(params: {
    readonly id: string;
    readonly orderId: string;
    readonly userId: string;
    readonly amountMinor: number;
    readonly currency: string;
  }): Promise<ClaimPaymentSlotResult>;
  markPaymentCreated(params: {
    readonly id: string;
    readonly providerOrderId: string;
  }): Promise<PaymentRecord>;
  deleteInitiatingSlot(id: string): Promise<void>;
  findByOrderId(orderId: string): Promise<PaymentRecord | null>;
  processWebhookEvent(params: WebhookEventParams): Promise<WebhookProcessOutcome>;
}

interface PaymentRow {
  id: string;
  order_id: string;
  user_id: string;
  provider: 'razorpay';
  provider_order_id: string | null;
  provider_payment_id: string | null;
  amount_minor: number;
  currency: string;
  status: PaymentStatus;
  failure_code: string | null;
  failure_reason: string | null;
  created_at: Date;
  updated_at: Date;
}

function mapPayment(row: PaymentRow): PaymentRecord {
  return {
    id: row.id,
    orderId: row.order_id,
    userId: row.user_id,
    provider: row.provider,
    providerOrderId: row.provider_order_id,
    providerPaymentId: row.provider_payment_id,
    amountMinor: row.amount_minor,
    currency: row.currency,
    status: row.status,
    failureCode: row.failure_code,
    failureReason: row.failure_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const SETTLED_STATUSES = new Set<PaymentStatus>(['CAPTURED', 'REFUND_REQUIRED', 'REFUNDED']);

export class PostgresPaymentRepository implements PaymentRepository {
  public constructor(private readonly pool: Pool) {}

  public async claimPaymentSlot(params: {
    readonly id: string;
    readonly orderId: string;
    readonly userId: string;
    readonly amountMinor: number;
    readonly currency: string;
  }): Promise<ClaimPaymentSlotResult> {
    const inserted = await this.pool.query<PaymentRow>(
      `INSERT INTO payments.payments (id, order_id, user_id, provider, amount_minor, currency, status)
       VALUES ($1, $2, $3, 'razorpay', $4, $5, 'INITIATING')
       ON CONFLICT (order_id) DO NOTHING
       RETURNING *`,
      [params.id, params.orderId, params.userId, params.amountMinor, params.currency],
    );
    const createdRow = inserted.rows[0];
    if (createdRow) {
      return { acquired: true, payment: mapPayment(createdRow) };
    }

    const existing = await this.findByOrderId(params.orderId);
    if (!existing) {
      throw new AppError(409, 'PAYMENT_IN_PROGRESS', 'Payment initialization is in progress');
    }
    return { acquired: false, existing };
  }

  public async markPaymentCreated(params: {
    readonly id: string;
    readonly providerOrderId: string;
  }): Promise<PaymentRecord> {
    const updated = await this.pool.query<PaymentRow>(
      `UPDATE payments.payments
       SET provider_order_id = $1, status = 'CREATED', updated_at = NOW()
       WHERE id = $2 AND status = 'INITIATING'
       RETURNING *`,
      [params.providerOrderId, params.id],
    );
    const row = updated.rows[0];
    if (!row) {
      throw new Error('Failed to mark initiating payment as CREATED');
    }
    return mapPayment(row);
  }

  public async deleteInitiatingSlot(id: string): Promise<void> {
    await this.pool.query(`DELETE FROM payments.payments WHERE id = $1 AND status = 'INITIATING'`, [
      id,
    ]);
  }

  public async findByOrderId(orderId: string): Promise<PaymentRecord | null> {
    const result = await this.pool.query<PaymentRow>(
      'SELECT * FROM payments.payments WHERE order_id = $1',
      [orderId],
    );
    const row = result.rows[0];
    return row ? mapPayment(row) : null;
  }

  public async processWebhookEvent(params: WebhookEventParams): Promise<WebhookProcessOutcome> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const dedupe = await client.query(
        `INSERT INTO payments.processed_events (
           event_id, event_type, provider_order_id, provider_payment_id, payload_hash
         )
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (event_id) DO NOTHING
         RETURNING event_id`,
        [
          params.eventId,
          params.eventType,
          params.providerOrderId,
          params.providerPaymentId,
          params.payloadHash,
        ],
      );
      if (dedupe.rowCount !== 1) {
        await client.query('COMMIT');
        return 'already_processed';
      }

      if (
        params.eventType !== 'payment.authorized' &&
        params.eventType !== 'payment.captured' &&
        params.eventType !== 'order.paid' &&
        params.eventType !== 'payment.failed'
      ) {
        await client.query('COMMIT');
        return 'ignored_event_type';
      }

      if (!params.providerOrderId) {
        await client.query('COMMIT');
        return 'ignored_unknown_order';
      }

      const paymentResult = await client.query<PaymentRow>(
        'SELECT * FROM payments.payments WHERE provider_order_id = $1 FOR UPDATE',
        [params.providerOrderId],
      );
      const payment = paymentResult.rows[0];
      if (!payment) {
        await client.query('COMMIT');
        return 'ignored_unknown_order';
      }

      // Verify amount and currency for monetary events before any state transition.
      if (
        params.eventType !== 'payment.failed' &&
        (params.amountMinor !== payment.amount_minor || params.currency !== payment.currency)
      ) {
        throw new AppError(
          400,
          'PAYMENT_AMOUNT_MISMATCH',
          'Webhook amount or currency does not match stored payment',
        );
      }

      if (params.eventType === 'payment.authorized') {
        if (SETTLED_STATUSES.has(payment.status) || payment.status === 'AUTHORIZED') {
          await client.query('COMMIT');
          return 'ignored_out_of_order';
        }
        await client.query(
          `UPDATE payments.payments
           SET status = 'AUTHORIZED',
               provider_payment_id = COALESCE($1, provider_payment_id),
               updated_at = NOW()
           WHERE id = $2`,
          [params.providerPaymentId, payment.id],
        );
        await client.query('COMMIT');
        return 'authorized';
      }

      if (params.eventType === 'payment.failed') {
        if (SETTLED_STATUSES.has(payment.status)) {
          await client.query('COMMIT');
          return 'ignored_out_of_order';
        }
        await client.query(
          `UPDATE payments.payments
           SET status = 'FAILED',
               provider_payment_id = COALESCE($1, provider_payment_id),
               failure_code = $2,
               failure_reason = $3,
               updated_at = NOW()
           WHERE id = $4`,
          [params.providerPaymentId, params.failureCode, params.failureReason, payment.id],
        );
        await client.query('COMMIT');
        return 'failed';
      }

      // payment.captured or order.paid
      if (SETTLED_STATUSES.has(payment.status)) {
        await client.query('COMMIT');
        return 'already_settled';
      }

      const captureResult = await params.onCapture(payment.order_id);
      const nextStatus: PaymentStatus = captureResult.requiresRefund
        ? 'REFUND_REQUIRED'
        : 'CAPTURED';

      await client.query(
        `UPDATE payments.payments
         SET status = $1,
             provider_payment_id = COALESCE($2, provider_payment_id),
             failure_code = NULL,
             failure_reason = NULL,
             updated_at = NOW()
         WHERE id = $3`,
        [nextStatus, params.providerPaymentId, payment.id],
      );

      await client.query('COMMIT');
      return captureResult.requiresRefund ? 'refund_required' : 'captured';
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
}
