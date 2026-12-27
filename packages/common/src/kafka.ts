import { Kafka, logLevel, type Consumer, type Producer } from 'kafkajs';
import type { EventPublisher, PublishMessage } from './outbox.js';

export interface KafkaClientConfig {
  readonly clientId: string;
  readonly brokers: readonly string[];
}

export class KafkaEventPublisher implements EventPublisher {
  private readonly producer: Producer;
  private connected = false;

  public constructor(config: KafkaClientConfig) {
    const kafka = new Kafka({
      clientId: config.clientId,
      brokers: [...config.brokers],
      logLevel: logLevel.NOTHING,
    });
    this.producer = kafka.producer({
      idempotent: true,
      maxInFlightRequests: 5,
    });
  }

  public async connect(): Promise<void> {
    if (!this.connected) {
      await this.producer.connect();
      this.connected = true;
    }
  }

  public async publish(message: PublishMessage): Promise<void> {
    if (!this.connected) {
      await this.connect();
    }
    await this.producer.send({
      topic: message.topic,
      messages: [
        {
          key: message.key,
          value: message.value,
          headers: { ...message.headers },
        },
      ],
    });
  }

  public async disconnect(): Promise<void> {
    if (this.connected) {
      await this.producer.disconnect();
      this.connected = false;
    }
  }
}

export interface KafkaConsumerOptions {
  readonly clientId: string;
  readonly groupId: string;
  readonly brokers: readonly string[];
  readonly topics: readonly string[];
  readonly onMessage: (params: {
    readonly topic: string;
    readonly partition: number;
    readonly offset: string;
    readonly key: string | null;
    readonly value: string;
    readonly commitOffset: () => Promise<void>;
  }) => Promise<void>;
}

export async function startManualCommitConsumer(options: KafkaConsumerOptions): Promise<Consumer> {
  const kafka = new Kafka({
    clientId: options.clientId,
    brokers: [...options.brokers],
    logLevel: logLevel.NOTHING,
  });
  const consumer = kafka.consumer({ groupId: options.groupId });
  await consumer.connect();
  for (const topic of options.topics) {
    await consumer.subscribe({ topic, fromBeginning: false });
  }

  await consumer.run({
    // Mandatory rule: commit offsets ONLY after DB work is saved.
    autoCommit: false,
    eachMessage: async ({ topic, partition, message }) => {
      const value = message.value?.toString('utf8');
      if (!value) {
        return;
      }
      const nextOffset = (BigInt(message.offset) + 1n).toString();
      await options.onMessage({
        topic,
        partition,
        offset: message.offset,
        key: message.key ? message.key.toString('utf8') : null,
        value,
        commitOffset: async () => {
          await consumer.commitOffsets([{ topic, partition, offset: nextOffset }]);
        },
      });
    },
  });

  return consumer;
}
