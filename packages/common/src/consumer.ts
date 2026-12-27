export interface ConsumedEventMeta {
  readonly eventId: string;
  readonly eventType: string;
  readonly orderId: string;
}

export type ProcessMessageOutcome = 'processed' | 'duplicate';

export interface IdempotentConsumerOptions {
  readonly event: ConsumedEventMeta;
  /**
   * Executes event handling AND records `event.eventId` in `<schema>.processed_events`
   * atomically in a single DB transaction. Returns `'duplicate'` if already recorded.
   */
  readonly runAtomically: () => Promise<ProcessMessageOutcome>;
  /**
   * Commits the Kafka consumer offset. Called ONLY after `runAtomically()` commits.
   */
  readonly commitOffset: () => Promise<void>;
}

/**
 * Enforces at-least-once consumer safety:
 * 1. Work and `processed_events` row share one DB transaction.
 * 2. Broker offset is committed ONLY after the DB transaction commits.
 * 3. If the process crashes before offset commit, redelivery hits `processed_events`,
 *    returns `'duplicate'`, performs no double work, and safely commits the offset.
 */
export async function processMessageAtLeastOnce(
  options: IdempotentConsumerOptions,
): Promise<ProcessMessageOutcome> {
  const outcome = await options.runAtomically();
  await options.commitOffset();
  return outcome;
}
