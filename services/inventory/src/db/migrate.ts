import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger, runMigrations } from '@stocksafe/common';
import { Pool } from 'pg';

const logger = createLogger({ service: 'inventory-migrate' });

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL environment variable is required');
  }

  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const migrationsDir = path.resolve(currentDir, '../../migrations');
  const pool = new Pool({ connectionString: databaseUrl });

  try {
    const applied = await runMigrations({
      pool,
      schema: 'inventory',
      migrationsDir,
      logger,
    });
    logger.info('Inventory migrations complete', { appliedCount: applied.length });
  } finally {
    await pool.end();
  }
}

main().catch((err: unknown) => {
  logger.error('Inventory migration failed', {
    errorMessage: err instanceof Error ? err.message : String(err),
  });
  process.exitCode = 1;
});
