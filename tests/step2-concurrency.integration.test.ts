import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runMigrations, signAccessToken, type JwtConfig } from '@stocksafe/common';
import type { Express } from 'express';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp as createInventoryApp } from '../services/inventory/src/app.js';
import { InventoryService } from '../services/inventory/src/inventoryService.js';
import { PostgresInventoryRepository } from '../services/inventory/src/repository.js';
import { createApp as createOrderApp } from '../services/order/src/app.js';
import { HttpInventoryClient } from '../services/order/src/inventoryClient.js';
import { OrderService } from '../services/order/src/orderService.js';
import { PostgresOrderRepository } from '../services/order/src/repository.js';

const silentLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

const jwtConfig: JwtConfig = {
  secret: 'step2-integration-secret-at-least-32-characters-long',
  issuer: 'stocksafe-auth',
  audience: 'stocksafe-api',
  expiresIn: '15m',
};

const INTERNAL_TOKEN = 'step2-internal-service-token-at-least-32-chars-long';

async function listen(app: Express): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  const server = app.listen({ port: 0, host: '127.0.0.1', backlog: 1024 });
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

describe('Step 2 PostgreSQL integration: 500 concurrent buyers for 100 items', () => {
  let pool: Pool;
  let inventoryServer: { url: string; close: () => Promise<void> };
  let orderServer: { url: string; close: () => Promise<void> };
  let adminToken: string;

  beforeAll(async () => {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error(
        'DATABASE_URL is required for Step 2 integration tests. Start PostgreSQL or run in CI.',
      );
    }

    pool = new Pool({ connectionString: databaseUrl, max: 30 });
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    await runMigrations({
      pool,
      schema: 'inventory',
      migrationsDir: path.resolve(currentDir, '../services/inventory/migrations'),
      logger: silentLogger,
    });
    await runMigrations({
      pool,
      schema: 'orders',
      migrationsDir: path.resolve(currentDir, '../services/order/migrations'),
      logger: silentLogger,
    });

    const inventoryRepo = new PostgresInventoryRepository(pool);
    const inventoryService = new InventoryService({
      repository: inventoryRepo,
      reservationTtlSeconds: 600,
    });
    inventoryServer = await listen(
      createInventoryApp({
        inventoryService,
        jwtConfig,
        internalToken: INTERNAL_TOKEN,
        logger: silentLogger,
      }),
    );

    const orderRepo = new PostgresOrderRepository(pool);
    const inventoryClient = new HttpInventoryClient({
      baseUrl: inventoryServer.url,
      internalToken: INTERNAL_TOKEN,
      timeoutMs: 10_000,
    });
    const orderService = new OrderService({
      repository: orderRepo,
      inventoryClient,
      idempotencyTtlSeconds: 86_400,
    });
    orderServer = await listen(
      createOrderApp({
        orderService,
        jwtConfig,
        logger: silentLogger,
      }),
    );

    adminToken = signAccessToken({ userId: randomUUID(), role: 'admin' }, jwtConfig);
  });

  beforeEach(async () => {
    await pool.query(
      'TRUNCATE TABLE orders.idempotency_keys, orders.order_items, orders.orders CASCADE',
    );
    await pool.query(
      'TRUNCATE TABLE inventory.reservations, inventory.stock, inventory.products CASCADE',
    );
  });

  afterAll(async () => {
    if (orderServer) await orderServer.close();
    if (inventoryServer) await inventoryServer.close();
    if (pool) await pool.end();
  });

  it('allows exactly 100 reservations for 500 concurrent buyers, repeatedly', async () => {
    for (let round = 1; round <= 3; round += 1) {
      await pool.query(
        'TRUNCATE TABLE orders.idempotency_keys, orders.order_items, orders.orders CASCADE',
      );
      await pool.query(
        'TRUNCATE TABLE inventory.reservations, inventory.stock, inventory.products CASCADE',
      );

      const productRes = await fetch(`${inventoryServer.url}/products`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          sku: `LIMITED-DROP-${round}`,
          name: `Limited Edition Sneaker Round ${round}`,
          description: 'Flash sale drop',
          priceMinor: 999900,
          currency: 'INR',
          initialStock: 100,
        }),
      });
      expect(productRes.status).toBe(201);
      const { product } = (await productRes.json()) as { product: { id: string } };

      const responses = await Promise.all(
        Array.from({ length: 500 }, (_unused, index) => {
          const buyerToken = signAccessToken({ userId: randomUUID(), role: 'customer' }, jwtConfig);
          return fetch(`${orderServer.url}/orders`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${buyerToken}`,
              'Idempotency-Key': `round-${round}-buyer-${index}`,
            },
            body: JSON.stringify({
              items: [{ productId: product.id, quantity: 1 }],
            }),
          });
        }),
      );

      const statuses = responses.map((res) => res.status);
      expect(statuses.filter((code) => code === 201)).toHaveLength(100);
      expect(statuses.filter((code) => code === 409)).toHaveLength(400);

      const stockRow = await pool.query<{
        total_qty: number;
        available_qty: number;
        reserved_qty: number;
        sold_qty: number;
      }>(
        'SELECT total_qty, available_qty, reserved_qty, sold_qty FROM inventory.stock WHERE product_id = $1',
        [product.id],
      );
      expect(stockRow.rows[0]).toEqual({
        total_qty: 100,
        available_qty: 0,
        reserved_qty: 100,
        sold_qty: 0,
      });

      const activeReservations = await pool.query<{ count: string }>(
        "SELECT COUNT(*)::text AS count FROM inventory.reservations WHERE product_id = $1 AND status = 'ACTIVE'",
        [product.id],
      );
      expect(Number(activeReservations.rows[0]?.count)).toBe(100);
    }
  }, 60_000);

  it('rolls back multi-item reservation atomically when one item is sold out', async () => {
    const createProduct = async (sku: string, initialStock: number): Promise<string> => {
      const res = await fetch(`${inventoryServer.url}/products`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          sku,
          name: sku,
          description: '',
          priceMinor: 1500,
          currency: 'INR',
          initialStock,
        }),
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as { product: { id: string } }).product.id;
    };

    const inStockId = await createProduct('ITEM-IN-STOCK', 5);
    const soldOutId = await createProduct('ITEM-SOLD-OUT', 0);

    const buyerToken = signAccessToken({ userId: randomUUID(), role: 'customer' }, jwtConfig);
    const res = await fetch(`${orderServer.url}/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${buyerToken}`,
        'Idempotency-Key': 'multi-item-rollback-1',
      },
      body: JSON.stringify({
        items: [
          { productId: inStockId, quantity: 2 },
          { productId: soldOutId, quantity: 1 },
        ],
      }),
    });
    expect(res.status).toBe(409);

    const stock = await pool.query<{ available_qty: number; reserved_qty: number }>(
      'SELECT available_qty, reserved_qty FROM inventory.stock WHERE product_id = $1',
      [inStockId],
    );
    expect(stock.rows[0]).toEqual({ available_qty: 5, reserved_qty: 0 });
  });

  it('enforces idempotency replay, mismatched-body error, and customer order isolation', async () => {
    const prodRes = await fetch(`${inventoryServer.url}/products`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        sku: 'IDEMP-SKU',
        name: 'Widget',
        description: '',
        priceMinor: 2500,
        currency: 'INR',
        initialStock: 10,
      }),
    });
    const { product } = (await prodRes.json()) as { product: { id: string } };

    const buyerA = signAccessToken({ userId: randomUUID(), role: 'customer' }, jwtConfig);
    const buyerB = signAccessToken({ userId: randomUUID(), role: 'customer' }, jwtConfig);

    const first = await fetch(`${orderServer.url}/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${buyerA}`,
        'Idempotency-Key': 'same-key-1',
      },
      body: JSON.stringify({ items: [{ productId: product.id, quantity: 2 }] }),
    });
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as { order: { id: string; totalAmountMinor: number } };
    expect(firstBody.order.totalAmountMinor).toBe(5000);

    const replay = await fetch(`${orderServer.url}/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${buyerA}`,
        'Idempotency-Key': 'same-key-1',
      },
      body: JSON.stringify({ items: [{ productId: product.id, quantity: 2 }] }),
    });
    expect(replay.status).toBe(201);
    expect(replay.headers.get('idempotency-replayed')).toBe('true');
    const replayBody = (await replay.json()) as { order: { id: string } };
    expect(replayBody.order.id).toBe(firstBody.order.id);

    const stock = await pool.query<{ available_qty: number; reserved_qty: number }>(
      'SELECT available_qty, reserved_qty FROM inventory.stock WHERE product_id = $1',
      [product.id],
    );
    expect(stock.rows[0]).toEqual({ available_qty: 8, reserved_qty: 2 });

    const mismatch = await fetch(`${orderServer.url}/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${buyerA}`,
        'Idempotency-Key': 'same-key-1',
      },
      body: JSON.stringify({ items: [{ productId: product.id, quantity: 3 }] }),
    });
    expect(mismatch.status).toBe(422);

    const crossRead = await fetch(`${orderServer.url}/orders/${firstBody.order.id}`, {
      headers: { Authorization: `Bearer ${buyerB}` },
    });
    expect(crossRead.status).toBe(404);
  });
});
