import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter } from 'k6/metrics';

/**
 * StockSafe Order Placement Load Test (k6).
 *
 * Usage:
 *   k6 run -e BASE_URL=http://localhost:3000 \
 *          -e PRODUCT_ID=<uuid> \
 *          -e AUTH_TOKEN=<jwt> \
 *          -e VUS=100 \
 *          -e DURATION=30s \
 *          tests/load/orders.k6.js
 *
 * Targets:
 * - Zero overselling (verify afterward with tests/chaos/verify-consistency.ts)
 * - Zero double charges
 * - p95 < 300ms (report misses honestly in docs/results.md)
 */
const reservedCount = new Counter('orders_reserved_201');
const soldOutCount = new Counter('orders_sold_out_409');
const unexpectedErrors = new Counter('orders_unexpected_errors');

export const options = {
  vus: Number(__ENV.VUS || 100),
  duration: __ENV.DURATION || '30s',
  thresholds: {
    http_req_duration: ['p(95)<300'],
    orders_unexpected_errors: ['count==0'],
  },
};

export default function () {
  const baseUrl = (__ENV.BASE_URL || 'http://localhost:3000').replace(/\/+$/, '');
  const productId = __ENV.PRODUCT_ID;
  const token = __ENV.AUTH_TOKEN;

  if (!productId || !token) {
    throw new Error('PRODUCT_ID and AUTH_TOKEN env vars are required.');
  }

  const key = `k6-${__VU}-${__ITER}`;
  const res = http.post(
    `${baseUrl}/api/order/orders`,
    JSON.stringify({ items: [{ productId, quantity: 1 }] }),
    {
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        'Idempotency-Key': key,
      },
      tags: { endpoint: 'post_orders' },
    },
  );

  if (res.status === 201) {
    reservedCount.add(1);
  } else if (res.status === 409) {
    soldOutCount.add(1);
  } else if (res.status !== 429) {
    unexpectedErrors.add(1);
  }

  check(res, {
    'expected status (201, 409, or 429)': (r) =>
      r.status === 201 || r.status === 409 || r.status === 429,
  });

  sleep(0.05);
}
