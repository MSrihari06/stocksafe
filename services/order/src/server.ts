import {
  createLogger,
  KafkaEventPublisher,
  OutboxRelay,
  PostgresOutboxStore,
  startManualCommitConsumer,
} from '@stocksafe/common';
import { EVENT_TOPICS, parseDomainEvent } from '@stocksafe/events';
import { Pool } from 'pg';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { HttpInventoryClient } from './inventoryClient.js';
import { OrderService } from './orderService.js';
import { PostgresOrderRepository } from './repository.js';
import { OrderSagaHandler, PostgresOrderSagaStore } from './sagaHandler.js';
import { WebhookBridge } from './webhookBridge.js';

const logger = createLogger({ service: 'order' });
const config = loadConfig();

const pool = new Pool({
  connectionString: config.databaseUrl,
  max: 25,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

const repository = new PostgresOrderRepository(pool);
const inventoryClient = new HttpInventoryClient({
  baseUrl: config.inventoryServiceUrl,
  internalToken: config.internalToken,
});

const orderService = new OrderService({
  repository,
  inventoryClient,
  idempotencyTtlSeconds: config.idempotencyTtlSeconds,
});

const webhookUrl = process.env.WEBHOOK_ENGINE_URL;
const webhookApiKey = process.env.WEBHOOK_ENGINE_API_KEY;
const webhookBridge =
  webhookUrl && webhookApiKey
    ? new WebhookBridge({ baseUrl: webhookUrl, apiKey: webhookApiKey })
    : undefined;

const app = createApp({
  orderService,
  jwtConfig: config.jwt,
  internalToken: config.internalToken,
  ...(webhookBridge ? { webhookBridge } : {}),
  logger,
});

const brokers = process.env.KAFKA_BROKERS?.split(',')
  .map((b) => b.trim())
  .filter(Boolean);
let outboxTimer: NodeJS.Timeout | null = null;
let kafkaPublisher: KafkaEventPublisher | null = null;
let kafkaConsumer: Awaited<ReturnType<typeof startManualCommitConsumer>> | null = null;
let webhookConsumer: Awaited<ReturnType<typeof startManualCommitConsumer>> | null = null;

if (brokers && brokers.length > 0) {
  kafkaPublisher = new KafkaEventPublisher({ clientId: 'stocksafe-order', brokers });
  const relay = new OutboxRelay({
    store: new PostgresOutboxStore(pool, 'orders'),
    publisher: kafkaPublisher,
  });
  outboxTimer = setInterval(
    () => {
      void relay.runOnce().catch((err: unknown) => {
        logger.error('Order outbox relay tick failed', {
          errorMessage: err instanceof Error ? err.message : String(err),
        });
      });
    },
    Number(process.env.OUTBOX_POLL_MS ?? 2_000),
  );
  outboxTimer.unref();

  const sagaHandler = new OrderSagaHandler(new PostgresOrderSagaStore(pool));
  void startManualCommitConsumer({
    clientId: 'stocksafe-order-consumer',
    groupId: 'stocksafe-order-v1',
    brokers,
    topics: [EVENT_TOPICS.INVENTORY_EVENTS, EVENT_TOPICS.PAYMENT_EVENTS],
    onMessage: async ({ value, commitOffset }) => {
      await sagaHandler.handleRawMessage({ rawValue: value, commitOffset });
    },
  })
    .then((consumer) => {
      kafkaConsumer = consumer;
      logger.info('Order Kafka saga consumer started', { brokersCount: brokers.length });
    })
    .catch((err: unknown) => {
      logger.error('Order Kafka consumer failed to start', {
        errorMessage: err instanceof Error ? err.message : String(err),
      });
    });

  if (webhookBridge) {
    void startManualCommitConsumer({
      clientId: 'stocksafe-order-webhook-bridge',
      groupId: 'stocksafe-webhook-bridge-v1',
      brokers,
      topics: [EVENT_TOPICS.ORDER_EVENTS],
      onMessage: async ({ value, commitOffset }) => {
        const event = parseDomainEvent(JSON.parse(value));
        if (event.type === 'OrderStatusChanged') {
          await webhookBridge.sendOrderStatusChanged(event);
        }
        await commitOffset();
      },
    })
      .then((consumer) => {
        webhookConsumer = consumer;
        logger.info('Order webhook bridge consumer started');
      })
      .catch((err: unknown) => {
        logger.error('Order webhook bridge consumer failed to start', {
          errorMessage: err instanceof Error ? err.message : String(err),
        });
      });
  }
}

const server = app.listen(config.port, () => {
  logger.info('Order service listening', {
    port: config.port,
    kafkaEnabled: Boolean(brokers && brokers.length > 0),
    webhookBridgeEnabled: Boolean(webhookBridge),
  });
});

function shutdown(signal: string): void {
  logger.info('Shutting down order service', { signal });
  if (outboxTimer) clearInterval(outboxTimer);
  server.close((closeErr) => {
    void (async () => {
      try {
        if (webhookConsumer) await webhookConsumer.disconnect();
        if (kafkaConsumer) await kafkaConsumer.disconnect();
        if (kafkaPublisher) await kafkaPublisher.disconnect();
        await pool.end();
      } catch (poolErr) {
        logger.error('Error closing order resources', {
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
