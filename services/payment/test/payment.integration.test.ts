import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runMigrations, signAccessToken, type JwtConfig } from '@stocksafe/common';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { PaymentService } from '../src/paymentService.js';
import { PostgresPaymentRepository } from '../src/repository.js';
import { computeRazorpaySignature } from '../src/signature.js';

const silentLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const jwtConfig: JwtConfig = {
  secret: 'payment-integration-secret-at-least-32-chars-long',
  issuer: 'stocksafe-auth',
  audience: 'stocksafe-api',
  expiresIn: '15m',
};
const WEBHOOK_SECRET = 'whsec_pg_integration_secret';

describe('Payment service PostgreSQL integration', () => {
  let pool: Pool;
  let baseUrl: string;
  let closeServer: () => Promise<void>;
  const markOrderPaid = vi.fn();
  const orderId = randomUUID();
  const userId = randomUUID();

  beforeAll(async () => {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error('DATABASE_URL is required for payment integration tests.');
    }

    pool = new Pool({ connectionString: databaseUrl });
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    await runMigrations({
      pool,
      schema: 'payments',
      migrationsDir: path.resolve(currentDir, '../migrations'),
      logger: silentLogger,
    });

    const repository = new PostgresPaymentRepository(pool);
    const paymentService = new PaymentService({
      repository,
      orderClient: {
        getOrder: async () => ({
          id: orderId,
          userId,
          status: 'RESERVED',
          totalAmountMinor: 99900,
          currency: 'INR',
          reservationExpiresAt: new Date(Date.now() + 600_000).toISOString(),
        }),
        markOrderPaid,
      },
      razorpayClient: {
        createOrder: async (params) => ({
          id: `order_pg_${randomUUID().slice(0, 8)}`,
          amountMinor: params.amountMinor,
          currency: params.currency,
        }),
        createRefund: async (params) => ({
          id: `rfnd_pg_${randomUUID().slice(0, 8)}`,
          amountMinor: params.amountMinor,
          status: 'processed',
        }),
      },
      razorpayKeyId: 'rzp_test_pg',
      webhookSecret: WEBHOOK_SECRET,
    });

    const app = createApp({ paymentService, jwtConfig, logger: silentLogger });
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    closeServer = () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
  });

  beforeEach(async () => {
    markOrderPaid.mockReset();
    markOrderPaid.mockResolvedValue({
      order: {
        id: orderId,
        userId,
        status: 'PAID',
        totalAmountMinor: 99900,
        currency: 'INR',
        reservationExpiresAt: new Date(Date.now() + 600_000).toISOString(),
      },
      changed: true,
      requiresRefund: false,
    });
    await pool.query('TRUNCATE TABLE payments.processed_events, payments.payments CASCADE');
  });

  afterAll(async () => {
    if (closeServer) await closeServer();
    if (pool) await pool.end();
  });

  it('replays a webhook 5 times atomically against PostgreSQL without double-marking', async () => {
    const token = signAccessToken({ userId, role: 'customer' }, jwtConfig);
    const payRes = await fetch(`${baseUrl}/payments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ orderId }),
    });
    expect(payRes.status).toBe(201);
    const { gateway } = (await payRes.json()) as { gateway: { orderId: string } };

    const raw = Buffer.from(
      JSON.stringify({
        event: 'payment.captured',
        payload: {
          payment: {
            entity: {
              id: 'pay_pg_1',
              order_id: gateway.orderId,
              amount: 99900,
              currency: 'INR',
            },
          },
        },
      }),
    );
    const sig = computeRazorpaySignature(raw, WEBHOOK_SECRET);

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        fetch(`${baseUrl}/webhooks/gateway`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Razorpay-Signature': sig,
            'x-razorpay-event-id': 'evt_pg_concurrent_5x',
          },
          body: raw,
        }).then((r) => r.json() as Promise<{ status: string }>),
      ),
    );

    expect(results.filter((r) => r.status === 'captured')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'already_processed')).toHaveLength(4);
    expect(markOrderPaid).toHaveBeenCalledTimes(1);
  });
});
