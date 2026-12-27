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
import { HttpOrderClient } from './orderClient.js';
import { PaymentService } from './paymentService.js';
import { HttpRazorpayClient } from './razorpayClient.js';
import { PostgresRefundStore, RefundWorker } from './refundWorker.js';
import { PostgresPaymentRepository } from './repository.js';
import { PaymentSagaHandler, PostgresPaymentSagaStore } from './sagaHandler.js';

const logger = createLogger({ service: 'payment' });
const config = loadConfig();

const pool = new Pool({
  connectionString: config.databaseUrl,
  max: 20,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

const repository = new PostgresPaymentRepository(pool);
const orderClient = new HttpOrderClient({
  baseUrl: config.orderServiceUrl,
  internalToken: config.internalToken,
});
const razorpayClient = new HttpRazorpayClient({
  keyId: config.razorpay.keyId,
  keySecret: config.razorpay.keySecret,
  apiBaseUrl: config.razorpay.apiBaseUrl,
  timeoutMs: config.razorpay.timeoutMs,
});

const paymentService = new PaymentService({
  repository,
  orderClient,
  razorpayClient,
  razorpayKeyId: config.razorpay.keyId,
  webhookSecret: config.razorpay.webhookSecret,
});

const app = createApp({
  paymentService,
  jwtConfig: config.jwt,
  logger,
});

const brokers = process.env.KAFKA_BROKERS?.split(',')
  .map((b) => b.trim())
  .filter(Boolean);
let outboxTimer: NodeJS.Timeout | null = null;
let refundTimer: NodeJS.Timeout | null = null;
let kafkaPublisher: KafkaEventPublisher | null = null;
let kafkaConsumer: Awaited<ReturnType<typeof startManualCommitConsumer>> | null = null;

if (brokers && brokers.length > 0) {
  kafkaPublisher = new KafkaEventPublisher({ clientId: 'stocksafe-payment', brokers });
  const relay = new OutboxRelay({
    store: new PostgresOutboxStore(pool, 'payments'),
    publisher: kafkaPublisher,
  });
  outboxTimer = setInterval(
    () => {
      void relay.runOnce().catch((err: unknown) => {
        logger.error('Payment outbox relay tick failed', {
          errorMessage: err instanceof Error ? err.message : String(err),
        });
      });
    },
    Number(process.env.OUTBOX_POLL_MS ?? 2_000),
  );
  outboxTimer.unref();

  const refundWorker = new RefundWorker({
    store: new PostgresRefundStore(pool),
    razorpayClient,
    dlqPublisher: kafkaPublisher,
  });
  refundTimer = setInterval(
    () => {
      void refundWorker.runOnce().catch((err: unknown) => {
        logger.error('Payment refund worker tick failed', {
          errorMessage: err instanceof Error ? err.message : String(err),
        });
      });
    },
    Number(process.env.REFUND_POLL_MS ?? 10_000),
  );
  refundTimer.unref();

  const sagaHandler = new PaymentSagaHandler(new PostgresPaymentSagaStore(pool));
  void startManualCommitConsumer({
    clientId: 'stocksafe-payment-consumer',
    groupId: 'stocksafe-payment-v1',
    brokers,
    topics: [EVENT_TOPICS.ORDER_COMMANDS],
    onMessage: async ({ value, commitOffset }) => {
      await sagaHandler.handleRawMessage({ rawValue: value, commitOffset });
    },
  })
    .then((consumer) => {
      kafkaConsumer = consumer;
      logger.info('Payment Kafka consumer started', { brokersCount: brokers.length });
    })
    .catch((err: unknown) => {
      logger.error('Payment Kafka consumer failed to start', {
        errorMessage: err instanceof Error ? err.message : String(err),
      });
    });
}

const server = app.listen(config.port, () => {
  logger.info('Payment service listening', {
    port: config.port,
    kafkaEnabled: Boolean(brokers && brokers.length > 0),
  });
});

function shutdown(signal: string): void {
  logger.info('Shutting down payment service', { signal });
  if (outboxTimer) clearInterval(outboxTimer);
  if (refundTimer) clearInterval(refundTimer);
  server.close((closeErr) => {
    void (async () => {
      try {
        if (kafkaConsumer) await kafkaConsumer.disconnect();
        if (kafkaPublisher) await kafkaPublisher.disconnect();
        await pool.end();
      } catch (poolErr) {
        logger.error('Error closing payment resources', {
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
