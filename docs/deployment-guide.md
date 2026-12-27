# StockSafe Deployment Guide & Cost Checklist (Step 4)

> **Important:** Verify current vendor pricing and free-tier quotas on each provider's site before creating paid resources. Do not hardcode or commit production secrets.

## 1. Recommended Low-Cost Topology

| Component | Recommended Option | Alternatives | Notes |
| :--- | :--- | :--- | :--- |
| **PostgreSQL 16** | Neon / Supabase / Render Postgres | Railway Postgres, RDS | One DB instance with schemas `auth`, `orders`, `inventory`, `payments` |
| **Redis 7** | Upstash Redis | Render Key Value, Redis Cloud | Needed for rate limiter (Step 6) |
| **Kafka / Redpanda** | Redpanda Serverless / Aiven Kafka | Confluent Cloud, self-hosted VM | Create 4 topics (`orders.commands.v1`, `inventory.events.v1`, `payment.events.v1`, `orders.events.v1`) + `dlq.v1` |
| **Backend Services** (`auth`, `order`, `inventory`, `payment`, `gateway`) | Render Web Services / Railway / Fly.io | Single small VPS + Docker Compose | Keep private internal URLs where available; expose only gateway/public routes |
| **Frontend (`web/`)** | Vercel / Cloudflare Pages / Netlify | Static bucket + CDN | Point `/api/*` rewrite/env to deployed gateway URL |

## 2. Deployment Sequence

1. **Provision data layer** (PostgreSQL, Redis, Redpanda/Kafka). Save connection URLs in provider secret managers (never in Git).
2. **Initialize schemas & migrations:**
   ```bash
   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f infra/postgres/init/01-schemas.sql
   npm run build
   DATABASE_URL="$DATABASE_URL" npm run migrate
   ```
   *(Migrations are advisory-locked and idempotent — re-running is safe.)*
3. **Create Kafka topics** (partition count ≥ 3 for parallelism; retention 7 days for dev/demo):
   - `stocksafe.orders.commands.v1`
   - `stocksafe.inventory.events.v1`
   - `stocksafe.payment.events.v1`
   - `stocksafe.orders.events.v1`
   - `stocksafe.dlq.v1`
4. **Set environment variables** per service (see [.env.example](../.env.example)):
   - Unique, ≥32-char `JWT_SECRET` and `INTERNAL_SERVICE_TOKEN`
   - Razorpay **test mode** keys (`RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, separate `RAZORPAY_WEBHOOK_SECRET`)
   - Service URLs (`INVENTORY_SERVICE_URL`, `ORDER_SERVICE_URL`, `KAFKA_BROKERS`, `REDIS_URL`)
5. **Deploy backend services** (`auth` → `inventory` → `order` → `payment`), verify each `GET /health`.
6. **Configure Razorpay test webhook** pointing to `https://<your-payment-or-gateway-host>/webhooks/gateway` for `payment.authorized`, `payment.captured`, `payment.failed`, `order.paid` with your `RAZORPAY_WEBHOOK_SECRET`.
7. **Deploy `web/`** (`npm --prefix web run build`, output `web/dist/`).
8. **Run the Step 4 Check:** Place one end-to-end test order, complete test payment, and confirm order reaches `CONFIRMED`, `inventory.stock.sold_qty` increments by `1`, and `outbox.published_at` is populated.

## 3. Costs to Check Before Launching

| Cost Driver | What to Watch |
| :--- | :--- |
| **Always-on service compute** | 5 separate services + background workers cost more than consolidating or using scale-to-zero; note cold starts can break Razorpay's **5-second** webhook SLA! |
| **Kafka / Redpanda billing** | Watch minimum monthly spend, partition limits, ingress/egress GB, and message retention storage. Always delete unused demo clusters. |
| **PostgreSQL storage & connections** | Serverless DBs charge on compute-hours + active storage; pool sizing (`max: 10–25` per service × 5 services) can exhaust small free-tier connection limits — use PgBouncer / pooled URL if needed. |
| **Redis command volume** | Serverless Redis bills per command; polling rate limiter Lua scripts adds 1–2 commands per HTTP request. |
| **Network egress & private mesh** | Cross-region traffic between app host, DB, and Kafka adds latency *and* egress fees — co-locate everything in **one region**. |
| **Observability ingestion (Step 7)** | High-cardinality metrics/traces/logs can quickly exceed free tiers on Grafana Cloud / Datadog. |
| **Payment gateway fees** | Razorpay **test mode is free**; live mode charges per-transaction fees (plus GST where applicable). |
