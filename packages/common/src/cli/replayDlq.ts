import { readFile } from 'node:fs/promises';
import { KafkaEventPublisher } from '../kafka.js';
import { createLogger } from '../logger.js';
import { replayDeadLetterMessage } from '../retry.js';

const logger = createLogger({ service: 'dlq-replay' });

async function main(): Promise<void> {
  const filePath = process.argv[2];
  const brokersRaw = process.env.KAFKA_BROKERS;
  if (!filePath || !brokersRaw) {
    throw new Error('Usage: KAFKA_BROKERS=host:port npm run dlq:replay -- <path-to-dlq-jsonl>');
  }

  const content = await readFile(filePath, 'utf8');
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const publisher = new KafkaEventPublisher({
    clientId: 'stocksafe-dlq-replay',
    brokers: brokersRaw.split(',').map((b) => b.trim()),
  });

  let replayed = 0;
  try {
    await publisher.connect();
    for (const line of lines) {
      const record = await replayDeadLetterMessage({ rawRecord: line, publisher });
      replayed += 1;
      logger.info('Replayed dead-letter message', {
        originalTopic: record.originalTopic,
        originalKey: record.originalKey,
        eventId: record.eventId ?? null,
      });
    }
    logger.info('DLQ replay complete', { replayed });
  } finally {
    await publisher.disconnect();
  }
}

main().catch((err: unknown) => {
  logger.error('DLQ replay failed', {
    errorMessage: err instanceof Error ? err.message : String(err),
  });
  process.exitCode = 1;
});
