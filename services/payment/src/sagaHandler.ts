import { createHash } from 'node:crypto';
import { processMessageAtLeastOnce, type ProcessMessageOutcome } from '@stocksafe/common';
import { parseDomainEvent, type DomainEvent } from '@stocksafe/events';
import type { Pool } from 'pg';

export interface PaymentSagaStore {
  markRefundRequiredAtomically(event: DomainEvent): Promise<ProcessMessageOutcome>;
}

export class PostgresPaymentSagaStore implements PaymentSagaStore {
  public constructor(private readonly pool: Pool) {}

  public async markRefundRequiredAtomically(event: DomainEvent): Promise<ProcessMessageOutcome> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const payloadHash = createHash('sha256').update(JSON.stringify(event)).digest('hex');
      const inserted = await client.query(
        `INSERT INTO payments.processed_events (
           event_id, event_type, provider_payment_id, payload_hash
         )
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (event_id) DO NOTHING
         RETURNING event_id`,
        [
          event.eventId,
          event.type,
          event.type === 'RefundRequested' ? event.payload.providerPaymentId : null,
          payloadHash,
        ],
      );
      if (inserted.rowCount !== 1) {
        await client.query('COMMIT');
        return 'duplicate';
      }

      if (event.type === 'RefundRequested') {
        await client.query(
          `UPDATE payments.payments
           SET status = 'REFUND_REQUIRED', updated_at = NOW()
           WHERE order_id = $1 AND status IN ('CAPTURED', 'AUTHORIZED', 'CREATED')`,
          [event.orderId],
        );
      }

      await client.query('COMMIT');
      return 'processed';
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
}

export class PaymentSagaHandler {
  public constructor(private readonly store: PaymentSagaStore) {}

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
      runAtomically: () => this.store.markRefundRequiredAtomically(event),
      commitOffset: params.commitOffset,
    });
  }
}
