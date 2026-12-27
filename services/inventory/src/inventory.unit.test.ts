import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { AppError, signAccessToken, type JwtConfig } from '@stocksafe/common';
import { describe, expect, it } from 'vitest';
import { createApp } from './app.js';
import { InventoryService } from './inventoryService.js';
import type {
  CreateProductParams,
  InventoryRepository,
  ListProductsParams,
  ProductWithStock,
  ReservationItemResult,
  ReserveItemsParams,
  UpdateProductParams,
} from './repository.js';

// Unit-test double that simulates PostgreSQL transaction isolation + atomic conditional UPDATE.
// Real PostgreSQL row locking & CHECK constraints are verified in tests/step2-concurrency.integration.test.ts.
class AtomicInMemoryInventoryRepository implements InventoryRepository {
  private readonly products = new Map<string, ProductWithStock>();
  private readonly reservationsByOrder = new Map<
    string,
    {
      status: 'ACTIVE' | 'CONSUMED' | 'RELEASED' | 'EXPIRED';
      items: ReservationItemResult[];
      expiresAt: Date;
    }
  >();
  private txTail: Promise<void> = Promise.resolve();

  private async runInTx<T>(fn: () => T): Promise<T> {
    let releaseLock!: () => void;
    const prev = this.txTail;
    this.txTail = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    await prev;
    try {
      // Yield once to emulate async I/O inside a DB transaction under 500 concurrent requests.
      await Promise.resolve();
      return fn();
    } finally {
      releaseLock();
    }
  }

  public async createProduct(params: CreateProductParams): Promise<ProductWithStock> {
    return this.runInTx(() => {
      for (const existing of this.products.values()) {
        if (existing.sku === params.sku) {
          throw new AppError(409, 'PRODUCT_SKU_EXISTS', 'A product with this SKU already exists');
        }
      }
      const now = new Date();
      const product: ProductWithStock = {
        id: params.id,
        sku: params.sku,
        name: params.name,
        description: params.description,
        priceMinor: params.priceMinor,
        currency: params.currency,
        active: true,
        totalQty: params.initialStock,
        availableQty: params.initialStock,
        reservedQty: 0,
        soldQty: 0,
        createdAt: now,
        updatedAt: now,
      };
      this.products.set(product.id, product);
      return { ...product };
    });
  }

  public async updateProduct(params: UpdateProductParams): Promise<ProductWithStock> {
    return this.runInTx(() => {
      const current = this.products.get(params.id);
      if (!current) {
        throw new AppError(404, 'NOT_FOUND', 'Product not found');
      }
      const delta = params.stockDelta ?? 0;
      const nextTotal = current.totalQty + delta;
      const nextAvailable = current.availableQty + delta;
      if (nextTotal < current.reservedQty + current.soldQty || nextAvailable < 0) {
        throw new AppError(
          409,
          'INSUFFICIENT_STOCK',
          'Stock adjustment would drop total quantity below reserved and sold units',
        );
      }
      const updated: ProductWithStock = {
        ...current,
        ...(params.name !== undefined ? { name: params.name } : {}),
        ...(params.description !== undefined ? { description: params.description } : {}),
        ...(params.priceMinor !== undefined ? { priceMinor: params.priceMinor } : {}),
        ...(params.active !== undefined ? { active: params.active } : {}),
        totalQty: nextTotal,
        availableQty: nextAvailable,
        updatedAt: new Date(),
      };
      this.products.set(updated.id, updated);
      return { ...updated };
    });
  }

  public async listProducts(params: ListProductsParams): Promise<{
    items: ProductWithStock[];
    total: number;
  }> {
    const needle = params.search?.toLowerCase() ?? '';
    const all = Array.from(this.products.values())
      .filter((p) => (params.includeInactive ? true : p.active))
      .filter((p) =>
        needle
          ? p.name.toLowerCase().includes(needle) || p.sku.toLowerCase().includes(needle)
          : true,
      )
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    const offset = (params.page - 1) * params.limit;
    return {
      items: all.slice(offset, offset + params.limit).map((p) => ({ ...p })),
      total: all.length,
    };
  }

