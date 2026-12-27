import { randomUUID } from 'node:crypto';
import { AppError, replayDeadLetterMessage, type PublishMessage } from '@stocksafe/common';
import { describe, expect, it, vi } from 'vitest';
import type { RazorpayClient } from './razorpayClient.js';
import { RefundWorker, type DueRefundRecord, type RefundStore } from './refundWorker.js';

interface SimRefundRow extends DueRefundRecord {
  status: 'REFUND_REQUIRED' | 'REFUNDED';
  refundId: string | null;
  nextAttemptAt: Date | null;
  lastError: string | null;
}

class InMemoryRefundStore implements RefundStore {
  public readonly rows = new Map<string, SimRefundRow>();
  public readonly emittedRefundEvents: string[] = [];

  public constructor(private readonly now: () => number = () => Date.now()) {}

  public seed(row: DueRefundRecord) {
    this.rows.set(row.id, {
      ...row,
      status: 'REFUND_REQUIRED',
      refundId: null,
      nextAttemptAt: null,
      lastError: null,
    });
  }

  public async claimDueRefunds(limit: number): Promise<DueRefundRecord[]> {
    const current = this.now();
    return Array.from(this.rows.values())
      .filter(
        (r) =>
          r.status === 'REFUND_REQUIRED' &&
          (r.nextAttemptAt === null || r.nextAttemptAt.getTime() <= current),
      )
      .slice(0, limit);
  }

  public async markRefunded(params: {
    readonly paymentId: string;
    readonly refundId: string;
  }): Promise<boolean> {
    const row = this.rows.get(params.paymentId);
    if (!row || row.status !== 'REFUND_REQUIRED') return false;
    this.rows.set(params.paymentId, {
      ...row,
      status: 'REFUNDED',
      refundId: params.refundId,
      lastError: null,
      nextAttemptAt: null,
    });
    this.emittedRefundEvents.push(params.paymentId);
    return true;
  }

  public async markRefundRetry(params: {
    readonly paymentId: string;
    readonly attempts: number;
    readonly nextAttemptAt: Date;
    readonly lastError: string;
  }): Promise<void> {
    const row = this.rows.get(params.paymentId);
    if (!row) return;
    this.rows.set(params.paymentId, {
      ...row,
      refundAttempts: params.attempts,
      nextAttemptAt: params.nextAttemptAt,
      lastError: params.lastError,
    });
  }

  public async markRefundDeadLettered(params: {
    readonly paymentId: string;
    readonly attempts: number;
    readonly lastError: string;
  }): Promise<void> {
    const row = this.rows.get(params.paymentId);
    if (!row) return;
    this.rows.set(params.paymentId, {
      ...row,
      refundAttempts: params.attempts,
      nextAttemptAt: null,
      lastError: params.lastError,
    });
  }
}

describe('RefundWorker idempotency, retries, and DLQ (Step 5)', () => {
  it('retries temporary refund failure with backoff + same idempotency key, then refunds once', async () => {
    let nowMs = Date.now();
    const store = new InMemoryRefundStore(() => nowMs);
    const paymentId = randomUUID();
    const orderId = randomUUID();
    store.seed({
      id: paymentId,
      orderId,
      providerPaymentId: 'pay_late_1',
      amountMinor: 75000,
      currency: 'INR',
      refundAttempts: 0,
    });

    const seenKeys: string[] = [];
    let attempt = 0;
    const razorpayClient: RazorpayClient = {
      createOrder: vi.fn(),
      createRefund: vi.fn(async (params) => {
        seenKeys.push(params.idempotencyKey);
        attempt += 1;
        if (attempt === 1) {
          throw new AppError(503, 'GATEWAY_TIMEOUT', 'Razorpay timeout');
        }
        return { id: 'rfnd_ok_1', amountMinor: params.amountMinor, status: 'processed' };
      }),
    };

    const dlqMessages: PublishMessage[] = [];
    const worker = new RefundWorker({
      store,
      razorpayClient,
      dlqPublisher: {
        publish: async (msg) => {
          dlqMessages.push(msg);
        },
      },
      baseBackoffMs: 1_000,
      random: () => 0.5,
      now: () => nowMs,
    });

    // Attempt 1 fails temporarily -> stays REFUND_REQUIRED with scheduled retry.
    expect(await worker.runOnce()).toEqual({
      claimed: 1,
      refunded: 0,
      retried: 1,
      deadLettered: 0,
    });
    expect(store.rows.get(paymentId)?.status).toBe('REFUND_REQUIRED');
    expect(store.rows.get(paymentId)?.refundAttempts).toBe(1);
    expect(dlqMessages).toHaveLength(0);

    // Advance past backoff window -> retry succeeds with identical idempotency key.
    nowMs += 2_000;
    const row = store.rows.get(paymentId);
    if (row) row.nextAttemptAt = new Date(nowMs - 1);
    expect(await worker.runOnce()).toEqual({
      claimed: 1,
      refunded: 1,
      retried: 0,
      deadLettered: 0,
    });
    expect(store.rows.get(paymentId)?.status).toBe('REFUNDED');
    expect(seenKeys).toEqual([`refund_${paymentId}`, `refund_${paymentId}`]);

    // Subsequent worker tick is a complete no-op (idempotent).
    expect(await worker.runOnce()).toEqual({
      claimed: 0,
      refunded: 0,
      retried: 0,
      deadLettered: 0,
    });
    expect(store.emittedRefundEvents).toHaveLength(1);
  });

  it('sends permanent refund errors straight to DLQ and supports replay', async () => {
    const store = new InMemoryRefundStore();
    const paymentId = randomUUID();
    const orderId = randomUUID();
    store.seed({
      id: paymentId,
      orderId,
      providerPaymentId: 'pay_perm_fail',
      amountMinor: 5000,
      currency: 'INR',
      refundAttempts: 0,
    });

    const razorpayClient: RazorpayClient = {
      createOrder: vi.fn(),
      createRefund: vi.fn(async () => {
        throw new AppError(400, 'VALIDATION_ERROR', 'Payment already fully refunded or invalid');
      }),
    };

    const dlqMessages: PublishMessage[] = [];
    const worker = new RefundWorker({
      store,
      razorpayClient,
      dlqPublisher: {
        publish: async (msg) => {
          dlqMessages.push(msg);
        },
      },
      maxAttempts: 5,
    });

    expect(await worker.runOnce()).toEqual({
      claimed: 1,
      refunded: 0,
      retried: 0,
      deadLettered: 1,
    });
    expect(dlqMessages).toHaveLength(1);
    expect(dlqMessages[0]?.topic).toBe('stocksafe.dlq.v1');
    expect(razorpayClient.createRefund).toHaveBeenCalledTimes(1);

    const replayed: PublishMessage[] = [];
    await replayDeadLetterMessage({
      rawRecord: dlqMessages[0]?.value ?? '',
      publisher: {
        publish: async (msg) => {
          replayed.push(msg);
        },
      },
    });
    expect(replayed).toHaveLength(1);
    expect(replayed[0]?.topic).toBe('stocksafe.orders.commands.v1');
    expect(replayed[0]?.key).toBe(orderId);
  });
});
