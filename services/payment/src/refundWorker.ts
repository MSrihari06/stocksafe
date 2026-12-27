import {
  classifyError,
  computeBackoffWithJitterMs,
  insertOutboxEvent,
  type DeadLetterRecord,
  type EventPublisher,
} from '@stocksafe/common';
import { createEventEnvelope, EVENT_TOPICS } from '@stocksafe/events';
import type { Pool } from 'pg';
import type { RazorpayClient } from './razorpayClient.js';

export interface DueRefundRecord {
  readonly id: string;
  readonly orderId: string;
  readonly providerPaymentId: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly refundAttempts: number;
}

export interface RefundStore {
  claimDueRefunds(limit: number): Promise<DueRefundRecord[]>;
  markRefunded(params: {
    readonly paymentId: string;
    readonly orderId: string;
    readonly refundId: string;
    readonly amountMinor: number;
    readonly currency: string;
  }): Promise<boolean>;
  markRefundRetry(params: {
    readonly paymentId: string;
    readonly attempts: number;
    readonly nextAttemptAt: Date;
    readonly lastError: string;
  }): Promise<void>;
  markRefundDeadLettered(params: {
    readonly paymentId: string;
    readonly attempts: number;
    readonly lastError: string;
  }): Promise<void>;
}

export class PostgresRefundStore implements RefundStore {
  public constructor(private readonly pool: Pool) {}

  public async claimDueRefunds(limit: number): Promise<DueRefundRecord[]> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query<{
        id: string;
        order_id: string;
        provider_payment_id: string | null;
        amount_minor: number;
        currency: string;
        refund_attempts: number;
      }>(
        `SELECT id, order_id, provider_payment_id, amount_minor, currency, refund_attempts
         FROM payments.payments
         WHERE status = 'REFUND_REQUIRED'
           AND provider_payment_id IS NOT NULL
           AND (refund_next_attempt_at IS NULL OR refund_next_attempt_at <= NOW())
         ORDER BY updated_at ASC
         LIMIT $1
         FOR UPDATE SKIP LOCKED`,
        [limit],
      );
      await client.query('COMMIT');
      return result.rows
        .filter((row): row is typeof row & { provider_payment_id: string } =>
          Boolean(row.provider_payment_id),
        )
        .map((row) => ({
          id: row.id,
          orderId: row.order_id,
          providerPaymentId: row.provider_payment_id,
          amountMinor: row.amount_minor,
          currency: row.currency,
          refundAttempts: row.refund_attempts,
        }));
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  public async markRefunded(params: {
    readonly paymentId: string;
    readonly orderId: string;
    readonly refundId: string;
    readonly amountMinor: number;
    readonly currency: string;
  }): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const updated = await client.query(
        `UPDATE payments.payments
         SET status = 'REFUNDED',
             refund_id = $2,
             refund_last_error = NULL,
             refund_next_attempt_at = NULL,
             updated_at = NOW()
         WHERE id = $1 AND status = 'REFUND_REQUIRED'`,
        [params.paymentId, params.refundId],
      );
      if (updated.rowCount !== 1) {
        await client.query('COMMIT');
        return false;
      }

      await insertOutboxEvent(client, 'payments', {
        topic: EVENT_TOPICS.PAYMENT_EVENTS,
        event: createEventEnvelope({
          orderId: params.orderId,
          type: 'RefundCompleted',
          payload: {
            paymentId: params.paymentId,
            refundId: params.refundId,
            amountMinor: params.amountMinor,
            currency: params.currency,
          },
        }),
      });
      await client.query('COMMIT');
      return true;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  public async markRefundRetry(params: {
    readonly paymentId: string;
    readonly attempts: number;
    readonly nextAttemptAt: Date;
    readonly lastError: string;
  }): Promise<void> {
    await this.pool.query(
      `UPDATE payments.payments
       SET refund_attempts = $2,
           refund_next_attempt_at = $3,
           refund_last_error = $4,
           updated_at = NOW()
       WHERE id = $1 AND status = 'REFUND_REQUIRED'`,
      [params.paymentId, params.attempts, params.nextAttemptAt, params.lastError.slice(0, 500)],
    );
  }

  public async markRefundDeadLettered(params: {
    readonly paymentId: string;
    readonly attempts: number;
    readonly lastError: string;
  }): Promise<void> {
    await this.pool.query(
      `UPDATE payments.payments
       SET refund_attempts = $2,
           refund_next_attempt_at = NULL,
           refund_last_error = $3,
           updated_at = NOW()
       WHERE id = $1 AND status = 'REFUND_REQUIRED'`,
      [params.paymentId, params.attempts, params.lastError.slice(0, 500)],
    );
  }
}

