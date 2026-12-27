import { createHmac, randomUUID } from 'node:crypto';
import { AppError } from '@stocksafe/common';
import { createEventEnvelope } from '@stocksafe/events';
import { describe, expect, it, vi } from 'vitest';
import { verifyOutboundWebhookSignature, WebhookBridge } from './webhookBridge.js';

describe('WebhookBridge & outbound signature verification (Step 6)', () => {
  const sampleEvent = createEventEnvelope({
    orderId: randomUUID(),
    type: 'OrderStatusChanged',
    payload: {
      userId: randomUUID(),
      previousStatus: 'RESERVED' as const,
      status: 'PAID' as const,
      totalAmountMinor: 499900,
      currency: 'INR',
    },
  });

  it('sends one deduplicated event per order status change to webhook-delivery-engine', async () => {
    const fetchFn = vi.fn(async () => {
      return new Response(JSON.stringify({ deduplicated: false }), {
        status: 202,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const bridge = new WebhookBridge({
      baseUrl: 'http://localhost:4001',
      apiKey: 'engine-secret-key',
      fetchFn,
    });

    const result = await bridge.sendOrderStatusChanged(sampleEvent);
    expect(result).toEqual({
      eventType: 'order.paid',
      idempotencyKey: `order-status:${sampleEvent.eventId}`,
      deduplicated: false,
    });

    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://localhost:4001/api/events');
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe('Bearer engine-secret-key');
    expect(headers.get('idempotency-key')).toBe(`order-status:${sampleEvent.eventId}`);
  });

  it('maps receiver/engine down errors to retryable 503 SERVICE_UNAVAILABLE', async () => {
    const downBridge = new WebhookBridge({
      baseUrl: 'http://localhost:4001',
      apiKey: 'engine-secret-key',
      fetchFn: vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
    });

    await expect(downBridge.sendOrderStatusChanged(sampleEvent)).rejects.toMatchObject({
      statusCode: 503,
      code: 'SERVICE_UNAVAILABLE',
    });
    expect(AppError).toBeDefined();
  });

  it('verifies X-Webhook-Signature and rejects tampered body, wrong secret, or stale timestamp', () => {
    const secret = 'whsec_test_outbound_secret_123456';
    const rawBody = JSON.stringify({ id: sampleEvent.eventId, type: 'order.paid' });
    const nowSec = 1_700_000_000;
    const digest = createHmac('sha256', secret)
      .update(`${nowSec}.${rawBody}`, 'utf8')
      .digest('hex');
    const header = `t=${nowSec},v1=${digest}`;

    expect(
      verifyOutboundWebhookSignature({
        rawBody,
        signatureHeader: header,
        secret,
        nowSeconds: nowSec,
      }),
    ).toBe(true);
    expect(
      verifyOutboundWebhookSignature({
        rawBody: `${rawBody} `,
        signatureHeader: header,
        secret,
        nowSeconds: nowSec,
      }),
    ).toBe(false);
    expect(
      verifyOutboundWebhookSignature({
        rawBody,
        signatureHeader: header,
        secret: 'wrong-secret',
        nowSeconds: nowSec,
      }),
    ).toBe(false);
    expect(
      verifyOutboundWebhookSignature({
        rawBody,
        signatureHeader: header,
        secret,
        nowSeconds: nowSec + 600,
        toleranceSeconds: 300,
      }),
    ).toBe(false);
  });
});
