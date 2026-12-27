# StockSafe — 2-Minute Demo Script

> **Pre-demo checklist:** Services running against live PostgreSQL + Redis + Redpanda + Razorpay test mode + seeded product with `initialStock: 2` (or `1` for fast sold-out demo). Verify `npm run migrate` already ran. *(If running without live infra, state honestly that you are walking through the automated test suite.)*

## 0:00 – 0:30 · Normal Buy (End-to-End)
1. Open the storefront (`/`) and show a limited-stock drop (`1 left` badge).
2. Log in as a customer → click **Add to cart** → **Cart (1)** → **Place order**.
3. Point out in DevTools Network tab: `POST /api/order/orders` carries `Idempotency-Key` and **only** `{ items: [{ productId, quantity }] }` — no client price.
4. Land on `/orders/:id`: show the **10-minute server-derived countdown** (refresh the page to prove it does not reset!).
5. Click **Pay with Razorpay (Test Mode)** → explain that the test window **never** marks the order paid; only the verified raw-body `X-Razorpay-Signature` webhook transitions `RESERVED → PAID → CONFIRMED`.

## 0:30 – 0:55 · Payment Failure (Recoverable)
1. Trigger a failed payment webhook (`payment.failed`) signed with `RAZORPAY_WEBHOOK_SECRET`.
2. Show the payment row moving to `FAILED` while the order **stays `RESERVED`** so the buyer can retry before expiry.
3. Replay the exact same webhook `x-razorpay-event-id` 5 times → show `processed_events` returns `already_processed` after the 1st with zero extra changes.

## 0:55 – 1:25 · Sold Out & 500-Buyer Safety
1. Try buying the `Sold out` item (UI disables the button; calling the API directly returns `409 INSUFFICIENT_STOCK`).
2. Highlight `services/inventory/src/repository.ts`: atomic conditional `UPDATE ... WHERE available_qty >= $1` + `CHECK (available_qty + reserved_qty + sold_qty = total_qty)` + sorted `productId` lock order.
3. Show the automated contention proof (`inventory.unit.test.ts` — 500 concurrent buyers × 3 rounds → exact `100` succeed, `400` rejected; naive read-then-write oversells).

## 1:25 – 2:00 · Service Crash & Recovery
1. Kill `order` or `inventory` mid-order (e.g. `tests/chaos/kill-services.ps1` / `.sh`), OR point to `saga.unit.test.ts` (crash before Kafka offset commit) and `expiryWorker.unit.test.ts` (crash mid-batch).
2. Restart the service → show `/health` returns `200`, `OutboxRelay` drains unpublished rows keyed by `orderId`, `processed_events` prevents duplicate transitions on redelivery, and `tests/chaos/verify-consistency.ts` prints `{"ok": true, "violations": []}`.
3. Close with one sentence on **known limits** (e.g., `docs/results.md` live numbers pending until benchmarked on target hardware).