  public async findProductById(id: string): Promise<ProductWithStock | null> {
    const found = this.products.get(id);
    return found ? { ...found } : null;
  }

  public async reserveItems(params: ReserveItemsParams): Promise<{
    orderId: string;
    expiresAt: Date;
    items: ReservationItemResult[];
  }> {
    return this.runInTx(() => {
      const existing = this.reservationsByOrder.get(params.orderId);
      if (existing) {
        return {
          orderId: params.orderId,
          expiresAt: existing.expiresAt,
          items: existing.items,
        };
      }

      // Enforce global lock order across multi-item reservations.
      const sorted = [...params.items].sort((a, b) => a.productId.localeCompare(b.productId));
      const snapshots = new Map<string, ProductWithStock>();
      for (const [id, prod] of this.products.entries()) {
        snapshots.set(id, { ...prod });
      }

      const reservedItems: ReservationItemResult[] = [];
      for (const item of sorted) {
        const prod = snapshots.get(item.productId);
        if (!prod || !prod.active) {
          throw new AppError(404, 'NOT_FOUND', `Active product not found: ${item.productId}`);
        }
        if (prod.availableQty < item.quantity) {
          // Throwing skips commit (emulates ROLLBACK of earlier items).
          throw new AppError(
            409,
            'INSUFFICIENT_STOCK',
            `Insufficient stock for product ${prod.sku}`,
          );
        }
        snapshots.set(item.productId, {
          ...prod,
          availableQty: prod.availableQty - item.quantity,
          reservedQty: prod.reservedQty + item.quantity,
          updatedAt: new Date(),
        });
        reservedItems.push({
          productId: prod.id,
          productName: prod.name,
          unitPriceMinor: prod.priceMinor,
          currency: prod.currency,
          quantity: item.quantity,
        });
      }

      for (const [id, updated] of snapshots.entries()) {
        this.products.set(id, updated);
      }
      this.reservationsByOrder.set(params.orderId, {
        status: 'ACTIVE',
        items: reservedItems,
        expiresAt: params.expiresAt,
      });

      return {
        orderId: params.orderId,
        expiresAt: params.expiresAt,
        items: reservedItems,
      };
    });
  }

  public async releaseReservation(orderId: string): Promise<number> {
    return this.runInTx(() => {
      const entry = this.reservationsByOrder.get(orderId);
      if (!entry || entry.status !== 'ACTIVE') {
        return 0;
      }
      const snapshots = new Map<string, ProductWithStock>();
      for (const item of entry.items) {
        const prod = snapshots.get(item.productId) ?? this.products.get(item.productId);
        if (prod && prod.reservedQty >= item.quantity) {
          snapshots.set(item.productId, {
            ...prod,
            reservedQty: prod.reservedQty - item.quantity,
            availableQty: prod.availableQty + item.quantity,
            updatedAt: new Date(),
          });
        }
      }
      for (const [id, updated] of snapshots.entries()) {
        this.products.set(id, updated);
      }
      entry.status = 'RELEASED';
      return entry.items.length;
    });
  }
}

const jwtConfig: JwtConfig = {
  secret: 'inventory-unit-secret-key-at-least-32-characters',
  issuer: 'stocksafe-auth',
  audience: 'stocksafe-api',
  expiresIn: '15m',
};
const INTERNAL_TOKEN = 'internal-test-token-at-least-32-characters';
const silentLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };

async function startHarness() {
  const repository = new AtomicInMemoryInventoryRepository();
  const inventoryService = new InventoryService({ repository, reservationTtlSeconds: 600 });
  const app = createApp({
    inventoryService,
    jwtConfig,
    internalToken: INTERNAL_TOKEN,
    logger: silentLogger,
  });
  const server = app.listen({ port: 0, host: '127.0.0.1', backlog: 1024 });
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    baseUrl,
    repository,
    inventoryService,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

describe('Inventory service concurrency and rules', () => {
  it('allows exactly 100 reservations out of 500 concurrent buyers, repeatedly', async () => {
    const h = await startHarness();
    const adminToken = signAccessToken({ userId: randomUUID(), role: 'admin' }, jwtConfig);
    try {
      for (let round = 1; round <= 3; round += 1) {
        const createRes = await fetch(`${h.baseUrl}/products`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${adminToken}`,
          },
          body: JSON.stringify({
            sku: `DROP-${round}`,
            name: `Limited Drop ${round}`,
            description: 'Flash sale',
            priceMinor: 4999,
            currency: 'INR',
            initialStock: 100,
          }),
        });
        expect(createRes.status).toBe(201);
        const { product } = (await createRes.json()) as { product: { id: string } };

        // Fire all 500 reservations simultaneously in-process to avoid OS loopback
        // TCP SYN-backlog caps on Windows while keeping true 500-way concurrency.
        // Full HTTP + PostgreSQL row-lock verification lives in tests/step2-concurrency.integration.test.ts.
        const results = await Promise.allSettled(
          Array.from({ length: 500 }, () =>
            h.inventoryService.reserveItems({
              orderId: randomUUID(),
              items: [{ productId: product.id, quantity: 1 }],
            }),
          ),
        );

        const fulfilled = results.filter((r) => r.status === 'fulfilled');
        const rejected = results.filter((r) => r.status === 'rejected');
        expect(fulfilled).toHaveLength(100);
        expect(rejected).toHaveLength(400);
        for (const failure of rejected) {
          expect(failure.reason).toBeInstanceOf(AppError);
          expect((failure.reason as AppError).code).toBe('INSUFFICIENT_STOCK');
        }

        const finalProd = await h.repository.findProductById(product.id);
        expect(finalProd?.availableQty).toBe(0);
        expect(finalProd?.reservedQty).toBe(100);
        expect(finalProd?.totalQty).toBe(100);

        // Verify the HTTP route also rejects subsequent buyers with 409 INSUFFICIENT_STOCK.
        const soldOutHttp = await fetch(`${h.baseUrl}/internal/reservations`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Internal-Token': INTERNAL_TOKEN,
          },
          body: JSON.stringify({
            orderId: randomUUID(),
            items: [{ productId: product.id, quantity: 1 }],
          }),
        });
        expect(soldOutHttp.status).toBe(409);
        expect(((await soldOutHttp.json()) as { code: string }).code).toBe('INSUFFICIENT_STOCK');
      }
    } finally {
      await h.close();
    }
  });

  it('proves naive read-then-write oversells under 500 concurrent buyers (regression motivation)', async () => {
    let available = 100;
    let succeeded = 0;
    const naiveReserve = async (): Promise<void> => {
      const snapshot = available; // Read outside atomic conditional update
      await Promise.resolve(); // Simulated async gap
      if (snapshot >= 1) {
        available -= 1;
        succeeded += 1;
      }
    };

    await Promise.all(Array.from({ length: 500 }, () => naiveReserve()));
    expect(succeeded).toBeGreaterThan(100);
    expect(available).toBeLessThan(0);
  });

  it('rolls back multi-item reservation when one item is sold out', async () => {
    const h = await startHarness();
    const adminToken = signAccessToken({ userId: randomUUID(), role: 'admin' }, jwtConfig);
    try {
      const a = await h.inventoryService.createProduct({
        sku: 'MULTI-A',
        name: 'Item A',
        description: '',
        priceMinor: 1000,
        currency: 'INR',
        initialStock: 5,
      });
      const b = await h.inventoryService.createProduct({
        sku: 'MULTI-B',
        name: 'Item B',
        description: '',
        priceMinor: 2000,
        currency: 'INR',
        initialStock: 0,
      });

      const res = await fetch(`${h.baseUrl}/internal/reservations`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Token': INTERNAL_TOKEN,
        },
        body: JSON.stringify({
          orderId: randomUUID(),
          items: [
            { productId: a.id, quantity: 2 },
            { productId: b.id, quantity: 1 },
          ],
        }),
      });
      expect(res.status).toBe(409);

      const afterA = await h.repository.findProductById(a.id);
      expect(afterA?.availableQty).toBe(5);
      expect(afterA?.reservedQty).toBe(0);

      // Confirm admin endpoint enforces admin role.
      const customerToken = signAccessToken({ userId: randomUUID(), role: 'customer' }, jwtConfig);
      const denied = await fetch(`${h.baseUrl}/products`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${customerToken}`,
        },
        body: JSON.stringify({
          sku: 'NOPE',
          name: 'Denied',
          description: '',
          priceMinor: 100,
          currency: 'INR',
          initialStock: 1,
        }),
      });
      expect(denied.status).toBe(403);
      expect(adminToken.length).toBeGreaterThan(0);
    } finally {
      await h.close();
    }
  });

  it('supports pagination, PATCH updates, idempotent reserve retry, and idempotent release', async () => {
    const h = await startHarness();
    const adminToken = signAccessToken({ userId: randomUUID(), role: 'admin' }, jwtConfig);
    try {
      const p1 = await h.inventoryService.createProduct({
        sku: 'PAG-1',
        name: 'One',
        description: '',
        priceMinor: 500,
        currency: 'USD',
        initialStock: 3,
      });
      await h.inventoryService.createProduct({
        sku: 'PAG-2',
        name: 'Two',
        description: '',
        priceMinor: 700,
        currency: 'USD',
        initialStock: 4,
      });

      const listRes = await fetch(`${h.baseUrl}/products?page=1&limit=1`);
      expect(listRes.status).toBe(200);
      const page1 = (await listRes.json()) as {
        items: Array<{ sku: string }>;
        total: number;
        totalPages: number;
      };
      expect(page1.items).toHaveLength(1);
      expect(page1.total).toBe(2);
      expect(page1.totalPages).toBe(2);

      const orderId = randomUUID();
      const firstReserve = await h.inventoryService.reserveItems({
        orderId,
        items: [{ productId: p1.id, quantity: 2 }],
      });
      const retryReserve = await h.inventoryService.reserveItems({
        orderId,
        items: [{ productId: p1.id, quantity: 2 }],
      });
      expect(retryReserve.expiresAt).toBe(firstReserve.expiresAt);
      expect((await h.repository.findProductById(p1.id))?.availableQty).toBe(1);

      const firstRelease = await h.inventoryService.releaseReservation(orderId);
      const secondRelease = await h.inventoryService.releaseReservation(orderId);
      expect(firstRelease).toBe(1);
      expect(secondRelease).toBe(0);
      expect((await h.repository.findProductById(p1.id))?.availableQty).toBe(3);

      const patchRes = await fetch(`${h.baseUrl}/products/${p1.id}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ priceMinor: 650, stockDelta: 2 }),
      });
      expect(patchRes.status).toBe(200);
      const patched = (await patchRes.json()) as {
        product: { priceMinor: number; availableQty: number };
      };
      expect(patched.product.priceMinor).toBe(650);
      expect(patched.product.availableQty).toBe(5);

      // Internal route rejects missing token.
      const unauthInternal = await fetch(`${h.baseUrl}/internal/reservations/${orderId}/release`, {
        method: 'POST',
      });
      expect(unauthInternal.status).toBe(401);

      // Admin list route enforces admin role on server and supports search.
      const customerToken = signAccessToken({ userId: randomUUID(), role: 'customer' }, jwtConfig);
      const deniedAdminList = await fetch(`${h.baseUrl}/admin/products`, {
        headers: { Authorization: `Bearer ${customerToken}` },
      });
      expect(deniedAdminList.status).toBe(403);

      const adminSearch = await fetch(`${h.baseUrl}/admin/products?search=PAG-2`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(adminSearch.status).toBe(200);
      const searchBody = (await adminSearch.json()) as { items: Array<{ sku: string }> };
      expect(searchBody.items.map((i) => i.sku)).toEqual(['PAG-2']);
    } finally {
      await h.close();
    }
  });
});