export interface RefundWorkerStats {
  readonly claimed: number;
  readonly refunded: number;
  readonly retried: number;
  readonly deadLettered: number;
}

export interface RefundWorkerOptions {
  readonly store: RefundStore;
  readonly razorpayClient: RazorpayClient;
  readonly dlqPublisher: EventPublisher;
  readonly maxAttempts?: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly random?: () => number;
  readonly now?: () => number;
}

export class RefundWorker {
  private readonly store: RefundStore;
  private readonly razorpayClient: RazorpayClient;
  private readonly dlqPublisher: EventPublisher;
  private readonly maxAttempts: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly random: () => number;
  private readonly now: () => number;

  public constructor(options: RefundWorkerOptions) {
    this.store = options.store;
    this.razorpayClient = options.razorpayClient;
    this.dlqPublisher = options.dlqPublisher;
    this.maxAttempts = options.maxAttempts ?? 5;
    this.baseBackoffMs = options.baseBackoffMs ?? 1_000;
    this.maxBackoffMs = options.maxBackoffMs ?? 60_000;
    this.random = options.random ?? Math.random;
    this.now = options.now ?? (() => Date.now());
  }

  public async runOnce(batchSize = 25): Promise<RefundWorkerStats> {
    const due = await this.store.claimDueRefunds(batchSize);
    let refunded = 0;
    let retried = 0;
    let deadLettered = 0;

    for (const item of due) {
      const attempt = item.refundAttempts + 1;
      // Stable deterministic keys guarantee retries after timeouts cannot double-refund.
      const idempotencyKey = `refund_${item.id}`;
      const receipt = `rf_${item.id.replaceAll('-', '')}`;

      try {
        const result = await this.razorpayClient.createRefund({
          providerPaymentId: item.providerPaymentId,
          amountMinor: item.amountMinor,
          receipt,
          idempotencyKey,
          notes: { orderId: item.orderId },
        });
        await this.store.markRefunded({
          paymentId: item.id,
          orderId: item.orderId,
          refundId: result.id,
          amountMinor: item.amountMinor,
          currency: item.currency,
        });
        refunded += 1;
      } catch (err) {
        const errorKind = classifyError(err);
        const errorMessage = (err instanceof Error ? err.message : String(err)).slice(0, 500);

        if (errorKind === 'permanent' || attempt >= this.maxAttempts) {
          const dlqRecord: DeadLetterRecord = {
            dlqVersion: 1,
            originalTopic: EVENT_TOPICS.ORDER_COMMANDS,
            originalKey: item.orderId,
            originalValue: JSON.stringify({
              eventId: item.id,
              orderId: item.orderId,
              type: 'RefundRequested',
              version: 1,
              occurredAt: new Date(this.now()).toISOString(),
              payload: {
                providerPaymentId: item.providerPaymentId,
                amountMinor: item.amountMinor,
                currency: item.currency,
                reason: 'ORDER_CANCELLED',
              },
            }),
            eventId: item.id,
            eventType: 'RefundRequested',
            errorKind,
            errorMessage,
            attemptCount: attempt,
            failedAt: new Date(this.now()).toISOString(),
          };
          await this.dlqPublisher.publish({
            topic: EVENT_TOPICS.DEAD_LETTER,
            key: item.orderId,
            value: JSON.stringify(dlqRecord),
            headers: {
              'x-dlq-original-topic': EVENT_TOPICS.ORDER_COMMANDS,
              'x-dlq-error-kind': errorKind,
              'x-event-type': 'RefundRequested',
            },
          });
          await this.store.markRefundDeadLettered({
            paymentId: item.id,
            attempts: attempt,
            lastError: errorMessage,
          });
          deadLettered += 1;
        } else {
          const backoffMs = computeBackoffWithJitterMs({
            attempt,
            baseMs: this.baseBackoffMs,
            maxMs: this.maxBackoffMs,
            random: this.random,
          });
          await this.store.markRefundRetry({
            paymentId: item.id,
            attempts: attempt,
            nextAttemptAt: new Date(this.now() + backoffMs),
            lastError: errorMessage,
          });
          retried += 1;
        }
      }
    }

    return { claimed: due.length, refunded, retried, deadLettered };
  }
}
