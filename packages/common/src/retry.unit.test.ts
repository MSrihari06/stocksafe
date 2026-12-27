import { describe, expect, it, vi } from 'vitest';
import { AppError } from './errors.js';
import type { PublishMessage } from './outbox.js';
import {
  classifyError,
  computeBackoffWithJitterMs,
  executeWithRetryOrDlq,
  PermanentError,
  replayDeadLetterMessage,
  TemporaryError,
} from './retry.js';

describe('Retry classifier, backoff with jitter, and DLQ replay', () => {
  it('separates temporary errors from permanent errors', () => {
    expect(classifyError(new PermanentError('bad schema'))).toBe('permanent');
    expect(classifyError(new SyntaxError('unexpected token'))).toBe('permanent');
    expect(classifyError(new AppError(400, 'VALIDATION_ERROR', 'invalid'))).toBe('permanent');
    expect(classifyError(new AppError(404, 'NOT_FOUND', 'missing'))).toBe('permanent');

    expect(classifyError(new TemporaryError('broker hiccup'))).toBe('temporary');
    expect(classifyError(new AppError(503, 'SERVICE_UNAVAILABLE', 'down'))).toBe('temporary');
    expect(classifyError(new AppError(429, 'CONFLICT', 'rate limited'))).toBe('temporary');
    expect(classifyError(Object.assign(new Error('deadlock'), { code: '40P01' }))).toBe(
      'temporary',
    );
  });

  it('computes bounded exponential backoff with jitter', () => {
    expect(
      computeBackoffWithJitterMs({ attempt: 1, baseMs: 1000, jitterRatio: 0.2, random: () => 0 }),
    ).toBe(800);
    expect(
      computeBackoffWithJitterMs({ attempt: 1, baseMs: 1000, jitterRatio: 0.2, random: () => 1 }),
    ).toBe(1200);
    expect(
      computeBackoffWithJitterMs({
        attempt: 10,
        baseMs: 1000,
        maxMs: 5000,
        jitterRatio: 0,
        random: () => 0.5,
      }),
    ).toBe(5000);
  });

  it('retries temporary errors then succeeds, and dead-letters permanent errors immediately', async () => {
    const dlqMessages: PublishMessage[] = [];
    const sleeps: number[] = [];
    const dlqPublisher = {
      publish: async (msg: PublishMessage) => {
        dlqMessages.push(msg);
      },
    };

    let tries = 0;
    const ok = await executeWithRetryOrDlq({
      topic: 'stocksafe.payment.events.v1',
      key: 'order-1',
      value: '{"event":"x"}',
      eventId: 'evt-1',
      eventType: 'PaymentCaptured',
      maxAttempts: 3,
      baseBackoffMs: 100,
      random: () => 0.5,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      dlqPublisher,
      handler: async () => {
        tries += 1;
        if (tries < 3) {
          throw new TemporaryError('temporary 503');
        }
      },
    });
    expect(ok).toEqual({ status: 'succeeded', attempts: 3 });
    expect(sleeps).toEqual([100, 200]);
    expect(dlqMessages).toHaveLength(0);

    const permanentHandler = vi.fn(async () => {
      throw new PermanentError('poison payload');
    });
    const dlqRes = await executeWithRetryOrDlq({
      topic: 'stocksafe.orders.commands.v1',
      key: 'order-2',
      value: '{"bad":true}',
      eventId: 'evt-2',
      eventType: 'ConfirmStockRequested',
      maxAttempts: 3,
      dlqPublisher,
      handler: permanentHandler,
    });
    expect(dlqRes).toEqual({ status: 'dead_lettered', attempts: 1, errorKind: 'permanent' });
    expect(permanentHandler).toHaveBeenCalledTimes(1);
    expect(dlqMessages).toHaveLength(1);
    expect(dlqMessages[0]?.topic).toBe('stocksafe.dlq.v1');
  });

  it('replays a dead-letter message back to its original topic keyed by orderId', async () => {
    const dlqMessages: PublishMessage[] = [];
    await executeWithRetryOrDlq({
      topic: 'stocksafe.orders.commands.v1',
      key: 'order-replay-99',
      value: '{"eventId":"evt-99","orderId":"order-replay-99"}',
      eventId: 'evt-99',
      eventType: 'ReleaseStockRequested',
      maxAttempts: 2,
      sleep: async () => undefined,
      dlqPublisher: {
        publish: async (msg) => {
          dlqMessages.push(msg);
        },
      },
      handler: async () => {
        throw new TemporaryError('still down');
      },
    });
    expect(dlqMessages).toHaveLength(1);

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
    expect(replayed[0]).toEqual({
      topic: 'stocksafe.orders.commands.v1',
      key: 'order-replay-99',
      value: '{"eventId":"evt-99","orderId":"order-replay-99"}',
      headers: {
        'x-dlq-replayed': 'true',
        'x-event-id': 'evt-99',
        'x-event-type': 'ReleaseStockRequested',
      },
    });
  });
});
