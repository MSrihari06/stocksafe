import { createLogger } from '@stocksafe/common';
import { Pool } from 'pg';
import { createApp } from './app.js';
import { AuthService } from './authService.js';
import { loadConfig } from './config.js';
import { PostgresUserRepository } from './repository.js';

const logger = createLogger({ service: 'auth' });
const config = loadConfig();

const pool = new Pool({
  connectionString: config.databaseUrl,
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

const repository = new PostgresUserRepository(pool);
const authService = new AuthService({
  repository,
  jwtConfig: config.jwt,
  bcryptRounds: config.bcryptRounds,
});

const app = createApp({
  authService,
  jwtConfig: config.jwt,
  logger,
});

const server = app.listen(config.port, () => {
  logger.info('Auth service listening', { port: config.port });
});

function shutdown(signal: string): void {
  logger.info('Shutting down auth service', { signal });
  server.close((closeErr) => {
    void (async () => {
      try {
        await pool.end();
      } catch (poolErr) {
        logger.error('Error closing PostgreSQL pool', {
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
