import type { Pool, PoolClient } from 'pg';

const SCHEMA_NAME_PATTERN = /^[a-z_][a-z0-9_]*$/;

export interface OutboxEventInput {
  readonly eventId: string;
  readonly orderId: string;
  readonly type: string;
  readonly version: number;
  readonly occurredAt: string;
  readonly payload: unknown;
}

export interface OutboxRowRecord {
  readonly id: string;
  readonly topic: string;
  readonly messageKey: string;
  readonly eventType: string;
  readonly payload: Record<string, unknown>;
  readonly attempts: number;
  readonly createdAt: Date;
  readonly publishedAt: Date | null;
  readonly nextAttemptAt: Date;
  readonly lastError: string | null;
}

export interface OutboxStore {
  claimPending(limit: number): Promise<OutboxRowRecord[]>;
  markPublished(id: string): Promise<void>;
  markRetry(params: {
    readonly id: string;
    readonly attempts: number;
    readonly nextAttemptAt: Date;
    readonly lastError: string;
  }): Promise<void>;
}

export interface PublishMessage {
  readonly topic: string;
  readonly key: string;
  readonly value: string;
  readonly headers: Readonly<Record<string, string>>;
}

export interface EventPublisher {
  publish(message: PublishMessage): Promise<void>;
}

function assertValidSchema(schema: string): void {
  if (!SCHEMA_NAME_PATTERN.test(schema)) {
    throw new Error(`Invalid PostgreSQL schema name: ${schema}`);
  }
}

/**
 * Inserts an event row into `<schema>.outbox` using the caller's active transaction client.
 * Guarantees domain state changes and outbound events commit or roll back together.
 */
export async function insertOutboxEvent(
  client: PoolClient,
  schema: string,
  params: {
    readonly topic: string;
    readonly event: OutboxEventInput;
  },
): Promise<void> {
  assertValidSchema(schema);
  await client.query(
    `INSERT INTO "${schema}".outbox (
       id, topic, message_key, event_type, payload, attempts, next_attempt_at
     )
     VALUES ($1, $2, $3, $4, $5::jsonb, 0, NOW())`,
    [
      params.event.eventId,
      params.topic,
      params.event.orderId,
      params.event.type,
      JSON.stringify(params.event),
    ],
  );
}

interface RawOutboxRow {
  id: string;
  topic: string;
  message_key: string;
  event_type: string;
  payload: Record<string, unknown>;
  attempts: number;
  created_at: Date;
  published_at: Date | null;
  next_attempt_at: Date;
  last_error: string | null;
}

export class PostgresOutboxStore implements OutboxStore {
  public constructor(
    private readonly pool: Pool,
    private readonly schema: string,
  ) {
    assertValidSchema(schema);
  }

  public async claimPending(limit: number): Promise<OutboxRowRecord[]> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query<RawOutboxRow>(
        `SELECT id, topic, message_key, event_type, payload, attempts, created_at,
                published_at, next_attempt_at, last_error
         FROM "${this.schema}".outbox
         WHERE published_at IS NULL AND next_attempt_at <= NOW()
         ORDER BY created_at ASC
         LIMIT $1
         FOR UPDATE SKIP LOCKED`,
        [limit],
      );
      await client.query('COMMIT');
      return result.rows.map((row) => ({
        id: row.id,
        topic: row.topic,
        messageKey: row.message_key,
        eventType: row.event_type,
        payload: row.payload,
        attempts: row.attempts,
        createdAt: row.created_at,
        publishedAt: row.published_at,
        nextAttemptAt: row.next_attempt_at,
        lastError: row.last_error,
      }));
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  public async markPublished(id: string): Promise<void> {
    await this.pool.query(
      `UPDATE "${this.schema}".outbox
       SET published_at = NOW(), last_error = NULL
       WHERE id = $1`,
      [id],
    );
  }

  public async markRetry(params: {
    readonly id: string;
    readonly attempts: number;
    readonly nextAttemptAt: Date;
    readonly lastError: string;
  }): Promise<void> {
    await this.pool.query(
      `UPDATE "${this.schema}".outbox
       SET attempts = $2,
           next_attempt_at = $3,
           last_error = $4
       WHERE id = $1`,
      [params.id, params.attempts, params.nextAttemptAt, params.lastError.slice(0, 500)],
    );
  }
}

export interface OutboxRelayOptions {
  readonly store: OutboxStore;
  readonly publisher: EventPublisher;
  readonly batchSize?: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly now?: () => number;
}

export interface RelayStats {
  readonly claimed: number;
  readonly published: number;
  readonly failed: number;
}

export class OutboxRelay {
  private readonly store: OutboxStore;
  private readonly publisher: EventPublisher;
  private readonly batchSize: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly now: () => number;

  public constructor(options: OutboxRelayOptions) {
    this.store = options.store;
    this.publisher = options.publisher;
    this.batchSize = options.batchSize ?? 50;
    this.baseBackoffMs = options.baseBackoffMs ?? 1_000;
    this.maxBackoffMs = options.maxBackoffMs ?? 60_000;
    this.now = options.now ?? (() => Date.now());
  }

  public async runOnce(): Promise<RelayStats> {
    const pending = await this.store.claimPending(this.batchSize);
    let published = 0;
    let failed = 0;

    for (const row of pending) {
      try {
        await this.publisher.publish({
          topic: row.topic,
          // Partition key is always orderId to preserve per-order ordering.
          key: row.messageKey,
          value: JSON.stringify(row.payload),
          headers: {
            'x-event-id': row.id,
            'x-event-type': row.eventType,
          },
        });
        await this.store.markPublished(row.id);
        published += 1;
      } catch (err) {
        const attempts = row.attempts + 1;
        const backoffMs = Math.min(this.baseBackoffMs * 2 ** (attempts - 1), this.maxBackoffMs);
        await this.store.markRetry({
          id: row.id,
          attempts,
          nextAttemptAt: new Date(this.now() + backoffMs),
          lastError: err instanceof Error ? err.message : String(err),
        });
        failed += 1;
      }
    }

    return { claimed: pending.length, published, failed };
  }
}
