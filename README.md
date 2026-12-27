# StockSafe — Event-Driven Order & Payment Platform

> **Two-minute summary:** A limited-stock flash-sale order and payment platform built with Node.js, TypeScript, Express, PostgreSQL (schema per service), Redis, Redpanda/Kafka, React + Vite, Docker Compose, and GitHub Actions. Designed to prevent overselling, handle duplicate/late/out-of-order payment webhooks, and recover cleanly from broker or service crashes.

- **Live link:** `[UNPROVEN — not deployed yet; see docs/deployment-guide.md]`
- **Screenshots:** `[UNPROVEN — not captured yet; run web/ locally or deploy to capture]`

---

## The Problem

Limited-stock sales fail in predictable ways under traffic spikes:
1. **Overselling** when naive read-then-write checks race across concurrent buyers.
2. **Double orders / double charges** on user retries, double-clicks, or replayed payment webhooks.
3. **Lost events or stuck stock** when a payment succeeds right after a reservation expires or when Kafka/a service crashes mid-order.

---

## Architecture

```mermaid
flowchart LR
  Web["web/ (React + Vite + TS)"] --> GW["gateway (:3000)\nAnti-spoof rate limiter\n+ raw-body proxy"]
  GW --> Auth["auth (:3001)\nauth schema"]
  GW --> Inv["inventory (:3003)\ninventory schema"]
  GW --> Ord["order (:3002)\norders schema\nSaga + Outbox"]
  GW --> Pay["payment (:3004)\npayments schema\nRazorpay + Refunds"]
  Rzp["Razorpay Webhook"] -->|POST /api/payment/webhooks/gateway\nEXEMPT from customer limits| GW
  Ord <--> K["Redpanda / Kafka\n(key = orderId)"]
  Inv <--> K
  Pay <--> K
  GW -.-> R["Redis 7\nLua sliding window"]
  Ord -->|OrderStatusChanged\nIdempotency-Key| WH["webhook-delivery-engine\n(external sibling service)"]
```

**Schema-per-service PostgreSQL isolation:** `auth`, `orders`, `inventory`, `payments` (see [01-schemas.sql](infra/postgres/init/01-schemas.sql)). No service queries another service's schema directly.

---

## Fresh-Clone Setup

### Prerequisites
- **Node.js `>= 22`** (verified on `v24.21.0`) and **npm**
- **PostgreSQL 16**, **Redis 7**, **Redpanda** (via Docker Compose, native/WSL2 binaries, or hosted free tiers)
- *(Optional)* `k6` for Step 7 load tests, Razorpay **test-mode** keys for live payment calls, and external `webhook-delivery-engine` for outbound signed notifications

### Steps
```bash
# 1. Install backend and frontend dependencies
npm ci
npm --prefix web install

# 2. Configure local environment (NEVER commit .env)
cp .env.example .env
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
# Put unique >=32-char secrets into JWT_SECRET and INTERNAL_SERVICE_TOKEN

# 3. Start PostgreSQL, Redis, and Redpanda (Docker Compose option)
docker compose -f infra/docker-compose.yml up -d
# Optional observability stack (OTel Collector, Prometheus, Grafana):
# docker compose -f infra/docker-compose.yml -f infra/docker-compose.observability.yml up -d

# 4. Build and run idempotent advisory-locked migrations
npm run build
DATABASE_URL="postgresql://stocksafe:stocksafe_dev_only@localhost:5432/stocksafe" npm run migrate

# 5. Start services (separate terminals) and frontend
npm run dev:auth
npm run dev:inventory
npm run dev:order
npm run dev:payment
npm run dev:gateway
npm --prefix web run dev
```

*(On Windows PowerShell, set env vars via `$env:DATABASE_URL="..."; npm run migrate`.)*

---

## Verification Commands

```bash
npm run format:check
npm run lint
npm run typecheck
npm run build
npm test                       # 68 backend unit tests (no DB/broker required)
npm --prefix web run typecheck
npm --prefix web run build
npm --prefix web test          # 7 React Testing Library tests

# Requires live PostgreSQL (DATABASE_URL):
npm run test:integration

# Requires Playwright Chromium binary:
npx --prefix web playwright install chromium
npm --prefix web run test:e2e
```

---

## Key Design Decisions

| Decision | Why | Trade-off / Alternative |
| :--- | :--- | :--- |
| **Atomic conditional `UPDATE` + `CHECK` constraints** | Prevents overselling without check-then-act gaps or optimistic retry storms under 500-way contention | *Alt:* Optimistic `version` locking (thrashes on hot SKUs) |
| **Global `productId` lock sort order** | Eliminates PostgreSQL `40P01` deadlocks across overlapping multi-item carts | *Alt:* Retry on deadlock error |
| **Schema-per-service PostgreSQL** | Clean ownership boundaries at low infra cost | *Alt:* Separate DB instances per service |
| **Transactional Outbox (`FOR UPDATE SKIP LOCKED`) + `orderId` key** | Eliminates dual-write loss when Kafka is down while preserving per-order ordering | *Alt:* Debezium CDC (lower polling latency, higher ops cost) |
| **Manual offset commits (`autoCommit: false`) + `processed_events`** | Survives crashes before/after DB commit without double-executing work | *Alt:* Auto-commit (risks silent event loss) |
| **Raw-body HMAC-SHA256 + `UNIQUE (order_id)` payment slot** | Stops forged/replayed webhooks and double-click gateway order creation | *Alt:* Browser redirect confirmation (insecure) |
| **`REFUND_REQUIRED` + `X-Refund-Idempotency` refund worker** | Never reopens expired orders; safely retries failed refunds without double refunding | *Alt:* Re-opening cancelled orders (oversell risk) |
| **Verified JWT rate-limit identity + webhook exemption** | Blocks header-spoofing bypasses found in audit; protects Razorpay from 429 auto-disable | *Alt:* Trusting `X-Forwarded-For` / `X-API-Key` |
| **`sessionStorage` for 15m JWT (documented)** | Survives same-tab refresh for checkout countdown; clears on tab close | *Alt:* `HttpOnly; Secure; SameSite=Lax` cookie (stronger against XSS) |

