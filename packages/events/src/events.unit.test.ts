import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createEventEnvelope, EVENT_TOPICS, parseDomainEvent } from './index.js';

describe('@stocksafe/events v1 schemas', () => {
  it('validates a versioned PaymentCaptured envelope', () => {
    const orderId = randomUUID();
    const event = createEventEnvelope({
      orderId,
      type: 'PaymentCaptured',
      payload: {
        paymentId: randomUUID(),
        providerPaymentId: 'pay_123',
        amountMinor: 5000,
        currency: 'INR',
      },
    });

    const parsed = parseDomainEvent(event);
    expect(parsed.type).toBe('PaymentCaptured');
    expect(parsed.version).toBe(1);
    expect(parsed.orderId).toBe(orderId);
    expect(EVENT_TOPICS.PAYMENT_EVENTS).toBe('stocksafe.payment.events.v1');
  });

  it('rejects missing required fields or unsupported versions', () => {
    expect(() =>
      parseDomainEvent({
        eventId: randomUUID(),
        orderId: randomUUID(),
        type: 'StockConfirmed',
        version: 2,
        occurredAt: new Date().toISOString(),
        payload: { confirmedCount: 1 },
      }),
    ).toThrow();

    expect(() =>
      parseDomainEvent({
        type: 'StockConfirmed',
        version: 1,
        payload: { confirmedCount: 1 },
      }),
    ).toThrow();
  });
});
