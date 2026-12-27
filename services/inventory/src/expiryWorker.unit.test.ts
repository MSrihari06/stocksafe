import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ReservationExpiryWorker, type ExpiryStore } from './expiryWorker.js';

interface SimReservation {
  orderId: string;
  productId: string;
  quantity: number;
  status: 'ACTIVE' | 'CONSUMED' | 'EXPIRED';
  expiresAtMs: number;
}

class SimulatedInventoryWorld implements ExpiryStore {
  public readonly reservations = new Map<string, SimReservation>();
  public readonly stock = new Map<
    string,
    { total: number; available: number; reserved: number; sold: number }
  >();
  public readonly emittedReleased: string[] = [];
  public crashAfter = Number.POSITIVE_INFINITY;
  private processedSinceBoot = 0;
  private lockTail: Promise<void> = Promise.resolve();

  private async withLock<T>(fn: () => T): Promise<T> {
    let release!: () => void;
    const prev = this.lockTail;
    this.lockTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      await Promise.resolve();
      return fn();
    } finally {
      release();
    }
  }

  public seed(orderId: string, productId: string, quantity: number, expiresAtMs: number) {
    this.reservations.set(orderId, { orderId, productId, quantity, status: 'ACTIVE', expiresAtMs });
    const current = this.stock.get(productId) ?? { total: 0, available: 0, reserved: 0, sold: 0 };
    this.stock.set(productId, {
      ...current,
      total: current.total + quantity,
      reserved: current.reserved + quantity,
    });
  }

  public resetCrashBudget(limit: number) {
    this.crashAfter = limit;
    this.processedSinceBoot = 0;
  }

  public async expireNextOrder(): Promise<string | null> {
    return this.withLock(() => {
      const now = Date.now();
      const due = Array.from(this.reservations.values()).find(
        (r) => r.status === 'ACTIVE' && r.expiresAtMs <= now,
      );
      if (!due) return null;

      if (this.processedSinceBoot >= this.crashAfter) {
        // Simulates crash before commit: row stays ACTIVE, stock untouched.
        throw new Error('simulated worker crash mid-batch');
      }

      const s = this.stock.get(due.productId);
      if (!s || s.reserved < due.quantity) {
        throw new Error('stock invariant violated');
      }
      due.status = 'EXPIRED';
      s.reserved -= due.quantity;
      s.available += due.quantity;
      this.emittedReleased.push(due.orderId);
      this.processedSinceBoot += 1;
      return due.orderId;
    });
  }

  public async confirmOrderPayment(orderId: string): Promise<boolean> {
    return this.withLock(() => {
      const r = this.reservations.get(orderId);
      if (!r || r.status !== 'ACTIVE') {
        return false;
      }
      const s = this.stock.get(r.productId);
      if (!s || s.reserved < r.quantity) {
        throw new Error('stock invariant violated');
      }
      r.status = 'CONSUMED';
      s.reserved -= r.quantity;
      s.sold += r.quantity;
      return true;
    });
  }
}

describe('ReservationExpiryWorker race safety & crash recovery (Step 5)', () => {
  it('ensures two concurrent workers never release the same stock twice', async () => {
    const world = new SimulatedInventoryWorld();
    const productId = randomUUID();
    const past = Date.now() - 60_000;
    for (let i = 0; i < 10; i += 1) {
      world.seed(randomUUID(), productId, 1, past);
    }

    const w1 = new ReservationExpiryWorker(world, 20);
    const w2 = new ReservationExpiryWorker(world, 20);
    const [r1, r2] = await Promise.all([w1.runOnce(), w2.runOnce()]);

    expect(r1.expiredCount + r2.expiredCount).toBe(10);
    expect(world.emittedReleased).toHaveLength(10);
    expect(new Set(world.emittedReleased).size).toBe(10);
    expect(world.stock.get(productId)).toEqual({ total: 10, available: 10, reserved: 0, sold: 0 });
  });

  it('resolves simultaneous payment and expiry cleanly with zero lost stock', async () => {
    const productId = randomUUID();
    for (let i = 0; i < 50; i += 1) {
      const world = new SimulatedInventoryWorld();
      const orderId = randomUUID();
      world.seed(orderId, productId, 1, Date.now() - 10);

      const worker = new ReservationExpiryWorker(world, 5);
      const [paidWon, expiryResult] = await Promise.all([
        world.confirmOrderPayment(orderId),
        worker.runOnce(),
      ]);

      const stock = world.stock.get(productId);
      expect(stock).toBeDefined();
      if (!stock) continue;
      expect(stock.available + stock.reserved + stock.sold).toBe(1);
      if (paidWon) {
        expect(expiryResult.expiredCount).toBe(0);
        expect(stock).toEqual({ total: 1, available: 0, reserved: 0, sold: 1 });
      } else {
        expect(expiryResult.expiredCount).toBe(1);
        expect(stock).toEqual({ total: 1, available: 1, reserved: 0, sold: 0 });
      }
    }
  });

  it('recovers cleanly after worker crashes halfway through a batch', async () => {
    const world = new SimulatedInventoryWorld();
    const productId = randomUUID();
    const past = Date.now() - 60_000;
    for (let i = 0; i < 5; i += 1) {
      world.seed(randomUUID(), productId, 2, past);
    }

    const worker = new ReservationExpiryWorker(world, 10);
    world.resetCrashBudget(2);
    await expect(worker.runOnce()).rejects.toThrow(/simulated worker crash/);
    expect(world.stock.get(productId)).toEqual({ total: 10, available: 4, reserved: 6, sold: 0 });

    world.resetCrashBudget(100);
    const second = await worker.runOnce();
    expect(second.expiredCount).toBe(3);
    expect(world.stock.get(productId)).toEqual({ total: 10, available: 10, reserved: 0, sold: 0 });
    expect(world.emittedReleased).toHaveLength(5);
  });
});
