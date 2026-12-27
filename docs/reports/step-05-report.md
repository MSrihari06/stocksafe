# Step 5 Completion Report — Expiry, Refunds & Retries

**Date:** 2026-12-24  
**Scope:** Step 5 (Expiry worker, idempotent Razorpay refunds, exponential backoff + jitter, error classifier, DLQ & replay CLI)  
**Status:** Built & local checks green (**11 test files, 56/56 backend unit tests passing**); live PostgreSQL & Razorpay refund calls pending env/keys

---

## 1. What Was Built (Playbook Checklist)

| Requirement | Status | Implementation |
| :--- | :---: | :--- |
| Worker expiring reservations & releasing stock | Done | [services/inventory/src/expiryWorker.ts](../../services/inventory/src/expiryWorker.ts) (`FOR UPDATE SKIP LOCKED`, atomic per-order tx + `StockReleased` outbox) |
| Idempotent refund for payment received after expiry | Done | [003_add_refund_columns.sql](../../services/payment/migrations/003_add_refund_columns.sql), `createRefund` (`X-Refund-Idempotency` + `receipt` verified via official Razorpay docs), [services/payment/src/refundWorker.ts](../../services/payment/src/refundWorker.ts) |
| Retries with exponential backoff & jitter | Done | [packages/common/src/retry.ts](../../packages/common/src/retry.ts) (`computeBackoffWithJitterMs`) |
| Separate temporary errors (retry) from permanent ones (dead-letter) | Done | `classifyError`, `PermanentError`, `TemporaryError`, `executeWithRetryOrDlq` |
| Dead-letter topic & replay command | Done | `stocksafe.dlq.v1` + `replayDeadLetterMessage` + CLI [replayDlq.ts](../../packages/common/src/cli/replayDlq.ts) (`npm run dlq:replay -- <file.jsonl>`) |
| Two workers never release same stock twice | Done | `FOR UPDATE SKIP LOCKED` + `WHERE status = 'ACTIVE'` conditional update |
| Tests: payment & expiry racing, refund failure, mid-worker crash, DLQ replay | Done | [expiryWorker.unit.test.ts](../../services/inventory/src/expiryWorker.unit.test.ts), [refundWorker.unit.test.ts](../../services/payment/src/refundWorker.unit.test.ts), [retry.unit.test.ts](../../packages/common/src/retry.unit.test.ts) |

---

## 2. Verification Results (Honest Log)

- `npm run format:check`: **PASS** (`exit 0`)
- `npm run lint`: **PASS** (`exit 0`)
- `npm run typecheck`: **PASS** (`exit 0`)
- `npm run build`: **PASS** (`exit 0`, production files unchanged after test-helper fix)
- `npm test`: **11 test files, 56/56 unit tests passed** (`1.81s`)

### Not Executed Locally
- Live PostgreSQL `SKIP LOCKED` expiry & refund queries (no PostgreSQL running locally yet).
- Live Razorpay `POST /v1/payments/:id/refund` test-mode call and Kafka DLQ replay against Redpanda (needs keys/broker).

---

## 3. Design Choices & Alternatives (Interview Defense)

1. **`FOR UPDATE SKIP LOCKED` per expired order instead of batch lock:** Lets multiple expiry worker replicas scale horizontally with zero double release and minimal lock contention; mid-batch crash rolls back only the in-flight order. *Alternative:* Single leader lock via Redis/advisory lock — simpler mental model, creates a single point of stall.
2. **Deterministic `X-Refund-Idempotency: refund_<paymentId>` + `receipt`:** Matches Razorpay's official refund API contract so network-timeout retries never refund twice. *Alternative:* Random UUID per retry — risks double-refunding a customer after a read timeout.
3. **Permanent errors route immediately to `stocksafe.dlq.v1`:** Prevents poison messages from stalling consumers or burning retry budgets. *Alternative:* Retry every error equally — amplifies outages and delays alerting.
4. **Adding ±jitter to exponential backoff:** Prevents thundering herds when dozens of workers retry simultaneously after a gateway/DB blip. *Alternative:* Pure deterministic `2^n` backoff — causes synchronized retry spikes.

---

## 4. Suggested Git Commit Messages

```bash
git add packages/common/ package.json
git commit -m "feat(common): add error classifier, backoff+jitter retries, DLQ envelope, and replay CLI"

git add services/inventory/src/expiryWorker.ts services/inventory/src/expiryWorker.unit.test.ts
git commit -m "feat(inventory): add race-safe reservation expiry worker with SKIP LOCKED and outbox"

git add services/payment/ docs/plan.md docs/reports/step-05-report.md
git commit -m "feat(payment): add idempotent Razorpay refund worker, migration, DLQ tests, and step 5 report"
```

---

## 5. Next Step Preview (**F2: Checkout & Order Tracking** in `web/`)

Per your playbook order, **F2** comes right after Step 5:
- 10-minute reservation countdown based on the server's `reservationExpiresAt`
- Test payment window (Razorpay Checkout / test-mode flow)
- Single `Idempotency-Key` reused on retry; disable Pay while processing
- Order status polling (`reserved`, `paid`, `confirmed`, `cancelled`, `refunded`) — never marks success from browser alone
- Handle refresh, back button, expiry, and network loss
- Playwright E2E test for one full purchase.

Reply **OK to start F2** when you're ready!
