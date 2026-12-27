# StockSafe — Event-Driven Order & Payment Platform Plan

> Resume-ready, interview-defensible order and payment platform for limited-stock sales.
> Built incrementally following the AI Prompt Playbook (Steps 0–8 + Frontend F1–F3).

## Stack

- **Runtime & Language:** Node.js (`>=22`, verified locally on `v24.21.0`), TypeScript (strict mode)
- **API Framework:** Express
- **Data & Messaging:** PostgreSQL (schema per service: `auth`, `orders`, `inventory`, `payments`), Redis, Redpanda (Kafka-compatible)
- **Frontend:** React + TypeScript + Vite (`web/`), React Router, TanStack Query, Playwright
- **Infra & CI:** Docker Compose (health checks + volumes), GitHub Actions (`ubuntu-latest`)
- **Package Manager:** `npm` workspaces

## Working Rules (Prompt 0)

1. Read `docs/plan.md`, `README.md`, and existing code before making changes.
2. Summarize what exists, propose the plan and files, and wait for OK before moving to a new step.
3. Make one small change at a time with its tests.
4. Provide commands to run and a suggested Git commit message after each change.
5. Explain each design choice and at least one alternative.
6. Never invent results, commit secrets, skip/weaken failing tests, or add unrequested features.
7. Produce a step report in `docs/reports/` at the end of every step and a master report after Step 8.

## Decisions & Open Items

| Topic | Decision / Status | Notes |
| :--- | :--- | :--- |
| Package manager | `npm` workspaces | Already installed (`11.19.0`); zero extra tooling |
| Docker Desktop | Not installed locally (optional) | `infra/docker-compose.yml` is provided and verified in GitHub Actions CI. Local options: WSL2 Docker Engine, cloud free tiers, or native/WSL2 binaries. |
| Schema naming | `auth`, `orders`, `inventory`, `payments` | Uses `orders` instead of SQL reserved keyword `order` |
| Payment gateway (Step 3) | **Razorpay (test mode)** | Official docs verified 2026-12-24; see `docs/design/step-03-payments.md` |
| Sibling repos (Step 6) | Found in `E:/project/` | `api-rate-limiter-proxy` & `webhook-delivery-engine`; audit weaknesses + service-vs-copy trade-off before integrating |
| Host specs (for Step 7) | Windows, 12 logical cores, 15.6 GB RAM | Recorded for `docs/results.md` |

## Repository Structure

```text
services/
  gateway/      # Entry routing, requestId propagation (rate limiter wired in Step 6)
  auth/         # /register, /login, /me + auth.users table
  order/        # /orders, saga orchestrator, outbox, idempotency_keys
  inventory/    # /products, stock, reservations, expiry worker
  payment/      # /payments, /webhooks/gateway, refunds, processed_events
web/            # React + TypeScript + Vite (F1, F2, F3)
packages/
  common/       # Error format, logger, Zod validation, JWT/RBAC middleware, migration helper
  events/       # Versioned Kafka event schemas (eventId, orderId, type, occurredAt)
infra/
  docker-compose.yml
  postgres/init/01-schemas.sql
tests/          # Cross-service integration, 500-buyer concurrency, k6, crash scripts
docs/
  plan.md
  reports/      # Per-step reports and final master report
```

## Roadmap & Time Estimates

| Order | Step | AI-Assisted Build | Playbook-Paced | Check Gate | Status |
| :---: | :--- | :---: | :---: | :--- | :---: |
| 0 | Planning & Init | 0.5–1 hr | 1–2 hrs | Repo initialized; plan saved | Done |
| 1 | Setup & Auth | 2–3 hrs | 6–8 hrs | Fresh clone runs from README; CI passes | Built (DB/CI pending) |
| 2 | Products, Orders & Stock | 2.5–3.5 hrs | 8–10 hrs | 500 concurrent buyers for 100 items → exactly 100 succeed | Built (PG test pending) |
| 3 | F1: Shop & Login | 2–3 hrs | 6–7 hrs | Login & order placement tests pass | Done |
| 4 | Payments (Step 3) | 2–3 hrs | 7–8 hrs | Replaying webhook 5× changes nothing after 1st | Built (PG/live test pending) |
| 5 | Kafka, Saga & Outbox (Step 4) | 3–4 hrs | 10–12 hrs | 1 order completes end-to-end on deployed system | Built (broker/deploy pending) |
| 6 | Expiry, Refunds & Retries (Step 5) | 2–3 hrs | 6–8 hrs | No order stays stuck; no stock is lost | Built (PG/Razorpay pending) |
| 7 | F2: Checkout & Tracking | 2–3 hrs | 5–7 hrs | Full purchase Playwright E2E passes | Built (Playwright binary pending) |
| 8 | Rate Limiter & Webhooks (Step 6) | 2–3 hrs | 6–8 hrs | Excess requests get 429; status changes arrive signed | Built (Redis/engine live pending) |
| 9 | F3: Admin Dashboard | 1.5–2.5 hrs | 4–6 hrs | Server enforces admin role; replay has confirmation | Done |
| 10 | Observability & Testing (Step 7) | 2.5–3.5 hrs | 7–9 hrs | Measured p95 latency & oversell count in `docs/results.md` | Built (live run pending) |
| 11 | Docs & Resume (Step 8) | 1–1.5 hrs | 3–4 hrs | Someone else can run strictly from README | Done |
| | **Total** | **23–33 hrs** | **69–89 hrs** | | |
