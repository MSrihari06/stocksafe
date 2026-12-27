# Step 3 Completion Report — Payments (Razorpay Test Mode)

**Date:** 2026-12-24  
**Scope:** Step 3 (Official docs check, payment flow & failure matrix, `POST /payments`, `POST /webhooks/gateway`, `payments` & `processed_events`)  
**Status:** Built & local checks green (**40/40 backend unit tests passing**); live PostgreSQL & Razorpay test-mode webhook delivery pending env/keys

---

## 1. Pre-Code Docs & Design

- Official Razorpay docs checked on **2026-12-24** via web search (`POST /v1/orders`, `X-Razorpay-Signature` HMAC-SHA256 on raw bytes, separate Webhook Secret, `x-razorpay-event-id`, 5-second `2xx` SLA, 24-hour exponential retry + auto-disable).
- Flow sequence diagram and complete failure-case matrix saved in [docs/design/step-03-payments.md](../design/step-03-payments.md) **before coding**.

---

## 2. What Was Built (Playbook Checklist)

| Requirement | Status | Implementation |
| :--- | :---: | :--- |
| `POST /payments` for a `RESERVED` order | Done | [services/payment/src/app.ts](../../services/payment/src/app.ts), [services/payment/src/paymentService.ts](../../services/payment/src/paymentService.ts) |
| `POST /webhooks/gateway` | Done | Mounted with `express.raw({ type: 'application/json' })` **before** `express.json()` |
| Tables: `payments`, `processed_events` | Done | [001_create_payment_tables.sql](../../services/payment/migrations/001_create_payment_tables.sql) (`payments` schema) |
| Amount & currency come from stored order | Done | Fetches authoritative order via `GET /internal/orders/:id`; `.strict()` rejects client-supplied `amount`/`currency` |
| Verify signature on raw request body | Done | [services/payment/src/signature.ts](../../services/payment/src/signature.ts) — `timingSafeEqual` on exact raw `Buffer` |
| Browser redirect never marks order paid | Done | No browser confirmation endpoint exists; only verified server webhook triggers `mark-paid` |
| Handle duplicate, late, and out-of-order webhooks | Done | `processed_events` PK dedupe; ignores downgrades after `CAPTURED`/`REFUND_REQUIRED`/`REFUNDED`; late payment after `CANCELLED` marks `REFUND_REQUIRED` |
| Never store card data or log secrets | Done | Allowlist Zod schema strips `card`/`vpa`/`email`/`contact`; logger redacts webhook secrets, key secrets, signatures, card/CVV/PAN |
| Required tests: bad signature, 5× replay, wrong amount, timeout, double-click Pay, success after cancellation | Done | [payment.unit.test.ts](../../services/payment/src/payment.unit.test.ts) + [payment.integration.test.ts](../../services/payment/test/payment.integration.test.ts) |

---

## 3. Verification Results (Honest Log)

### Executed and Passed Locally

| Command | Result | Details |
| :--- | :---: | :--- |
| `npm run lint` | PASS (`exit 0`) | 0 errors, 0 warnings |
| `npm run typecheck` | PASS (`exit 0`) | `tsc -b` + `tsconfig.tests.json --noEmit` |
| `npm run build` | PASS (`exit 0`) | Built all 7 workspace projects including `@stocksafe/payment-service` |
| `npm test` | PASS (`exit 0`) | **5 test files, 40/40 tests passed** (`6` common, `15` auth, `4` inventory, `7` order, `8` payment) in `1.41s` |

### Not Executed Locally (Honest Gaps)
- `npm run migrate` (now includes `payment`) and `npm run test:integration` (`payment.integration.test.ts` concurrent 5× replay against real PostgreSQL) — pending PostgreSQL setup or GitHub Actions CI run.
- Live Razorpay test-mode HTTP call (`https://api.razorpay.com/v1/orders`) and real Dashboard webhook delivery — requires your Razorpay test keys in `.env` (not committed).

---

## 4. Design Choices & Alternatives (Interview Defense)

1. **`UNIQUE (order_id)` slot in `INITIATING` state before calling Razorpay:** Guarantees two simultaneous Pay clicks cannot create two gateway orders, without holding a DB row lock open during external network I/O. *Alternative:* Holding `SELECT ... FOR UPDATE` open during the HTTP call to Razorpay — exhausts Postgres connection pool under gateway slowness.
2. **Webhook `processed_events` insert + `markOrderPaid` call inside the same DB transaction:** If `order` is temporarily unreachable (`503`), rolling back lets Razorpay's retry re-drive `markOrderPaid` cleanly rather than swallowing the event and leaving the order stuck in `RESERVED`. *Alternative:* Commit `processed_events` first and publish to Kafka outbox — **this is exactly what Step 4 upgrades to**, avoiding cross-service HTTP latency inside the 5s webhook window!
3. **`REFUND_REQUIRED` state when payment captures after cancellation:** Keeps order state immutable (`CANCELLED`) and gives Step 5's refund worker an explicit, idempotent work item. *Alternative:* Re-opening a `CANCELLED` order — risks overselling stock that was already released to another buyer!
4. **Separate `RAZORPAY_WEBHOOK_SECRET` vs `RAZORPAY_KEY_SECRET`:** Matches Razorpay's real security model and limits blast radius if one credential rotates. *Alternative:* Single shared secret — wrong for Razorpay and breaks signature validation.
5. **Allowlist Zod parsing for webhooks:** Drops PII/card fields immediately after signature check. *Alternative:* Storing full raw webhook JSON in Postgres — useful for debugging, but creates PCI/PII liability if sensitive fields ever appear.

---

## 5. Suggested Git Commit Messages

```bash
git add docs/design/step-03-payments.md
git commit -m "docs(payment): document Razorpay flow, official docs notes, and failure matrix"

git add packages/common/ services/order/ .env.example package.json
git commit -m "feat(order): add internal order read and mark-paid endpoints plus payment error codes"

git add services/payment/ README.md docs/plan.md docs/reports/step-03-report.md
git commit -m "feat(payment): implement Razorpay orders, raw-body webhooks, idempotency, and tests"
```

---

## 6. Next Step Preview (Step 4: Kafka, Saga & Outbox)

Per your playbook, Step 4 requires **before coding**:
- Sequence diagrams for **success**, **payment failure**, and **timeout**
- Full table of **topic, event schema (`eventId`, `orderId`, `type`, `occurredAt`), producer, consumer**
- Versioned schemas in `packages/events`, transactional outbox + publisher, `processed_events` in every consumer, manual offset commits after DB save, tests (duplicate event, consumer crash before commit, Kafka down during order), and deployment + cost checklist.

Reply **OK to start Step 4** whenever you're ready!
