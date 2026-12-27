import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { AppError, signAccessToken, type JwtConfig } from '@stocksafe/common';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from './app.js';
import type { OrderClient, OrderSnapshot } from './orderClient.js';
import { PaymentService } from './paymentService.js';
import type { RazorpayClient } from './razorpayClient.js';
import type {
  ClaimPaymentSlotResult,
  PaymentRecord,
  PaymentRepository,
  WebhookEventParams,
  WebhookProcessOutcome,
} from './repository.js';
import { computeRazorpaySignature, verifyRazorpaySignature } from './signature.js';

class InMemoryPaymentRepository implements PaymentRepository {
  public readonly payments = new Map<string, PaymentRecord>();
  public readonly processedEvents = new Set<string>();
  private txTail: Promise<void> = Promise.resolve();

  private async runInTx<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const prev = this.txTail;
    this.txTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  public async claimPaymentSlot(params: {
    readonly id: string;
    readonly orderId: string;
    readonly userId: string;
    readonly amountMinor: number;
    readonly currency: string;
  }): Promise<ClaimPaymentSlotResult> {
    return this.runInTx(async () => {
      for (const existing of this.payments.values()) {
        if (existing.orderId === params.orderId) {
          return { acquired: false, existing };
        }
      }
      const now = new Date();
      const record: PaymentRecord = {
        id: params.id,
        orderId: params.orderId,
        userId: params.userId,
        provider: 'razorpay',
        providerOrderId: null,
        providerPaymentId: null,
        amountMinor: params.amountMinor,
        currency: params.currency,
        status: 'INITIATING',
        failureCode: null,
        failureReason: null,
        createdAt: now,
        updatedAt: now,
      };
      this.payments.set(record.id, record);
      return { acquired: true, payment: record };
    });
  }

  public async markPaymentCreated(params: {
    readonly id: string;
    readonly providerOrderId: string;
  }): Promise<PaymentRecord> {
    return this.runInTx(async () => {
      const existing = this.payments.get(params.id);
      if (!existing) throw new Error('Payment not found');
      const updated: PaymentRecord = {
        ...existing,
        providerOrderId: params.providerOrderId,
        status: 'CREATED',
        updatedAt: new Date(),
      };
      this.payments.set(updated.id, updated);
      return updated;
    });
  }

  public async deleteInitiatingSlot(id: string): Promise<void> {
    await this.runInTx(async () => {
      const existing = this.payments.get(id);
      if (existing && existing.status === 'INITIATING') {
        this.payments.delete(id);
      }
    });
  }

  public async findByOrderId(orderId: string): Promise<PaymentRecord | null> {
    for (const payment of this.payments.values()) {
      if (payment.orderId === orderId) return payment;
    }
    return null;
  }

  public async processWebhookEvent(params: WebhookEventParams): Promise<WebhookProcessOutcome> {
    return this.runInTx(async () => {
      if (this.processedEvents.has(params.eventId)) {
        return 'already_processed';
      }

      if (
        params.eventType !== 'payment.authorized' &&
        params.eventType !== 'payment.captured' &&
        params.eventType !== 'order.paid' &&
        params.eventType !== 'payment.failed'
      ) {
        this.processedEvents.add(params.eventId);
        return 'ignored_event_type';
      }

      const payment = Array.from(this.payments.values()).find(
        (p) => p.providerOrderId === params.providerOrderId,
      );
      if (!payment) {
        this.processedEvents.add(params.eventId);
        return 'ignored_unknown_order';
      }

      if (
        params.eventType !== 'payment.failed' &&
        (params.amountMinor !== payment.amountMinor || params.currency !== payment.currency)
      ) {
        // Simulates transaction rollback: event_id is NOT persisted.
        throw new AppError(
          400,
          'PAYMENT_AMOUNT_MISMATCH',
          'Webhook amount or currency does not match stored payment',
        );
      }

      const settled =
        payment.status === 'CAPTURED' ||
        payment.status === 'REFUND_REQUIRED' ||
        payment.status === 'REFUNDED';

      if (params.eventType === 'payment.authorized') {
        this.processedEvents.add(params.eventId);
        if (settled || payment.status === 'AUTHORIZED') {
          return 'ignored_out_of_order';
        }
        this.payments.set(payment.id, {
          ...payment,
          status: 'AUTHORIZED',
          providerPaymentId: params.providerPaymentId ?? payment.providerPaymentId,
          updatedAt: new Date(),
        });
        return 'authorized';
      }

      if (params.eventType === 'payment.failed') {
        this.processedEvents.add(params.eventId);
        if (settled) {
          return 'ignored_out_of_order';
        }
        this.payments.set(payment.id, {
          ...payment,
          status: 'FAILED',
          providerPaymentId: params.providerPaymentId ?? payment.providerPaymentId,
          failureCode: params.failureCode,
          failureReason: params.failureReason,
          updatedAt: new Date(),
        });
        return 'failed';
      }

      if (settled) {
        this.processedEvents.add(params.eventId);
        return 'already_settled';
      }

      const captureResult = await params.onCapture(payment.orderId);
      this.processedEvents.add(params.eventId);
      this.payments.set(payment.id, {
        ...payment,
        status: captureResult.requiresRefund ? 'REFUND_REQUIRED' : 'CAPTURED',
        providerPaymentId: params.providerPaymentId ?? payment.providerPaymentId,
        failureCode: null,
        failureReason: null,
        updatedAt: new Date(),
      });
      return captureResult.requiresRefund ? 'refund_required' : 'captured';
    });
  }
}

