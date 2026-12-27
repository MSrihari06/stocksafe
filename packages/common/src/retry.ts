import { z, ZodError } from 'zod';
import { AppError } from './errors.js';
import type { EventPublisher } from './outbox.js';

export type ErrorKind = 'temporary' | 'permanent';

export class PermanentError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'PermanentError';
  }
}

export class TemporaryError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'TemporaryError';
  }
}

const TRANSIENT_NODE_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ENOTFOUND',
]);

const TRANSIENT_PG_CODES = new Set([
  '40P01', // deadlock_detected
  '40001', // serialization_failure
  '57P01', // admin_shutdown
  '53300', // too_many_connections
]);

export function classifyError(err: unknown): ErrorKind {
  if (err instanceof PermanentError || err instanceof ZodError || err instanceof SyntaxError) {
    return 'permanent';
  }
  if (err instanceof TemporaryError) {
    return 'temporary';
  }
  if (err instanceof AppError) {
    if (err.statusCode === 408 || err.statusCode === 429 || err.statusCode >= 500) {
      return 'temporary';
    }
    return 'permanent';
  }
  if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
    return 'temporary';
  }
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = String(err.code);
    if (TRANSIENT_NODE_CODES.has(code) || TRANSIENT_PG_CODES.has(code)) {
      return 'temporary';
    }
  }
  return 'temporary';
}

export function computeBackoffWithJitterMs(params: {
  readonly attempt: number;
  readonly baseMs?: number;
  readonly maxMs?: number;
  readonly jitterRatio?: number;
  readonly random?: () => number;
}): number {
  const baseMs = params.baseMs ?? 500;
  const maxMs = params.maxMs ?? 30_000;
  const jitterRatio = params.jitterRatio ?? 0.2;
  const random = params.random ?? Math.random;

  const exponential = Math.min(baseMs * 2 ** Math.max(0, params.attempt - 1), maxMs);
  const jitterMultiplier = 1 + (random() * 2 - 1) * jitterRatio;
  return Math.max(0, Math.round(exponential * jitterMultiplier));
}

export const deadLetterRecordSchema = z.object({
  dlqVersion: z.literal(1),
  originalTopic: z.string().min(1),
  originalKey: z.string().min(1),
  originalValue: z.string().min(1),
  eventId: z.string().min(1).optional(),
  eventType: z.string().min(1).optional(),
  errorKind: z.enum(['temporary', 'permanent']),
  errorMessage: z.string(),
  attemptCount: z.number().int().min(1),
  failedAt: z.string().datetime({ offset: true }),
});

export type DeadLetterRecord = z.infer<typeof deadLetterRecordSchema>;

export interface ExecuteWithRetryOptions {
  readonly topic: string;
  readonly key: string;
  readonly value: string;
  readonly eventId?: string;
  readonly eventType?: string;
  readonly dlqTopic?: string;
  readonly maxAttempts?: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly random?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly dlqPublisher: EventPublisher;
  readonly handler: (attempt: number) => Promise<void>;
}

export type RetryOutcome =
  | { readonly status: 'succeeded'; readonly attempts: number }
  | { readonly status: 'dead_lettered'; readonly attempts: number; readonly errorKind: ErrorKind };

export async function executeWithRetryOrDlq(
  options: ExecuteWithRetryOptions,
): Promise<RetryOutcome> {
  const dlqTopic = options.dlqTopic ?? 'stocksafe.dlq.v1';
  const maxAttempts = options.maxAttempts ?? 3;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  let lastError: unknown = null;
  let lastKind: ErrorKind = 'temporary';

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await options.handler(attempt);
      return { status: 'succeeded', attempts: attempt };
    } catch (err) {
      lastError = err;
      lastKind = classifyError(err);

      // Permanent errors skip pointless retries and route straight to DLQ.
      if (lastKind === 'permanent' || attempt >= maxAttempts) {
        const record: DeadLetterRecord = {
          dlqVersion: 1,
          originalTopic: options.topic,
          originalKey: options.key,
          originalValue: options.value,
          ...(options.eventId ? { eventId: options.eventId } : {}),
          ...(options.eventType ? { eventType: options.eventType } : {}),
          errorKind: lastKind,
          errorMessage: (err instanceof Error ? err.message : String(err)).slice(0, 500),
          attemptCount: attempt,
          failedAt: new Date().toISOString(),
        };

        await options.dlqPublisher.publish({
          topic: dlqTopic,
          key: options.key,
          value: JSON.stringify(record),
          headers: {
            'x-dlq-original-topic': options.topic,
            'x-dlq-error-kind': lastKind,
            ...(options.eventId ? { 'x-event-id': options.eventId } : {}),
            ...(options.eventType ? { 'x-event-type': options.eventType } : {}),
          },
        });

        return { status: 'dead_lettered', attempts: attempt, errorKind: lastKind };
      }

      const waitMs = computeBackoffWithJitterMs({
        attempt,
        ...(options.baseBackoffMs !== undefined ? { baseMs: options.baseBackoffMs } : {}),
        ...(options.maxBackoffMs !== undefined ? { maxMs: options.maxBackoffMs } : {}),
        ...(options.random !== undefined ? { random: options.random } : {}),
      });
      await sleep(waitMs);
    }
  }

  throw lastError instanceof Error ? lastError : new Error('Retry loop exited unexpectedly');
}

export async function replayDeadLetterMessage(params: {
  readonly rawRecord: string;
  readonly publisher: EventPublisher;
}): Promise<DeadLetterRecord> {
  const parsed = deadLetterRecordSchema.parse(JSON.parse(params.rawRecord));
  await params.publisher.publish({
    topic: parsed.originalTopic,
    key: parsed.originalKey,
    value: parsed.originalValue,
    headers: {
      'x-dlq-replayed': 'true',
      ...(parsed.eventId ? { 'x-event-id': parsed.eventId } : {}),
      ...(parsed.eventType ? { 'x-event-type': parsed.eventType } : {}),
    },
  });
  return parsed;
}
