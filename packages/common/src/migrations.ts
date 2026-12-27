import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Pool } from 'pg';
import type { Logger } from './logger.js';

const SCHEMA_NAME_PATTERN = /^[a-z_][a-z0-9_]*$/;

export interface RunMigrationsOptions {
  readonly pool: Pool;
  readonly schema: string;
  readonly migrationsDir: string;
  readonly logger: Logger;
}

export async function runMigrations(options: RunMigrationsOptions): Promise<string[]> {
  if (!SCHEMA_NAME_PATTERN.test(options.schema)) {
    throw new Error(`Invalid PostgreSQL schema name: ${options.schema}`);
  }

  const entries = await readdir(options.migrationsDir);
  const files = entries.filter((name) => name.endsWith('.sql')).sort();
  const applied: string[] = [];

  const client = await options.pool.connect();
  try {
    // Serialize concurrent migration runs per schema via a transaction-scoped advisory lock.
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
      `stocksafe_migrate:${options.schema}`,
    ]);
    await client.query(`CREATE SCHEMA IF NOT EXISTS "${options.schema}"`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS "${options.schema}".schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    const existing = await client.query<{ filename: string }>(
      `SELECT filename FROM "${options.schema}".schema_migrations`,
    );
    const alreadyApplied = new Set(existing.rows.map((row) => row.filename));

    for (const file of files) {
      if (alreadyApplied.has(file)) {
        continue;
      }
      const sql = await readFile(path.join(options.migrationsDir, file), 'utf8');
      await client.query(`SET LOCAL search_path TO "${options.schema}"`);
      await client.query(sql);
      await client.query(
        `INSERT INTO "${options.schema}".schema_migrations (filename) VALUES ($1)`,
        [file],
      );
      applied.push(file);
      options.logger.info('Applied database migration', { schema: options.schema, file });
    }

    await client.query('COMMIT');
    return applied;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
