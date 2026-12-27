import {
  createLogger,
  KafkaEventPublisher,
  OutboxRelay,
  PostgresOutboxStore,
  startManualCommitConsumer,
} from '@stocksafe/common';
import { EVENT_TOPICS } from '@stocksafe/events';
import { Pool } from 'pg';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { PostgresExpiryStore, ReservationExpiryWorker } from './expiryWorker.js';
import { InventoryService } from './inventoryService.js';
import { PostgresInventoryRepository } from './repository.js';
import { InventorySagaHandler, PostgresInventorySagaStore } from './sagaHandler.js';

const logger = createLogger({ service: 'inventory' });
const config = loadConfig();

const pool = new Pool({
  connectionString: config.databaseUrl,
  max: 25,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

const repository = new PostgresInventoryRepository(pool);
const inventoryService = new InventoryService({
  repository,
  reservationTtlSeconds: config.reservationTtlSeconds,
});

const app = createApp({
  inventoryService,
  jwtConfig: config.jwt,
  internalToken: config.internalToken,
  logger,
});

const expiryWorker = new ReservationExpiryWorker(new PostgresExpiryStore(pool));
const expiryPollMs = Number(process.env.EXPIRY_POLL_MS ?? 10_000);
const expiryTimer = setInterval(() => {
  void expiryWorker.runOnce().catch((err: unknown) => {
    logger.error('Reservation expiry tick failed', {
      errorMessage: err instanceof Error ? err.message : String(err),
    });
  });
}, expiryPollMs);
expiryTimer.unref();

const brokers = process.env.KAFKA_BROKERS?.split(',')
  .map((b) => b.trim())
  .filter(Boolean);
let outboxTimer: NodeJS.Timeout | null = null;
let kafkaPublisher: KafkaEventPublisher | null = null;
let kafkaConsumer: Awaited<ReturnType<typeof startManualCommitConsumer>> | null = null;

if (brokers && brokers.length > 0) {
  kafkaPublisher = new KafkaEventPublisher({ clientId: 'stocksafe-inventory', brokers });
  const relay = new OutboxRelay({
    store: new PostgresOutboxStore(pool, 'inventory'),
    publisher: kafkaPublisher,
  });
  outboxTimer = setInterval(
    () => {
      void relay.runOnce().catch((err: unknown) => {
        logger.error('Inventory outbox relay tick failed', {
          errorMessage: err instanceof Error ? err.message : String(err),
        });
      });
    },
    Number(process.env.OUTBOX_POLL_MS ?? 2_000),
  );
  outboxTimer.unref();

  const sagaHandler = new InventorySagaHandler(new PostgresInventorySagaStore(pool));
  void startManualCommitConsumer({
    clientId: 'stocksafe-inventory-consumer',
    groupId: 'stocksafe-inventory-v1',
    brokers,
    topics: [EVENT_TOPICS.ORDER_COMMANDS],
    onMessage: async ({ value, commitOffset }) => {
      await sagaHandler.handleRawMessage({ rawValue: value, commitOffset });
    },
  })
    .then((consumer) => {
      kafkaConsumer = consumer;
      logger.info('Inventory Kafka consumer started', { brokersCount: brokers.length });
    })
    .catch((err: unknown) => {
      logger.error('Inventory Kafka consumer failed to start', {
        errorMessage: err instanceof Error ? err.message : String(err),
      });
    });
}

const server = app.listen(config.port, () => {
  logger.info('Inventory service listening', {
    port: config.port,
    expiryPollMs,
    kafkaEnabled: Boolean(brokers && brokers.length > 0),
  });
});

function shutdown(signal: string): void {
  logger.info('Shutting down inventory service', { signal });
  clearInterval(expiryTimer);
  if (outboxTimer) clearInterval(outboxTimer);
  server.close((closeErr) => {
    void (async () => {
      try {
        if (kafkaConsumer) await kafkaConsumer.disconnect();
        if (kafkaPublisher) await kafkaPublisher.disconnect();
        await pool.end();
      } catch (poolErr) {
        logger.error('Error closing inventory resources', {
          errorMessage: poolErr instanceof Error ? poolErr.message : String(poolErr),
        });
      }
      if (closeErr) {
        logger.error('Error closing HTTP server', { errorMessage: closeErr.message });
        process.exitCode = 1;
      }
      process.exit();
    })();
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
