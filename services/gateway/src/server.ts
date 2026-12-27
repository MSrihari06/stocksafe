import { createLogger } from '@stocksafe/common';
import { Redis } from 'ioredis';
import { createGatewayApp } from './app.js';
import { loadConfig } from './config.js';
import { BoundedMemoryRateLimitStore, RedisRateLimitStore, type RateLimitStore } from './stores.js';

const logger = createLogger({ service: 'gateway' });
const config = loadConfig();

const fallbackStore = new BoundedMemoryRateLimitStore();
let primaryStore: RateLimitStore = fallbackStore;

if (config.redisUrl) {
  const redisClient = new Redis(config.redisUrl, {
    maxRetriesPerRequest: 1,
    enableReadyCheck: true,
    lazyConnect: true,
  });
  redisClient.on('error', (err: Error) => {
    logger.warn('Redis rate-limit client error', { errorMessage: err.message });
  });
  primaryStore = new RedisRateLimitStore(redisClient);
}

const app = createGatewayApp({
  store: primaryStore,
  fallbackStore,
  jwtConfig: config.jwt,
  logger,
  trustProxyHops: config.trustProxyHops,
  upstreamTimeoutMs: config.upstreamTimeoutMs,
  upstreams: config.upstreams,
});

const server = app.listen(config.port, () => {
  logger.info('Gateway service listening', {
    port: config.port,
    mode: config.redisUrl ? 'redis+memory-fallback' : 'memory',
  });
});

function shutdown(signal: string): void {
  logger.info('Shutting down gateway service', { signal });
  server.close(() => {
    void (async () => {
      await primaryStore.close();
      if (fallbackStore !== primaryStore) {
        await fallbackStore.close();
      }
      process.exit();
    })();
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
