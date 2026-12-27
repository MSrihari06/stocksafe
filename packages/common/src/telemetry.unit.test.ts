import { describe, expect, it } from 'vitest';
import { createCorrelationMeta, createLogger } from './logger.js';
import {
  createTraceContext,
  extractKafkaTraceContext,
  formatTraceparent,
  injectKafkaTraceHeaders,
  parseTraceparent,
} from './telemetry.js';

describe('W3C Trace Context propagation (HTTP & Kafka)', () => {
  it('propagates the same traceId with a new child spanId across HTTP and Kafka', () => {
    const root = createTraceContext();
    const header = formatTraceparent(root);
    const parsed = parseTraceparent(header);
    expect(parsed).toEqual(root);

    const kafkaHeaders = injectKafkaTraceHeaders(root, { 'x-event-id': 'evt-1' });
    const extracted = extractKafkaTraceContext(kafkaHeaders);
    expect(extracted?.traceId).toBe(root.traceId);
    expect(extracted?.spanId).not.toBe(root.spanId);
    expect(kafkaHeaders['x-event-id']).toBe('evt-1');
  });

  it('rejects malformed or all-zero traceparent headers', () => {
    expect(parseTraceparent('bad-header')).toBeNull();
    expect(parseTraceparent(`00-${'0'.repeat(32)}-${'1'.repeat(16)}-01`)).toBeNull();
    expect(parseTraceparent(`00-${'1'.repeat(32)}-${'0'.repeat(16)}-01`)).toBeNull();
  });

  it('logs requestId, orderId, and traceId while redacting PII and secrets', () => {
    const lines: string[] = [];
    const logger = createLogger({
      service: 'order',
      write: (_level, line) => {
        lines.push(line);
      },
    });
    logger.info('order updated', {
      ...createCorrelationMeta({ requestId: 'req-42', orderId: 'ord-7', traceId: 'abc123' }),
      email: 'alice@example.com',
      phone: '+919999999999',
      signature: 'deadbeef',
      card: '4111',
    });
    const record = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
    expect(record.requestId).toBe('req-42');
    expect(record.orderId).toBe('ord-7');
    expect(record.traceId).toBe('abc123');
    expect(record.email).toBe('[REDACTED]');
    expect(record.phone).toBe('[REDACTED]');
    expect(record.signature).toBe('[REDACTED]');
    expect(record.card).toBe('[REDACTED]');
  });
});
