import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runMigrations } from '@stocksafe/common';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { AuthService } from '../src/authService.js';
import { loadConfig } from '../src/config.js';
import { PostgresUserRepository } from '../src/repository.js';

const silentLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

describe('Auth service PostgreSQL integration', () => {
  let pool: Pool;
  let baseUrl: string;
  let closeServer: () => Promise<void>;

  beforeAll(async () => {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error(
        'DATABASE_URL is required for integration tests. Start PostgreSQL or run inside GitHub Actions CI.',
      );
    }

    const config = loadConfig({
      ...process.env,
      DATABASE_URL: databaseUrl,
      JWT_SECRET: process.env.JWT_SECRET ?? 'integration-test-secret-at-least-32-chars-long',
      BCRYPT_ROUNDS: process.env.BCRYPT_ROUNDS ?? '4',
    });

    pool = new Pool({ connectionString: config.databaseUrl });
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const migrationsDir = path.resolve(currentDir, '../migrations');

    // Run twice to prove idempotency.
    await runMigrations({ pool, schema: 'auth', migrationsDir, logger: silentLogger });
    const secondRun = await runMigrations({
      pool,
      schema: 'auth',
      migrationsDir,
      logger: silentLogger,
    });
    expect(secondRun).toEqual([]);

    const repository = new PostgresUserRepository(pool);
    const authService = new AuthService({
      repository,
      jwtConfig: config.jwt,
      bcryptRounds: config.bcryptRounds,
    });
    const app = createApp({ authService, jwtConfig: config.jwt, logger: silentLogger });
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    closeServer = () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE TABLE auth.users');
  });

  afterAll(async () => {
    if (closeServer) {
      await closeServer();
    }
    if (pool) {
      await pool.end();
    }
  });

  it('persists hashed passwords and enforces unique email under concurrent signups', async () => {
    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        fetch(`${baseUrl}/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: 'Race@Example.com',
            password: 'Str0ng!Password',
          }),
        }),
      ),
    );

    const statuses = responses.map((res) => res.status);
    expect(statuses.filter((status) => status === 201)).toHaveLength(1);
    expect(statuses.filter((status) => status === 409)).toHaveLength(9);

    const dbRows = await pool.query<{ email: string; role: string; password_hash: string }>(
      'SELECT email, role, password_hash FROM auth.users',
    );
    expect(dbRows.rows).toHaveLength(1);
    expect(dbRows.rows[0]?.email).toBe('race@example.com');
    expect(dbRows.rows[0]?.role).toBe('customer');
    expect(dbRows.rows[0]?.password_hash).not.toBe('Str0ng!Password');
  });

  it('enforces database CHECK constraints on role and lowercase email', async () => {
    await expect(
      pool.query(
        'INSERT INTO auth.users (id, email, password_hash, role) VALUES ($1, $2, $3, $4)',
        [randomUUID(), 'Upper@Example.com', 'hash', 'customer'],
      ),
    ).rejects.toThrow();

    await expect(
      pool.query(
        'INSERT INTO auth.users (id, email, password_hash, role) VALUES ($1, $2, $3, $4)',
        [randomUUID(), 'badrole@example.com', 'hash', 'superadmin'],
      ),
    ).rejects.toThrow();
  });

  it('logs in and reads GET /me against PostgreSQL', async () => {
    const reg = await fetch(`${baseUrl}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'pg@example.com', password: 'Str0ng!Password' }),
    });
    expect(reg.status).toBe(201);

    const login = await fetch(`${baseUrl}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'pg@example.com', password: 'Str0ng!Password' }),
    });
    expect(login.status).toBe(200);
    const loginBody = (await login.json()) as { accessToken: string };

    const me = await fetch(`${baseUrl}/me`, {
      headers: { Authorization: `Bearer ${loginBody.accessToken}` },
    });
    expect(me.status).toBe(200);
    const meBody = (await me.json()) as { user: { email: string; role: string } };
    expect(meBody.user.email).toBe('pg@example.com');
    expect(meBody.user.role).toBe('customer');
  });
});
