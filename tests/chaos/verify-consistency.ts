import { pathToFileURL } from 'node:url';
import { Pool } from 'pg';

export interface StockSnapshotRow {
  readonly productId: string;
  readonly totalQty: number;
  readonly availableQty: number;
  readonly reservedQty: number;
  readonly soldQty: number;
  readonly activeReservationsQty: number;
}

export interface ConsistencySnapshot {
  readonly stockRows: readonly StockSnapshotRow[];
  readonly duplicatePaymentOrders: readonly string[];
  readonly duplicateProviderPaymentIds: readonly string[];
  readonly capturedOnCancelledOrders: readonly string[];
  readonly paidWithoutCapturedPayment: readonly string[];
  readonly stuckExpiredOrders: readonly string[];
  readonly stuckOutboxRows: number;
}

export interface ConsistencyReport {
  readonly ok: boolean;
  readonly violations: string[];
}

export function evaluateConsistency(snapshot: ConsistencySnapshot): ConsistencyReport {
  const violations: string[] = [];

  for (const row of snapshot.stockRows) {
    if (row.availableQty < 0 || row.reservedQty < 0 || row.soldQty < 0 || row.totalQty < 0) {
      violations.push(`NEGATIVE_STOCK: product ${row.productId}`);
    }
    if (row.availableQty + row.reservedQty + row.soldQty !== row.totalQty) {
      violations.push(`STOCK_BALANCE_MISMATCH: product ${row.productId}`);
    }
    if (row.activeReservationsQty !== row.reservedQty) {
      violations.push(
        `RESERVATION_MISMATCH: product ${row.productId} reserved=${row.reservedQty} active_sum=${row.activeReservationsQty}`,
      );
    }
  }

  for (const orderId of snapshot.duplicatePaymentOrders) {
    violations.push(`DOUBLE_PAYMENT_ROW: order ${orderId}`);
  }
  for (const providerPaymentId of snapshot.duplicateProviderPaymentIds) {
    violations.push(`DOUBLE_CHARGE_PROVIDER_ID: ${providerPaymentId}`);
  }
  for (const orderId of snapshot.capturedOnCancelledOrders) {
    violations.push(
      `CAPTURED_ON_CANCELLED_ORDER: order ${orderId} (must be REFUND_REQUIRED/REFUNDED)`,
    );
  }
  for (const orderId of snapshot.paidWithoutCapturedPayment) {
    violations.push(`PAID_WITHOUT_CAPTURED_PAYMENT: order ${orderId}`);
  }
  for (const orderId of snapshot.stuckExpiredOrders) {
    violations.push(`STUCK_EXPIRED_ORDER: order ${orderId}`);
  }
  if (snapshot.stuckOutboxRows > 0) {
    violations.push(
      `STUCK_OUTBOX_ROWS: ${snapshot.stuckOutboxRows} unpublished rows older than 5m`,
    );
  }

  return { ok: violations.length === 0, violations };
}

async function runCli(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required to run consistency verification.');
  }

  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const stockRes = await pool.query<{
      product_id: string;
      total_qty: number;
      available_qty: number;
      reserved_qty: number;
      sold_qty: number;
      active_reservations_qty: string;
    }>(`
      SELECT
        s.product_id,
        s.total_qty,
        s.available_qty,
        s.reserved_qty,
        s.sold_qty,
        COALESCE(SUM(r.quantity) FILTER (WHERE r.status = 'ACTIVE'), 0)::text AS active_reservations_qty
      FROM inventory.stock s
      LEFT JOIN inventory.reservations r ON r.product_id = s.product_id
      GROUP BY s.product_id, s.total_qty, s.available_qty, s.reserved_qty, s.sold_qty
    `);

    const dupOrders = await pool.query<{ order_id: string }>(`
      SELECT order_id FROM payments.payments GROUP BY order_id HAVING COUNT(*) > 1
    `);
    const dupProvider = await pool.query<{ provider_payment_id: string }>(`
      SELECT provider_payment_id
      FROM payments.payments
      WHERE provider_payment_id IS NOT NULL
      GROUP BY provider_payment_id
      HAVING COUNT(*) > 1
    `);
    const capturedCancelled = await pool.query<{ id: string }>(`
      SELECT o.id
      FROM orders.orders o
      JOIN payments.payments p ON p.order_id = o.id
      WHERE o.status = 'CANCELLED' AND p.status = 'CAPTURED'
    `);
    const paidNoPayment = await pool.query<{ id: string }>(`
      SELECT o.id
      FROM orders.orders o
      LEFT JOIN payments.payments p
        ON p.order_id = o.id AND p.status IN ('CAPTURED', 'REFUND_REQUIRED', 'REFUNDED')
      WHERE o.status IN ('PAID', 'CONFIRMED') AND p.id IS NULL
    `);
    const stuckOrders = await pool.query<{ id: string }>(`
      SELECT id FROM orders.orders
      WHERE status = 'RESERVED' AND reservation_expires_at < NOW() - INTERVAL '2 minutes'
    `);
    const stuckOutbox = await pool.query<{ count: string }>(`
      SELECT COUNT(*)::text AS count FROM (
        SELECT id FROM orders.outbox WHERE published_at IS NULL AND created_at < NOW() - INTERVAL '5 minutes'
        UNION ALL
        SELECT id FROM inventory.outbox WHERE published_at IS NULL AND created_at < NOW() - INTERVAL '5 minutes'
        UNION ALL
        SELECT id FROM payments.outbox WHERE published_at IS NULL AND created_at < NOW() - INTERVAL '5 minutes'
      ) t
    `);

    const report = evaluateConsistency({
      stockRows: stockRes.rows.map((r) => ({
        productId: r.product_id,
        totalQty: r.total_qty,
        availableQty: r.available_qty,
        reservedQty: r.reserved_qty,
        soldQty: r.sold_qty,
        activeReservationsQty: Number(r.active_reservations_qty),
      })),
      duplicatePaymentOrders: dupOrders.rows.map((r) => r.order_id),
      duplicateProviderPaymentIds: dupProvider.rows.map((r) => r.provider_payment_id),
      capturedOnCancelledOrders: capturedCancelled.rows.map((r) => r.id),
      paidWithoutCapturedPayment: paidNoPayment.rows.map((r) => r.id),
      stuckExpiredOrders: stuckOrders.rows.map((r) => r.id),
      stuckOutboxRows: Number(stuckOutbox.rows[0]?.count ?? '0'),
    });

    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (!report.ok) {
      process.exitCode = 1;
    }
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
