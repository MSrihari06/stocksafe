# Step 4 Completion Report — Kafka, Saga & Transactional Outbox

**Date:** 2026-12-24  
**Scope:** Step 4 (Sequence diagrams, topic table, versioned events, saga orchestrator, outbox & relay, manual-commit idempotent consumers, deployment & cost guide)  
**Status:** Built & local checks green (**47/47 unit tests passing**); live Kafka/Redpanda, PostgreSQL integration, and cloud deployment check pending broker/env setup

---

## 1. Pre-Code Design & Deployment Guide

- **Sequence diagrams (success, payment failure, timeout/late payment) + Topic/Event/Producer/Consumer table:** [docs/design/step-04-kafka-saga-outbox.md](../design/step-04-kafka-saga-outbox.md)
- **Deployment walkthrough & cost checklist:** [docs/deployment-guide.md](../deployment-guide.md)

---

## 2. What Was Built (Playbook Checklist)

| Requirement | Status | Implementation |
| :--- | :---: | :--- |
| Versioned event schemas (`eventId`, `orderId`, `type`, `version: 1`, `occurredAt`, `payload`) | Done | [packages/events/src/index.ts](../../packages/events/src/index.ts) (12 event types across 4 domain topics + `stocksafe.dlq.v1`) |
| Order service orchestrates the saga | Done | [services/order/src/sagaHandler.ts](../../services/order/src/sagaHandler.ts) |
| Outbox table & publisher; `processed_events` in every consumer | Done | [002_create_outbox_and_processed_events.sql](../../services/order/migrations/002_create_outbox_and_processed_events.sql), [inventory migration](../../services/inventory/migrations/002_create_outbox_and_processed_events.sql), [payment outbox](../../services/payment/migrations/002_create_outbox.sql), [packages/common/src/outbox.ts](../../packages/common/src/outbox.ts), [packages/common/src/kafka.ts](../../packages/common/src/kafka.ts) |
| Data change and outbox row share one transaction | Done | `insertOutboxEvent(client, schema, ...)` wired inside `orders.repository.ts` (`markOrderReservedAndCompleteKey`, `markOrderPaid`) and all saga handlers |
| Use `orderId` as message key | Done | `message_key = event.orderId`, passed as Kafka `key` in `OutboxRelay` |
| Assume at-least-once delivery & commit offsets only after work is saved | Done | [packages/common/src/consumer.ts](../../packages/common/src/consumer.ts) + `autoCommit: false` + manual `commitOffsets` in [packages/common/src/kafka.ts](../../packages/common/src/kafka.ts) |
| Tests: duplicate event, consumer crash before commit, Kafka down during order | Done | [saga.unit.test.ts](../../services/order/src/saga.unit.test.ts), [inventory saga test](../../services/inventory/src/saga.unit.test.ts), [events test](../../packages/events/src/events.unit.test.ts), [step4-outbox.integration.test.ts](../../tests/step4-outbox.integration.test.ts) |

---

## 3. Verification Results (Honest Log)

### Executed and Passed Locally
- `npm run format:check`: **PASS** (`exit 0`)
- `npm run lint`: **PASS** (`exit 0`)
- `npm run typecheck`: **PASS** (`exit 0`)
- `npm run build`: **PASS** (`exit 0`)
- `npm test`: **8 test files, 47/47 unit tests passed** (run confirmed right after final type edit)

### Not Executed Locally (Honest Gaps)
- `tests/step4-outbox.integration.test.ts` and `npm run migrate` — PostgreSQL not running locally yet.
- Live Redpanda/Kafka broker publish/consume and cloud deployment check (*"one order completes end to end on the deployed system"*) — pending your broker/cloud provisioning using [docs/deployment-guide.md](../deployment-guide.md).

---

## 4. Design Choices & Alternatives (Interview Defense)

1. **Orchestration (order service owns saga transitions) vs Choreography:** One place (`OrderSagaHandler`) shows the entire lifecycle (`PENDING → RESERVED → PAID → CONFIRMED`, late payment → `RefundRequested`). *Alternative:* Choreography — lower coupling to `order`, harder to trace/debug stuck orders during incidents.
2. **Polling transactional outbox (`FOR UPDATE SKIP LOCKED`) instead of direct publish after commit:** Eliminates the dual-write bug where DB commits while Kafka is down. *Alternative:* CDC via Debezium + Kafka Connect — lower polling overhead and near-real-time tail latency, higher operational complexity.
3. **Partition key = `orderId`:** Guarantees per-order event ordering within a partition while still spreading different orders across partitions. *Alternative:* Random/round-robin keys — better raw skew balance, breaks causal ordering (`StockConfirmed` can arrive before `PaymentCaptured`).
4. **Manual offset commits (`autoCommit: false`) + `processed_events` in same DB transaction:** Survives crashes both before DB commit (redelivered and retried) and after DB commit before offset commit (deduplicated, offset committed on retry). *Alternative:* Auto-commit — risks silent message loss if the process crashes right after polling.

---

## 5. Suggested Git Commit Messages

```bash
git add docs/design/step-04-kafka-saga-outbox.md docs/deployment-guide.md
git commit -m "docs(saga): add sequence diagrams, topic table, and deployment cost guide"

git add packages/events/ packages/common/ package.json package-lock.json
git commit -m "feat(events): add versioned v1 schemas, outbox relay, manual-commit consumer, and KafkaJS"

git add services/order/ services/inventory/ services/payment/ tests/step4-outbox.integration.test.ts docs/plan.md docs/reports/step-04-report.md
git commit -m "feat(saga): implement outbox migrations, orchestrator handlers, and reliability tests"
```

---

## 6. Next Step Preview (Step 5: Expiry, Refunds & Retries)

Builds:
- Race-safe reservation expiry worker (two workers cannot release the same stock twice)
- Idempotent Razorpay refund execution for `REFUND_REQUIRED` payments (payment received after expiry)
- Retry classifier (temporary → exponential backoff + jitter; permanent → `stocksafe.dlq.v1`)
- Dead-letter replay CLI command
- Tests: payment & expiry racing simultaneously, refund call fails, worker crashes halfway, DLQ replay.

Reply **OK to start Step 5**!
