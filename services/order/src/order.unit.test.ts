import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { AppError, signAccessToken, type JwtConfig } from '@stocksafe/common';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from './app.js';
import type { InventoryClient, ReservationResult } from './inventoryClient.js';
import { OrderService } from './orderService.js';
import type {
  ClaimIdempotencyResult,
  IdempotencyRecord,
  OrderItemRecord,
  OrderRecord,
  OrderRepository,
  ReserveOrderTxParams,
} from './repository.js';
import {
  assertValidOrderTransition,
  canTransitionOrderStatus,
  ORDER_STATUSES,
  type OrderStatus,
} from './stateMachine.js';
import { computeOrderRequestHash } from './validation.js';

class InMemoryOrderRepository implements OrderRepository {
  public readonly orders = new Map<string, OrderRecord>();
  public readonly orderItems = new Map<string, OrderItemRecord[]>();
  public readonly keys = new Map<string, IdempotencyRecord>();
  public failNextReserveTx = false;

  private k(userId: string, key: string): string {
    return `${userId}:${key}`;
  }

  public async claimIdempotencyKey(params: {
    readonly id: string;
    readonly userId: string;
    readonly key: string;
    readonly requestHash: string;
    readonly expiresAt: Date;
  }): Promise<ClaimIdempotencyResult> {
    const existing = this.keys.get(this.k(params.userId, params.key));
    if (existing) {
      return { acquired: false, existing };
    }
    this.keys.set(this.k(params.userId, params.key), {
      id: params.id,
      userId: params.userId,
      key: params.key,
      requestHash: params.requestHash,
      orderId: null,
      statusCode: null,
      responseBody: null,
      state: 'IN_PROGRESS',
      createdAt: new Date(),
      expiresAt: params.expiresAt,
    });
    return { acquired: true };
  }

  public async completeIdempotencyKey(params: {
    readonly userId: string;
    readonly key: string;
    readonly orderId: string | null;
    readonly statusCode: number;
    readonly responseBody: Record<string, unknown>;
  }): Promise<void> {
    const existing = this.keys.get(this.k(params.userId, params.key));
    if (!existing) return;
    this.keys.set(this.k(params.userId, params.key), {
      ...existing,
      orderId: params.orderId,
      statusCode: params.statusCode,
      responseBody: params.responseBody,
      state: 'COMPLETED',
    });
  }

  public async deleteIdempotencyKey(params: {
    readonly userId: string;
    readonly key: string;
  }): Promise<void> {
    const existing = this.keys.get(this.k(params.userId, params.key));
    if (existing && existing.state === 'IN_PROGRESS') {
      this.keys.delete(this.k(params.userId, params.key));
    }
  }

