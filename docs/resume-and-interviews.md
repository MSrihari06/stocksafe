# Resume Bullets & Likely Interview Questions (StockSafe)

> **Evidence rule:** Every metric not yet recorded in [docs/results.md](results.md) is explicitly marked **`[UNPROVEN — fill after live run]`**. Never put an unmeasured number on your resume.

---

## 3 Resume Bullets

1. **Built a schema-per-service order & inventory platform (`Node.js`, `TypeScript`, `Express`, `PostgreSQL`)** preventing overselling and duplicate orders using atomic conditional `UPDATE`s with global `productId` lock ordering, `CHECK (available + reserved + sold = total)` invariants, canonical `Idempotency-Key` hashing, and strict state machines — **`[UNPROVEN — fill after running k6/PG test: e.g., X oversold units out of 500 concurrent buyers at Y ms p95]`**.
2. **Engineered reliable Razorpay test-mode payments and Kafka/Redpanda saga orchestration (`outbox`, manual-commit consumers)** with raw-body `HMAC-SHA256` webhook verification, `processed_events` deduplication, `FOR UPDATE SKIP LOCKED` reservation expiry, idempotent `X-Refund-Idempotency` refunds for late captures, exponential backoff + jitter, and DLQ replay — **`[UNPROVEN — fill after live run: e.g., X double charges, 5× replay safe]`**.
3. **Hardened edge API gateway and React + TypeScript storefront (`Redis Lua`, `Vite`, `TanStack Query`, `Playwright`)** fixing header-spoofing and unauthenticated admin flaws audited in an existing rate-limiter proxy (verified JWT identity, stricter login/order/payment limits, payment webhook exemption, bounded Redis-down fallback), server-enforced admin RBAC, and replay confirmation dialogs — **verified by 68 backend unit tests and 7 React Testing Library tests** (live Redis/Playwright runs `[UNPROVEN]`).

---

## 10 Likely Interview Questions (Grounded in This Codebase)

1. **Why can stock never go negative even with 500 concurrent buyers?**  
   Three layers in `services/inventory`: (a) single conditional `UPDATE ... WHERE s.available_qty >= $1` evaluated under PostgreSQL row-level locking (`READ COMMITTED` re-checks the predicate after blocking), (b) DB `CHECK` constraints (`available_qty >= 0`, `available + reserved + sold = total`), and (c) sorting multi-item orders by `productId` ascending to eliminate `40P01` deadlocks. *Caveat:* Live PostgreSQL 500-buyer test is written (`tests/step2-concurrency.integration.test.ts`) but not yet run locally (`[UNPROVEN]`).

2. **How do you prevent double orders when a user retries or double-clicks Place Order?**  
   `POST /orders` requires `Idempotency-Key` scoped to `(user_id, key)`. We SHA-256 hash canonical sorted items (`422 IDEMPOTENCY_KEY_REUSED` if same key has a different body), claim `IN_PROGRESS` atomically, and commit `COMPLETED` response in the **same PostgreSQL transaction** as `RESERVED` order state so retries return the cached response without calling inventory again.

3. **Why shouldn't the browser redirect mark an order `PAID`?**  
   Browser callbacks can be spoofed, dropped, or closed early. In `services/payment`, no browser endpoint transitions payment/order status; only `POST /webhooks/gateway` after `timingSafeEqual` `HMAC-SHA256` verification against the **exact raw request `Buffer`** (mounted before `express.json()`) marks payment `CAPTURED` and advances the order.

4. **What happens if the buyer's payment succeeds right after the 10-minute reservation expires?**  
   Both expiry and payment lock row state atomically (`FOR UPDATE` / `SKIP LOCKED`). If expiry wins first, the order transitions to `CANCELLED` and stock returns to `available_qty`. When `payment.captured` arrives, `order.markOrderPaid()` returns `{ requiresRefund: true }`, leaving the order `CANCELLED` and setting payment to **`REFUND_REQUIRED`**. `RefundWorker` then calls Razorpay `POST /v1/payments/:id/refund` using deterministic `X-Refund-Idempotency: refund_<paymentId>`.

5. **Why use a transactional outbox instead of publishing to Kafka right after `COMMIT`?**  
   Publishing directly creates a dual-write window: if the process crashes or Kafka is down right after Postgres commits, the event is lost forever. Writing the domain update and `outbox` row inside **one DB transaction** guarantees Kafka outages never drop events; `OutboxRelay` drains pending rows with `FOR UPDATE SKIP LOCKED` and exponential backoff once Kafka returns.

6. **Why partition Kafka topics by `orderId`, and why disable auto-commit?**  
   Using `orderId` as message key preserves per-order causal ordering inside a partition while distributing different orders across partitions. Setting `autoCommit: false` ensures offsets commit **only after** the consumer's DB transaction commits both business work and `<schema>.processed_events`, surviving crashes before and after DB commit without double work.

7. **How do you separate temporary vs permanent errors in retries?**  
   `packages/common/src/retry.ts` classifies `PermanentError`, `ZodError`, `SyntaxError`, and `400/401/403/404/422` as **permanent** (route straight to `stocksafe.dlq.v1`) and `5xx`, `408`, `429`, timeouts, network errors, and Postgres `40P01`/`40001` as **temporary** (retry with bounded exponential backoff + ±jitter, then DLQ if exhausted).

8. **What flaws did you find when auditing your own `api-rate-limiter-proxy` and `webhook-delivery-engine`?**  
   In `api-rate-limiter-proxy`: spoofable `X-API-Key` / unverified `Authorization` / `trust proxy: true` + `X-Forwarded-For`, unauthenticated `/_admin/*`, blocking Redis `KEYS`, no webhook exemption, and silent memory fallback. In `webhook-delivery-engine`: SQLite single-node scaling limit, plaintext secrets at rest, missing idempotency payload hash check, retrying permanent `4xx`, and missing `total` pagination count. `services/gateway` fixes the edge security flaws while keeping `webhook-delivery-engine` as an isolated external service.

9. **What is the security trade-off of storing the JWT in `sessionStorage`?**  
   `sessionStorage` survives same-tab refresh (required for F2's countdown/checkout recovery) and clears on tab close, which is narrower than `localStorage` — **but** any JS-readable storage is exposed to XSS. The production upgrade is an `HttpOnly; Secure; SameSite=Lax` cookie paired with CSRF protection (or in-memory access token + `HttpOnly` refresh cookie).

10. **What breaks first at 10× the load, and what would you change?**  
    (a) **Single hot SKU row lock contention** on `inventory.stock` — shard stock into N buckets per hot SKU or gate admission with Redis Lua pre-checks backed by Postgres as final source of truth. (b) **Postgres connection pool exhaustion** across 5 services — add PgBouncer transaction pooling. (c) **Outbox table polling** — switch to Debezium CDC. (d) **SQLite webhook engine** — migrate it to Postgres + partitioned workers.
