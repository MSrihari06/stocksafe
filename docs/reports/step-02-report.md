# Step 2 Completion Report — Products, Orders & Stock

**Date:** 2026-12-24  
**Scope:** Step 2 (Products, Orders, Safe Stock Reservation, State Machine, Idempotency)  
**Status:** Built & local quality/unit checks green (**32/32 tests passing**); live PostgreSQL 500-buyer test pending PostgreSQL setup or GitHub Actions CI run

---

## 1. What Was Built (Playbook Checklist)

| Requirement | Status | Implementation |
| :--- | :---: | :--- |
| `GET /products` (paginated), `GET /products/:id`, `POST` & `PATCH /products` (admin) | Done | [services/inventory/src/app.ts](../../services/inventory/src/app.ts), [services/inventory/src/inventoryService.ts](../../services/inventory/src/inventoryService.ts) |
| `POST /orders`, `GET /orders`, `GET /orders/:id` | Done | [services/order/src/app.ts](../../services/order/src/app.ts), [services/order/src/orderService.ts](../../services/order/src/orderService.ts) |
| Tables: `products`, `stock`, `reservations`, `orders`, `order_items`, `idempotency_keys` | Done | [001_create_inventory_tables.sql](../../services/inventory/migrations/001_create_inventory_tables.sql) (`inventory` schema), [001_create_order_tables.sql](../../services/order/migrations/001_create_order_tables.sql) (`orders` schema) |
| 10-minute reservation TTL | Done | `RESERVATION_TTL_SECONDS` default `600`, stored in `inventory.reservations.expires_at` and `orders.orders.reservation_expires_at` |
| One conditional `UPDATE` inside a transaction | Done | [services/inventory/src/repository.ts](../../services/inventory/src/repository.ts) — `WHERE s.available_qty >= $1` with global `productId` lock order + `advisory_xact_lock` for retry idempotency |
| Integer money in smallest unit; server sets prices | Done | `price_minor`, `unit_price_minor`, `line_total_minor`, `total_amount_minor` (`INTEGER >= 0`); `.strict()` rejects client-supplied price/total/status |
| Order states: `PENDING`, `RESERVED`, `PAID`, `CONFIRMED`, `CANCELLED`; reject invalid moves | Done | [services/order/src/stateMachine.ts](../../services/order/src/stateMachine.ts) — exhaustive 25-pair unit test |
| `Idempotency-Key` required on `POST /orders`; same key + different body returns error | Done | Canonical SHA-256 hash over sorted items; `400 IDEMPOTENCY_KEY_REQUIRED`, `422 IDEMPOTENCY_KEY_REUSED`, `409 IDEMPOTENCY_IN_PROGRESS`, `Idempotency-Replayed: true` |
| Customer can read only their own orders | Done | `GET /orders` & `GET /orders/:id` filter by `user_id = req.auth.userId`; returns `404` for other users' order IDs |
| TDD 500 concurrent buyers for 100 items, repeated requests, multi-item sold-out rollback | Done | [inventory.unit.test.ts](../../services/inventory/src/inventory.unit.test.ts), [order.unit.test.ts](../../services/order/src/order.unit.test.ts), [step2-concurrency.integration.test.ts](../../tests/step2-concurrency.integration.test.ts) |

---

## 2. Why Stock Cannot Go Negative (Interview Defense)

Three independent layers guarantee `available_qty` can never go below `0` — even with 500 buyers hitting the API at the exact same millisecond across multiple service instances:

1. **Atomic Conditional `UPDATE` inside PostgreSQL (no check-then-act gap):**
   ```sql
   UPDATE inventory.stock AS s
   SET available_qty = s.available_qty - $1,
       reserved_qty = s.reserved_qty + $1,
       updated_at = NOW()
   FROM inventory.products AS p
   WHERE s.product_id = $2
     AND p.id = s.product_id
     AND p.active = TRUE
     AND s.available_qty >= $1
   RETURNING p.id, p.name, p.price_minor, p.currency;
   ```
   When two transactions try to reserve the last unit concurrently, PostgreSQL acquires an exclusive row-level lock on that `inventory.stock` row for the first transaction. The second transaction blocks until the first commits or rolls back, then **re-evaluates** `s.available_qty >= $1` against the newly committed row version (`READ COMMITTED` EvalPlanQual semantics). It sees `0 >= 1` is false, updates **0 rows**, and gets `409 INSUFFICIENT_STOCK`.
2. **Database Integrity Constraints (last line of defense against bugs/manual SQL):**
   - `CHECK (available_qty >= 0)`
   - `CHECK (reserved_qty >= 0)`
   - `CHECK (sold_qty >= 0)`
   - `CHECK (total_qty >= 0)`
   - `CONSTRAINT chk_stock_balance CHECK (available_qty + reserved_qty + sold_qty = total_qty)`
   Even if a future bug dropped the `WHERE` predicate, PostgreSQL rejects the write and rolls back the transaction.
3. **Multi-Item Atomicity & Deadlock Prevention:**
   - Items are sorted by `productId` ascending before issuing row updates, creating a strict global lock order so overlapping carts (`[A, B]` vs `[B, A]`) cannot deadlock (`40P01`).
   - All items share one SQL transaction: if item #2 fails `available_qty >= qty`, the entire transaction rolls back so item #1 is untouched.
   - `pg_advisory_xact_lock(hashtext('stocksafe_reserve:' || orderId))` + `UNIQUE (order_id, product_id)` prevent duplicate network retries from reserving the same order twice.

By contrast, our regression test in `inventory.unit.test.ts` shows a naive read-then-write (`if (snapshot >= 1) available -= 1`) immediately **oversells >100 units and drives stock negative** under 500 concurrent buyers.

---

## 3. Verification Results (Honest Log)