  public async createPendingOrder(params: {
    readonly id: string;
    readonly userId: string;
  }): Promise<OrderRecord> {
    const now = new Date();
    const order: OrderRecord = {
      id: params.id,
      userId: params.userId,
      status: 'PENDING',
      totalAmountMinor: 0,
      currency: null,
      reservationExpiresAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.orders.set(order.id, order);
    return order;
  }

  public async markOrderReservedAndCompleteKey(params: ReserveOrderTxParams): Promise<OrderRecord> {
    if (this.failNextReserveTx) {
      this.failNextReserveTx = false;
      throw new Error('simulated DB failure after inventory reservation');
    }
    const existing = this.orders.get(params.orderId);
    if (!existing) {
      throw new AppError(404, 'NOT_FOUND', 'Order not found');
    }
    assertValidOrderTransition(existing.status, 'RESERVED');
    const updated: OrderRecord = {
      ...existing,
      status: 'RESERVED',
      currency: params.currency,
      totalAmountMinor: params.totalAmountMinor,
      reservationExpiresAt: params.reservationExpiresAt,
      updatedAt: new Date(),
    };
    this.orders.set(updated.id, updated);
    this.orderItems.set(updated.id, [...params.items]);
    await this.completeIdempotencyKey({
      userId: params.userId,
      key: params.idempotencyKey,
      orderId: updated.id,
      statusCode: 201,
      responseBody: params.buildResponseBody(updated, params.items),
    });
    return updated;
  }

  public async transitionOrderStatus(params: {
    readonly orderId: string;
    readonly to: OrderStatus;
  }): Promise<OrderRecord> {
    const existing = this.orders.get(params.orderId);
    if (!existing) {
      throw new AppError(404, 'NOT_FOUND', 'Order not found');
    }
    assertValidOrderTransition(existing.status, params.to);
    const updated: OrderRecord = { ...existing, status: params.to, updatedAt: new Date() };
    this.orders.set(updated.id, updated);
    return updated;
  }

  public async listOrdersByUser(params: {
    readonly userId: string;
    readonly page: number;
    readonly limit: number;
  }): Promise<{ items: OrderRecord[]; total: number }> {
    const all = Array.from(this.orders.values())
      .filter((o) => o.userId === params.userId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    const offset = (params.page - 1) * params.limit;
    return { items: all.slice(offset, offset + params.limit), total: all.length };
  }

  public async listAllOrders(params: {
    readonly page: number;
    readonly limit: number;
    readonly search?: string;
    readonly status?: OrderStatus;
  }): Promise<{ items: OrderRecord[]; total: number }> {
    const needle = params.search?.toLowerCase() ?? '';
    const all = Array.from(this.orders.values())
      .filter((o) => (params.status ? o.status === params.status : true))
      .filter((o) =>
        needle
          ? o.id.toLowerCase().includes(needle) || o.userId.toLowerCase().includes(needle)
          : true,
      )
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    const offset = (params.page - 1) * params.limit;
    return { items: all.slice(offset, offset + params.limit), total: all.length };
  }

  public async findOrderByIdForUser(params: {
    readonly orderId: string;
    readonly userId: string;
  }): Promise<{ order: OrderRecord; items: OrderItemRecord[] } | null> {
    const order = this.orders.get(params.orderId);
    if (!order || order.userId !== params.userId) {
      return null;
    }
    return { order, items: this.orderItems.get(order.id) ?? [] };
  }

  public async findOrderByIdInternal(orderId: string): Promise<OrderRecord | null> {
    return this.orders.get(orderId) ?? null;
  }

  public async markOrderPaid(orderId: string) {
    const order = this.orders.get(orderId);
    if (!order) {
      throw new AppError(404, 'NOT_FOUND', 'Order not found');
    }
    if (order.status === 'PAID' || order.status === 'CONFIRMED') {
      return { order, changed: false, requiresRefund: false };
    }
    if (order.status === 'CANCELLED') {
      return { order, changed: false, requiresRefund: true };
    }
    assertValidOrderTransition(order.status, 'PAID');
    const updated: OrderRecord = { ...order, status: 'PAID', updatedAt: new Date() };
    this.orders.set(updated.id, updated);
    return { order: updated, changed: true, requiresRefund: false };
  }
}

const jwtConfig: JwtConfig = {
  secret: 'order-unit-test-secret-at-least-32-characters-long',
  issuer: 'stocksafe-auth',
  audience: 'stocksafe-api',
  expiresIn: '15m',
};
const silentLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };

const PRODUCT_A = '11111111-1111-4111-8111-111111111111';
const PRODUCT_B = '22222222-2222-4222-8222-222222222222';

function makeInventoryClient(
  override?: Partial<Pick<InventoryClient, 'reserveItems' | 'releaseReservation'>>,
): InventoryClient {
  const defaultReserve: InventoryClient['reserveItems'] = async ({
    orderId,
    items,
  }): Promise<ReservationResult> => ({
    orderId,
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    items: items.map((item) => ({
      productId: item.productId,
      productName: item.productId === PRODUCT_A ? 'Sneaker' : 'Cap',
      unitPriceMinor: item.productId === PRODUCT_A ? 5000 : 1500,
      currency: 'INR',
      quantity: item.quantity,
    })),
  });
  const defaultRelease: InventoryClient['releaseReservation'] = async () => undefined;
  return {
    reserveItems: vi.fn(override?.reserveItems ?? defaultReserve),
    releaseReservation: vi.fn(override?.releaseReservation ?? defaultRelease),
  };
}

async function startHarness(inventoryClient = makeInventoryClient()) {
  const repository = new InMemoryOrderRepository();
  const orderService = new OrderService({
    repository,
    inventoryClient,
    idempotencyTtlSeconds: 86_400,
  });
  const app = createApp({ orderService, jwtConfig, logger: silentLogger });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    baseUrl,
    repository,
    inventoryClient,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

describe('Order state machine', () => {
  const validPairs = new Set([
    'PENDING->RESERVED',
    'PENDING->CANCELLED',
    'RESERVED->PAID',
    'RESERVED->CANCELLED',
    'PAID->CONFIRMED',
    'PAID->CANCELLED',
  ]);

  it('allows only valid transitions and rejects every invalid move', () => {
    for (const from of ORDER_STATUSES) {
      for (const to of ORDER_STATUSES) {
        const expected = validPairs.has(`${from}->${to}`);
        expect(canTransitionOrderStatus(from, to), `${from} -> ${to}`).toBe(expected);
        if (!expected) {
          expect(() => assertValidOrderTransition(from, to)).toThrowError(AppError);
        } else {
          expect(() => assertValidOrderTransition(from, to)).not.toThrow();
        }
      }
    }
  });
});

describe('Order request canonical hash', () => {
  it('treats reordered cart items as identical and detects quantity changes', () => {
    const h1 = computeOrderRequestHash({
      items: [
        { productId: PRODUCT_A, quantity: 1 },
        { productId: PRODUCT_B, quantity: 2 },
      ],
    });
    const h2 = computeOrderRequestHash({
      items: [
        { productId: PRODUCT_B, quantity: 2 },
        { productId: PRODUCT_A, quantity: 1 },
      ],
    });
    const h3 = computeOrderRequestHash({
      items: [
        { productId: PRODUCT_A, quantity: 3 },
        { productId: PRODUCT_B, quantity: 2 },
      ],
    });
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
  });
});

describe('Order service HTTP API', () => {
  it('requires Idempotency-Key and rejects client-supplied prices', async () => {
    const h = await startHarness();
    const token = signAccessToken({ userId: randomUUID(), role: 'customer' }, jwtConfig);
    try {
      const noKey = await fetch(`${h.baseUrl}/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ items: [{ productId: PRODUCT_A, quantity: 1 }] }),
      });
      expect(noKey.status).toBe(400);
      expect(((await noKey.json()) as { code: string }).code).toBe('IDEMPOTENCY_KEY_REQUIRED');

      const withPrice = await fetch(`${h.baseUrl}/orders`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'Idempotency-Key': 'cheat-price-1',
        },
        body: JSON.stringify({
          items: [{ productId: PRODUCT_A, quantity: 1 }],
          totalAmountMinor: 1,
        }),
      });
      expect(withPrice.status).toBe(400);
      expect(((await withPrice.json()) as { code: string }).code).toBe('VALIDATION_ERROR');
      expect(h.inventoryClient.reserveItems).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });

  it('computes totals server-side, replays repeated requests, and rejects reused key with different body', async () => {
    const h = await startHarness();
    const userA = randomUUID();
    const userB = randomUUID();
    const tokenA = signAccessToken({ userId: userA, role: 'customer' }, jwtConfig);
    const tokenB = signAccessToken({ userId: userB, role: 'customer' }, jwtConfig);

    try {
      const first = await fetch(`${h.baseUrl}/orders`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenA}`,
          'Idempotency-Key': 'order-attempt-1',
        },
        body: JSON.stringify({
          items: [
            { productId: PRODUCT_A, quantity: 2 },
            { productId: PRODUCT_B, quantity: 1 },
          ],
        }),
      });
      expect(first.status).toBe(201);
      const body1 = (await first.json()) as {
        order: { id: string; status: string; totalAmountMinor: number; currency: string };
      };
      expect(body1.order.status).toBe('RESERVED');
      expect(body1.order.totalAmountMinor).toBe(11500);
      expect(body1.order.currency).toBe('INR');

      const replay = await fetch(`${h.baseUrl}/orders`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenA}`,
          'Idempotency-Key': 'order-attempt-1',
        },
        body: JSON.stringify({
          items: [
            { productId: PRODUCT_B, quantity: 1 },
            { productId: PRODUCT_A, quantity: 2 },
          ],
        }),
      });
      expect(replay.status).toBe(201);
      expect(replay.headers.get('idempotency-replayed')).toBe('true');
      expect(((await replay.json()) as { order: { id: string } }).order.id).toBe(body1.order.id);
      expect(h.inventoryClient.reserveItems).toHaveBeenCalledTimes(1);

      const differentBody = await fetch(`${h.baseUrl}/orders`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenA}`,
          'Idempotency-Key': 'order-attempt-1',
        },
        body: JSON.stringify({ items: [{ productId: PRODUCT_A, quantity: 1 }] }),
      });
      expect(differentBody.status).toBe(422);
      expect(((await differentBody.json()) as { code: string }).code).toBe(
        'IDEMPOTENCY_KEY_REUSED',
      );

      // Different user may use the same Idempotency-Key without collision.
      const userBOrder = await fetch(`${h.baseUrl}/orders`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenB}`,
          'Idempotency-Key': 'order-attempt-1',
        },
        body: JSON.stringify({ items: [{ productId: PRODUCT_A, quantity: 1 }] }),
      });
      expect(userBOrder.status).toBe(201);

      // Customer isolation: User B cannot read User A's order or see it in GET /orders.
      const crossRead = await fetch(`${h.baseUrl}/orders/${body1.order.id}`, {
        headers: { Authorization: `Bearer ${tokenB}` },
      });
      expect(crossRead.status).toBe(404);

      const listB = await fetch(`${h.baseUrl}/orders`, {
        headers: { Authorization: `Bearer ${tokenB}` },
      });
      expect(listB.status).toBe(200);
      const listBBody = (await listB.json()) as { items: Array<{ id: string }> };
      expect(listBBody.items).toHaveLength(1);
      expect(listBBody.items[0]?.id).not.toBe(body1.order.id);
    } finally {
      await h.close();
    }
  });

  it('releases reservation and clears in-progress key when order DB commit fails', async () => {
    const h = await startHarness();
    h.repository.failNextReserveTx = true;
    const token = signAccessToken({ userId: randomUUID(), role: 'customer' }, jwtConfig);
    try {
      const failRes = await fetch(`${h.baseUrl}/orders`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'Idempotency-Key': 'transient-db-err-1',
        },
        body: JSON.stringify({ items: [{ productId: PRODUCT_A, quantity: 1 }] }),
      });
      expect(failRes.status).toBe(500);
      expect(h.inventoryClient.releaseReservation).toHaveBeenCalledTimes(1);

      // Retry with the same key succeeds after transient failure is cleared.
      const retryRes = await fetch(`${h.baseUrl}/orders`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'Idempotency-Key': 'transient-db-err-1',
        },
        body: JSON.stringify({ items: [{ productId: PRODUCT_A, quantity: 1 }] }),
      });
      expect(retryRes.status).toBe(201);
    } finally {
      await h.close();
    }
  });

  it('releases reservation when returned items mix currencies', async () => {
    const mixedClient = makeInventoryClient({
      reserveItems: vi.fn(async ({ orderId }): Promise<ReservationResult> => ({
        orderId,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        items: [
          {
            productId: PRODUCT_A,
            productName: 'A',
            unitPriceMinor: 1000,
            currency: 'INR',
            quantity: 1,
          },
          {
            productId: PRODUCT_B,
            productName: 'B',
            unitPriceMinor: 1000,
            currency: 'USD',
            quantity: 1,
          },
        ],
      })),
    });
    const h = await startHarness(mixedClient);
    const token = signAccessToken({ userId: randomUUID(), role: 'customer' }, jwtConfig);
    try {
      const res = await fetch(`${h.baseUrl}/orders`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'Idempotency-Key': 'mixed-currency-1',
        },
        body: JSON.stringify({
          items: [
            { productId: PRODUCT_A, quantity: 1 },
            { productId: PRODUCT_B, quantity: 1 },
          ],
        }),
      });
      expect(res.status).toBe(400);
      expect(h.inventoryClient.releaseReservation).toHaveBeenCalledTimes(1);
    } finally {
      await h.close();
    }
  });

  it('returns cached 409 on replay when inventory reports insufficient stock', async () => {
    const soldOutClient = makeInventoryClient({
      reserveItems: vi.fn(async () => {
        throw new AppError(409, 'INSUFFICIENT_STOCK', 'Out of stock');
      }),
    });
    const h = await startHarness(soldOutClient);
    const token = signAccessToken({ userId: randomUUID(), role: 'customer' }, jwtConfig);
    try {
      const first = await fetch(`${h.baseUrl}/orders`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'Idempotency-Key': 'sold-out-1',
        },
        body: JSON.stringify({ items: [{ productId: PRODUCT_A, quantity: 1 }] }),
      });
      expect(first.status).toBe(409);

      const second = await fetch(`${h.baseUrl}/orders`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'Idempotency-Key': 'sold-out-1',
        },
        body: JSON.stringify({ items: [{ productId: PRODUCT_A, quantity: 1 }] }),
      });
      expect(second.status).toBe(409);
      expect(second.headers.get('idempotency-replayed')).toBe('true');
      expect(h.inventoryClient.reserveItems).toHaveBeenCalledTimes(1);
    } finally {
      await h.close();
    }
  });

  it('enforces admin role on /admin/orders and /admin/notifications routes', async () => {
    const h = await startHarness();
    const customerToken = signAccessToken({ userId: randomUUID(), role: 'customer' }, jwtConfig);
    const adminToken = signAccessToken({ userId: randomUUID(), role: 'admin' }, jwtConfig);
    try {
      expect(
        (
          await fetch(`${h.baseUrl}/admin/orders`, {
            headers: { Authorization: `Bearer ${customerToken}` },
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await fetch(`${h.baseUrl}/admin/notifications/failed`, {
            headers: { Authorization: `Bearer ${customerToken}` },
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await fetch(`${h.baseUrl}/admin/notifications/del_1/replay`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${customerToken}` },
          })
        ).status,
      ).toBe(403);

      expect(
        (
          await fetch(`${h.baseUrl}/admin/orders`, {
            headers: { Authorization: `Bearer ${adminToken}` },
          })
        ).status,
      ).toBe(200);
    } finally {
      await h.close();
    }
  });
});