const jwtConfig: JwtConfig = {
  secret: 'payment-unit-test-secret-at-least-32-characters-long',
  issuer: 'stocksafe-auth',
  audience: 'stocksafe-api',
  expiresIn: '15m',
};
const WEBHOOK_SECRET = 'whsec_test_secret_value_for_razorpay';
const KEY_ID = 'rzp_test_key_id';
const silentLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };

function makeOrder(overrides?: Partial<OrderSnapshot>): OrderSnapshot {
  return {
    id: randomUUID(),
    userId: randomUUID(),
    status: 'RESERVED',
    totalAmountMinor: 499900,
    currency: 'INR',
    reservationExpiresAt: new Date(Date.now() + 600_000).toISOString(),
    ...overrides,
  };
}

function buildSignedWebhook(
  payload: Record<string, unknown>,
  secret = WEBHOOK_SECRET,
  pretty = false,
) {
  const raw = Buffer.from(JSON.stringify(payload, null, pretty ? 2 : undefined), 'utf8');
  return { raw, signature: computeRazorpaySignature(raw, secret) };
}

async function startHarness(
  orderSnapshot: OrderSnapshot,
  overrides?: {
    razorpayCreate?: RazorpayClient['createOrder'];
    markOrderPaid?: OrderClient['markOrderPaid'];
  },
) {
  const repository = new InMemoryPaymentRepository();
  const orderClient: OrderClient = {
    getOrder: vi.fn(async () => orderSnapshot),
    markOrderPaid: vi.fn(
      overrides?.markOrderPaid ??
        (async () => ({
          order: { ...orderSnapshot, status: 'PAID' as const },
          changed: true,
          requiresRefund: false,
        })),
    ),
  };
  let gatewayCalls = 0;
  const razorpayClient: RazorpayClient = {
    createOrder: vi.fn(
      overrides?.razorpayCreate ??
        (async (params) => {
          gatewayCalls += 1;
          await new Promise((resolve) => setTimeout(resolve, 15));
          return {
            id: `order_rzp_${gatewayCalls}`,
            amountMinor: params.amountMinor,
            currency: params.currency,
          };
        }),
    ),
    createRefund: vi.fn(async (params) => ({
      id: `rfnd_${params.providerPaymentId}`,
      amountMinor: params.amountMinor,
      status: 'processed',
    })),
  };

  const paymentService = new PaymentService({
    repository,
    orderClient,
    razorpayClient,
    razorpayKeyId: KEY_ID,
    webhookSecret: WEBHOOK_SECRET,
  });
  const app = createApp({ paymentService, jwtConfig, logger: silentLogger });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    baseUrl,
    repository,
    orderClient,
    razorpayClient,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

describe('Razorpay raw-body HMAC signature verification', () => {
  it('accepts exact raw bytes and rejects altered whitespace or wrong secret', () => {
    const raw = Buffer.from('{"event":"payment.captured"}', 'utf8');
    const pretty = Buffer.from('{\n  "event": "payment.captured"\n}', 'utf8');
    const sig = computeRazorpaySignature(raw, WEBHOOK_SECRET);

    expect(verifyRazorpaySignature(raw, sig, WEBHOOK_SECRET)).toBe(true);
    expect(verifyRazorpaySignature(pretty, sig, WEBHOOK_SECRET)).toBe(false);
    expect(verifyRazorpaySignature(raw, sig, 'wrong-secret')).toBe(false);
    expect(verifyRazorpaySignature(raw, 'not-hex', WEBHOOK_SECRET)).toBe(false);
    expect(verifyRazorpaySignature(raw, undefined, WEBHOOK_SECRET)).toBe(false);
  });
});

describe('Payment service HTTP API (Step 3)', () => {
  it('rejects bad signature and never marks order paid', async () => {
    const order = makeOrder();
    const h = await startHarness(order);
    try {
      const token = signAccessToken({ userId: order.userId, role: 'customer' }, jwtConfig);
      const payRes = await fetch(`${h.baseUrl}/payments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ orderId: order.id }),
      });
      expect(payRes.status).toBe(201);
      const { gateway } = (await payRes.json()) as { gateway: { orderId: string } };

      const payload = {
        event: 'payment.captured',
        payload: {
          payment: {
            entity: {
              id: 'pay_bad_sig',
              order_id: gateway.orderId,
              amount: order.totalAmountMinor,
              currency: 'INR',
              card: { last4: '1111' },
            },
          },
        },
      };
      const bad = buildSignedWebhook(payload, 'attacker-secret');
      const res = await fetch(`${h.baseUrl}/webhooks/gateway`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Razorpay-Signature': bad.signature,
          'x-razorpay-event-id': 'evt_bad_1',
        },
        body: bad.raw,
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe('INVALID_SIGNATURE');
      expect(h.orderClient.markOrderPaid).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });

  it('replaying a webhook 5 times changes nothing after the first', async () => {
    const order = makeOrder();
    const h = await startHarness(order);
    try {
      const token = signAccessToken({ userId: order.userId, role: 'customer' }, jwtConfig);
      const payRes = await fetch(`${h.baseUrl}/payments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ orderId: order.id }),
      });
      const { gateway } = (await payRes.json()) as { gateway: { orderId: string } };

      const payload = {
        event: 'payment.captured',
        payload: {
          payment: {
            entity: {
              id: 'pay_replay_1',
              order_id: gateway.orderId,
              amount: order.totalAmountMinor,
              currency: 'INR',
              card: { number: 'MUST_BE_DISCARDED' },
            },
          },
        },
      };
      const signed = buildSignedWebhook(payload, WEBHOOK_SECRET, true);

      const outcomes: string[] = [];
      for (let i = 0; i < 5; i += 1) {
        const res = await fetch(`${h.baseUrl}/webhooks/gateway`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Razorpay-Signature': signed.signature,
            'x-razorpay-event-id': 'evt_replay_5x',
          },
          body: signed.raw,
        });
        expect(res.status).toBe(200);
        outcomes.push(((await res.json()) as { status: string }).status);
      }

      expect(outcomes).toEqual([
        'captured',
        'already_processed',
        'already_processed',
        'already_processed',
        'already_processed',
      ]);
      expect(h.orderClient.markOrderPaid).toHaveBeenCalledTimes(1);

      const stored = await h.repository.findByOrderId(order.id);
      expect(stored?.status).toBe('CAPTURED');
      expect(JSON.stringify(stored)).not.toContain('MUST_BE_DISCARDED');
    } finally {
      await h.close();
    }
  });

  it('rejects wrong amount or currency without capturing payment', async () => {
    const order = makeOrder({ totalAmountMinor: 50000 });
    const h = await startHarness(order);
    try {
      const token = signAccessToken({ userId: order.userId, role: 'customer' }, jwtConfig);
      const payRes = await fetch(`${h.baseUrl}/payments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ orderId: order.id }),
      });
      const { gateway } = (await payRes.json()) as { gateway: { orderId: string } };

      const signed = buildSignedWebhook({
        event: 'payment.captured',
        payload: {
          payment: {
            entity: {
              id: 'pay_wrong_amt',
              order_id: gateway.orderId,
              amount: 100,
              currency: 'INR',
            },
          },
        },
      });
      const res = await fetch(`${h.baseUrl}/webhooks/gateway`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Razorpay-Signature': signed.signature,
          'x-razorpay-event-id': 'evt_wrong_amt',
        },
        body: signed.raw,
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe('PAYMENT_AMOUNT_MISMATCH');
      expect(h.orderClient.markOrderPaid).not.toHaveBeenCalled();
      expect((await h.repository.findByOrderId(order.id))?.status).toBe('CREATED');
    } finally {
      await h.close();
    }
  });

  it('handles gateway timeout cleanly and allows retry', async () => {
    const order = makeOrder();
    let attempt = 0;
    const h = await startHarness(order, {
      razorpayCreate: async (params) => {
        attempt += 1;
        if (attempt === 1) {
          throw new AppError(503, 'GATEWAY_TIMEOUT', 'Payment gateway timed out');
        }
        return {
          id: 'order_rzp_retry_ok',
          amountMinor: params.amountMinor,
          currency: params.currency,
        };
      },
    });
    try {
      const token = signAccessToken({ userId: order.userId, role: 'customer' }, jwtConfig);
      const first = await fetch(`${h.baseUrl}/payments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ orderId: order.id }),
      });
      expect(first.status).toBe(503);
      expect(((await first.json()) as { code: string }).code).toBe('GATEWAY_TIMEOUT');
      expect(await h.repository.findByOrderId(order.id)).toBeNull();

      const retry = await fetch(`${h.baseUrl}/payments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ orderId: order.id }),
      });
      expect(retry.status).toBe(201);
    } finally {
      await h.close();
    }
  });

  it('prevents duplicate gateway order creation on double-click Pay', async () => {
    const order = makeOrder();
    const h = await startHarness(order);
    try {
      const token = signAccessToken({ userId: order.userId, role: 'customer' }, jwtConfig);
      const [r1, r2] = await Promise.all([
        fetch(`${h.baseUrl}/payments`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ orderId: order.id }),
        }),
        fetch(`${h.baseUrl}/payments`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ orderId: order.id }),
        }),
      ]);

      expect([r1.status, r2.status].sort()).toEqual([201, 409]);
      expect(h.razorpayClient.createOrder).toHaveBeenCalledTimes(1);

      // Third click returns existing gateway order cleanly without calling Razorpay again.
      const r3 = await fetch(`${h.baseUrl}/payments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ orderId: order.id }),
      });
      expect(r3.status).toBe(200);
      expect(h.razorpayClient.createOrder).toHaveBeenCalledTimes(1);
    } finally {
      await h.close();
    }
  });

  it('marks payment REFUND_REQUIRED when success webhook arrives after cancellation', async () => {
    const order = makeOrder();
    const h = await startHarness(order, {
      markOrderPaid: async () => ({
        order: { ...order, status: 'CANCELLED' },
        changed: false,
        requiresRefund: true,
      }),
    });
    try {
      const token = signAccessToken({ userId: order.userId, role: 'customer' }, jwtConfig);
      const payRes = await fetch(`${h.baseUrl}/payments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ orderId: order.id }),
      });
      const { gateway } = (await payRes.json()) as { gateway: { orderId: string } };

      const signed = buildSignedWebhook({
        event: 'payment.captured',
        payload: {
          payment: {
            entity: {
              id: 'pay_after_cancel',
              order_id: gateway.orderId,
              amount: order.totalAmountMinor,
              currency: 'INR',
            },
          },
        },
      });
      const res = await fetch(`${h.baseUrl}/webhooks/gateway`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Razorpay-Signature': signed.signature,
          'x-razorpay-event-id': 'evt_after_cancel',
        },
        body: signed.raw,
      });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { status: string }).status).toBe('refund_required');
      expect((await h.repository.findByOrderId(order.id))?.status).toBe('REFUND_REQUIRED');
    } finally {
      await h.close();
    }
  });

  it('handles out-of-order authorized/failed after captured and rejects client amount', async () => {
    const order = makeOrder();
    const h = await startHarness(order);
    try {
      const token = signAccessToken({ userId: order.userId, role: 'customer' }, jwtConfig);

      const cheated = await fetch(`${h.baseUrl}/payments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ orderId: order.id, amount: 1 }),
      });
      expect(cheated.status).toBe(400);

      const payRes = await fetch(`${h.baseUrl}/payments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ orderId: order.id }),
      });
      const { gateway } = (await payRes.json()) as { gateway: { orderId: string } };

      const send = async (eventId: string, event: string) => {
        const signed = buildSignedWebhook({
          event,
          payload: {
            payment: {
              entity: {
                id: 'pay_ooo_1',
                order_id: gateway.orderId,
                amount: order.totalAmountMinor,
                currency: 'INR',
              },
            },
          },
        });
        const res = await fetch(`${h.baseUrl}/webhooks/gateway`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Razorpay-Signature': signed.signature,
            'x-razorpay-event-id': eventId,
          },
          body: signed.raw,
        });
        return ((await res.json()) as { status: string }).status;
      };

      expect(await send('evt_cap', 'payment.captured')).toBe('captured');
      expect(await send('evt_auth_late', 'payment.authorized')).toBe('ignored_out_of_order');
      expect(await send('evt_fail_late', 'payment.failed')).toBe('ignored_out_of_order');
      expect(await send('evt_order_paid_dup', 'order.paid')).toBe('already_settled');
      expect(h.orderClient.markOrderPaid).toHaveBeenCalledTimes(1);
      expect((await h.repository.findByOrderId(order.id))?.status).toBe('CAPTURED');
    } finally {
      await h.close();
    }
  });
});