### TDD Sequence
1. **Red phase:** Wrote `services/inventory/src/inventory.unit.test.ts` and `tests/step2-concurrency.integration.test.ts` before creating `services/inventory` / `services/order`; confirmed failure (`Cannot find module './app.js'`).
2. **Note on Windows loopback:** Firing 500 simultaneous brand-new TCP sockets via `fetch()` to `127.0.0.1` hit Windows OS loopback SYN backlog (`ECONNREFUSED`) even with `backlog: 1024`. In unit tests we therefore invoke `h.inventoryService.reserveItems()` directly with `Promise.allSettled` (true 500-way concurrent contention, 3 rounds) and separately verify the HTTP endpoint response codes. Full HTTP + PostgreSQL row-lock verification remains intact in `tests/step2-concurrency.integration.test.ts` (for Linux CI / PostgreSQL).

### Executed and Passed Locally

| Command | Result | Details |
| :--- | :---: | :--- |
| `npm run format:check` | PASS (`exit 0`) | All matched files formatted |
| `npm run lint` | PASS (`exit 0`) | 0 errors, 0 warnings |
| `npm run typecheck` | PASS (`exit 0`) | `tsc -b` + `tsconfig.tests.json --noEmit` |
| `npm run build` | PASS (`exit 0`) | Built all 7 workspace projects (prior run before unit-test-only edits) |
| `npm test` | PASS (`exit 0`) | **4 test files, 32 tests passed** (`6` common, `15` auth, `4` inventory incl. 500×3 concurrency + naive oversell proof, `7` order) in `1.44s` |

### Not Executed Locally (Honest Gaps)

| Check | Status | Reason |
| :--- | :---: | :--- |
| `npm run migrate` (`auth`, `inventory`, `order`) | Not run | No PostgreSQL instance / `DATABASE_URL` configured locally yet |
| `npm run test:integration` (`auth` + `step2-concurrency`) | Not run | Requires live PostgreSQL (`DATABASE_URL`); fails loudly if unset |
| `docker compose -f infra/docker-compose.yml config` / `up` | Not run | Docker not installed on this machine |
| GitHub Actions CI run | Not run | No remote configured or pushed yet |

*Note:* The 4 `npm audit` advisories noted in Step 1 (`zod` v3 high, `vitest`/`tinypool`/`@vitest/mocker` dev-only) remain unchanged pending an explicit upgrade choice.

---

## 4. Design Choices & Alternatives (Interview Defense)

1. **Atomic conditional `UPDATE` instead of `SELECT ... FOR UPDATE` or optimistic version column:** One round-trip for single-item hot paths, zero retry storms under 500-way contention, and zero check-then-act gap. *Alternative:* Optimistic locking (`version` column + retry loop) — avoids holding row locks during long calculations, but thrashes badly when 500 buyers contend on 1 hot SKU.
2. **Global `productId` sort order on multi-item reservations:** Eliminates deadlocks deterministically. *Alternative:* Retry on PostgreSQL `40P01` deadlock error — works, but adds tail latency and retry complexity.
3. **Internal HTTP (`X-Internal-Token` + `timingSafeEqual`) between `order` and `inventory`:** Preserves strict schema-per-service isolation before Kafka arrives in Step 4, with compensating `releaseReservation` on order DB failure. *Alternative:* Single SQL transaction touching `inventory.*` and `orders.*` directly — simpler in Step 2, but couples services tightly and blocks Step 4's microservice event extraction.
4. **Completing `orders.idempotency_keys` in the same DB transaction as `markOrderReserved`:** Eliminates the crash window where an order is committed while the idempotency key stays stuck in `IN_PROGRESS`. *Alternative:* Redis-backed idempotency cache — faster reads, but introduces dual-write consistency risk with PostgreSQL.
5. **Scoping `idempotency_keys` uniqueness to `(user_id, key)`:** Prevents cross-user key collisions and probing. *Alternative:* Global `UNIQUE (key)` — simpler, but leaks whether another customer already used a key name.
6. **Price & product name snapshots on `order_items` and `reservations`:** Historical orders and idempotent reservation retries stay accurate even if an admin edits prices via `PATCH /products/:id`. *Alternative:* Always join live `products.price_minor` — corrupts past order receipts whenever prices change.
7. **Returning `404` instead of `403` when reading another customer's order ID:** Avoids confirming that another user's UUID exists (reduces ID enumeration). *Alternative:* Returning `403 FORBIDDEN` — clearer for debugging, slightly leakier in multi-tenant APIs.

---

## 5. Suggested Commands & Git Commit Messages

```bash
git status
git add packages/common/ .env.example package.json
git commit -m "feat(common): add step 2 error codes and timing-safe internal token guard"

git add services/inventory/
git commit -m "feat(inventory): add products, stock checks, atomic reservations, and 500-buyer tests"

git add services/order/
git commit -m "feat(order): add orders, state machine, canonical idempotency, and unit tests"

git add tests/step2-concurrency.integration.test.ts README.md docs/plan.md docs/reports/step-02-report.md
git commit -m "test(step2): add PostgreSQL concurrency integration suite and step 2 report"
```

---

## 6. Next Steps (Playbook Order)

Per your playbook, **F1: Shop and login** (`web/` React + TypeScript + Vite) comes right after Step 2, followed by **Step 3: Payments** (Stripe or Razorpay test mode).

Please confirm:
1. **Proceed with F1 (`web/` React + Vite shop & login)** next?
2. **Payment gateway (for Step 3):** **Stripe** or **Razorpay**?
3. **PostgreSQL setup:** Let me know when you'd like to hook up PostgreSQL (WSL2 Docker CLI, Neon/Supabase free tier, or GitHub Actions push) so we can capture real live `step2-concurrency.integration.test.ts` output!