---

## Results & Proof Status

See [docs/results.md](docs/results.md) (**all benchmark numbers are intentionally blank — none invented**).

| Claim | Status in This Repository |
| :--- | :--- |
| Backend strict TypeScript, ESLint, Prettier, build pass | **PROVEN locally** (`exit 0`) |
| 68 backend unit tests (auth, 500×3 stock contention, state machine, idempotency, Razorpay raw-body HMAC, 5× webhook replay, saga/crash/Kafka-down, expiry/refund/DLQ, anti-spoof gateway 429, admin RBAC, trace/PII redaction, consistency checker) | **PROVEN locally** (`15 test files, 68/68 passed`) |
| 7 frontend unit tests (login, sold-out, order placement + test payment window, `REFUNDED`, expired hold, replay confirmation dialog, customer `/admin` `403`) | **PROVEN locally** (`7/7 passed`) |
| Live PostgreSQL 500-concurrent-buyer test, migrations, concurrent 5× webhook replay, outbox relay | **`[UNPROVEN]`** — tests written; not yet executed locally (no PostgreSQL installed; runs in CI on push) |
| Live Docker Compose stack (`infra/docker-compose.yml`), Redis 7 Lua, Redpanda broker | **`[UNPROVEN]`** — Docker/Redis/Redpanda not installed locally |
| Live Razorpay test-mode API order/refund & real Dashboard webhook | **`[UNPROVEN]`** — requires Razorpay test keys in `.env` |
| Live Playwright Chromium E2E run | **`[UNPROVEN]`** — spec written; `chromium_headless_shell-1260` binary not installed locally |
| k6 order placement `p95 < 300ms`, 0 oversell, 0 double charge under live chaos kill test | **`[UNPROVEN]`** — scripts & blank `docs/results.md` ready; not yet executed |
| Deployed end-to-end live URL & screenshots | **`[UNPROVEN]`** — not deployed yet |

---

## Known Limits

- **No refresh tokens / revocation list:** Short-lived `15m` HS256 JWTs are used; switching to RS256/JWKS + `HttpOnly` refresh cookie is the production upgrade.
- **No automated runtime `server.ts` wiring for Kafka consumers/outbox loops:** `OutboxRelay`, `OrderSagaHandler`, `InventorySagaHandler`, `PaymentSagaHandler`, `ReservationExpiryWorker`, and `RefundWorker` are implemented and tested as standalone modules ready to be scheduled/wired to a live broker & DB.
- **External `webhook-delivery-engine` uses SQLite:** Single-node persistence limits multi-replica horizontal scaling (documented in [step-06 audit](docs/design/step-06-rate-limiter-webhooks.md)).
- **`npm audit` advisories (flagged, not `--force` changed):** Backend has 4 advisories (`zod` `<4.6.6` high runtime; `vitest`/`tinypool`/`@vitest/mocker` dev-only) plus `eslint@9` deprecation warning. Web has 5 dev-only advisories (`0` runtime).
- **Windows loopback SYN cap:** Firing 500 simultaneous brand-new `fetch()` sockets to `127.0.0.1` hits OS backlog (`ECONNREFUSED`); unit contention runs directly against `inventoryService.reserveItems()` while `tests/step2-concurrency.integration.test.ts` runs full HTTP on Linux CI.
- **Prometheus HTTP metric exporter not yet attached inside Express middleware:** Grafana dashboard & OTel collector configs are provisioned; adding `@opentelemetry/sdk-node` exporter metrics is required to populate live RPS/latency panels.

---

## Documentation Index

- Plan & estimates: [docs/plan.md](docs/plan.md)
- Designs: [Step 3 Razorpay](docs/design/step-03-payments.md) · [Step 4 Kafka/Saga/Outbox](docs/design/step-04-kafka-saga-outbox.md) · [Step 6 Audit](docs/design/step-06-rate-limiter-webhooks.md)
- Deployment & costs: [docs/deployment-guide.md](docs/deployment-guide.md)
- Results template: [docs/results.md](docs/results.md)
- Demo script: [docs/demo-script.md](docs/demo-script.md)
- Resume bullets & interview Q&A: [docs/resume-and-interviews.md](docs/resume-and-interviews.md)
- Master project report: [docs/reports/final-report.md](docs/reports/final-report.md)
