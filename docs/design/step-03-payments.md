# Step 3 Pre-Code Design — Payments (Razorpay Test Mode)

## 1. Verified Official Razorpay Docs Summary

Checked via web search against `razorpay.com` documentation on **2026-12-24**:

- **Create Order API:** `POST https://api.razorpay.com/v1/orders`
  - Auth: HTTP Basic Auth (`KEY_ID:KEY_SECRET`).
  - Required body fields: `amount` (integer in smallest currency sub-unit, e.g. paise for `INR`), `currency` (ISO 4217 code).
  - Optional: `receipt` (unique internal ref, max 40 chars — we pass `orderId.replaceAll('-', '')`, 32 chars), `notes`.
- **Webhooks:**
  - Signature header: `X-Razorpay-Signature` = hexadecimal `HMAC-SHA256(rawRequestBodyBytes, WEBHOOK_SECRET)`.
  - Note: **Webhook Secret** is configured separately from the API Key Secret in Razorpay Dashboard.
  - Deduplication header: `x-razorpay-event-id` (unique per event).
  - Events: `payment.authorized`, `payment.captured`, `order.paid`, `payment.failed`.
  - **Response SLA:** Return HTTP `2xx` within **5 seconds**. Non-`2xx` or timeout causes exponential-backoff retries for **24 hours**, after which Razorpay auto-disables the webhook endpoint.
  - **Out-of-order warning:** Razorpay explicitly advises handlers to cope with events arriving out of order (e.g., `payment.captured` before `payment.authorized`).

## 2. Payment Flow Diagram

```mermaid
sequenceDiagram
  actor User
  participant Web as Web App
  participant Pay as Payment Service
  participant Ord as Order Service
  participant Rzp as Razorpay API / Checkout

  User->>Web: Click "Pay" on RESERVED order
  Web->>Pay: POST /payments { orderId } + Bearer JWT
  Pay->>Ord: GET /internal/orders/:orderId (X-Internal-Token)
  Ord-->>Pay: { userId, status, totalAmountMinor, currency, reservationExpiresAt }
  Note over Pay: Verify owner, status == RESERVED, not expired.<br/>Claim UNIQUE(order_id) slot in payments.payments (INITIATING).
  Pay->>Rzp: POST /v1/orders { amount, currency, receipt } (5s timeout)
  Rzp-->>Pay: { id: rzp_order_xxx, amount, currency }
  Pay-->>Web: 201 { payment, gateway: { keyId, orderId: rzp_order_xxx, amountMinor, currency } }
  Web->>Rzp: Open Razorpay Checkout (test mode)
  Rzp-->>Web: Browser redirect/callback (IGNORED for order status!)
  Rzp->>Pay: POST /webhooks/gateway (raw body + X-Razorpay-Signature + x-razorpay-event-id)
  Note over Pay: 1. Verify HMAC-SHA256 on exact raw Buffer (timingSafeEqual)<br/>2. Parse & validate JSON; discard card/PII fields<br/>3. Verify amount & currency match stored payment<br/>4. Insert event_id into processed_events atomically
  Pay->>Ord: POST /internal/orders/:orderId/mark-paid
  Ord-->>Pay: { status: PAID } OR { status: CANCELLED, requiresRefund: true }
  Note over Pay: If CANCELLED -> mark payment REFUND_REQUIRED (Step 5 refunds it)
  Pay-->>Rzp: 200 OK (within 5s)
```

## 3. Failure Case Matrix

| Failure Case | Detection | Behavior & Invariant |
| :--- | :--- | :--- |
| **Bad or missing webhook signature** | `HMAC-SHA256(rawBody, webhookSecret)` mismatch via `timingSafeEqual` | Reject `400 INVALID_SIGNATURE` before parsing JSON or touching DB; never marks order paid |
| **Missing `x-razorpay-event-id`** | Header validation | Reject `400 VALIDATION_ERROR` so events cannot bypass deduplication |
| **Replayed webhook (5× duplicate, serial or concurrent)** | `INSERT ... INTO payments.processed_events ON CONFLICT (event_id) DO NOTHING` | 1st event processes once; repeats 2–5 return `200 { status: "already_processed" }` with zero DB or order changes |
| **Wrong amount or currency in webhook** | Compare `entity.amount !== payment.amountMinor \|\| entity.currency !== payment.currency` | Do **not** capture payment or mark order paid; reject `400 PAYMENT_AMOUNT_MISMATCH` |
| **Browser redirect spoofing success** | No endpoint lets browser mark an order paid | Only verified `POST /webhooks/gateway` transitions `payments` / `orders` to paid |
| **Gateway timeout / 5xx on `POST /payments`** | `AbortSignal.timeout(5000)` / non-2xx from Razorpay | Delete `INITIATING` placeholder row; return `503 GATEWAY_TIMEOUT` / `SERVICE_UNAVAILABLE`; retry works cleanly |
| **Double-click on Pay (concurrent `POST /payments`)** | `UNIQUE (order_id)` slot claim (`INITIATING` -> `CREATED`) | Winning call creates 1 Razorpay order; concurrent duplicate returns `409 PAYMENT_IN_PROGRESS`; subsequent calls return existing `200` gateway order |
| **Out-of-order `payment.captured` before `payment.authorized`** | Payment state machine | `CREATED -> CAPTURED` (and `FAILED -> CAPTURED`) allowed directly; later `payment.authorized` sees `CAPTURED` and is safely ignored |
| **Out-of-order `payment.failed` after `payment.captured`** | Payment state machine | Terminal-ish states (`CAPTURED`, `REFUND_REQUIRED`, `REFUNDED`) never downgrade to `FAILED` |
| **Duplicate capture (`payment.captured` + `order.paid`)** | Distinct `event_id`s for same payment | 1st transitions to `CAPTURED` and calls `mark-paid`; 2nd records `event_id`, sees already `CAPTURED`, makes zero extra state changes |
| **Late payment success after order `CANCELLED` / expiry** | `POST /internal/orders/:id/mark-paid` returns `{ requiresRefund: true }` | Order stays `CANCELLED`; payment becomes `REFUND_REQUIRED` (queued for Step 5 automatic refund) |
| **Order not `RESERVED` or already expired when paying** | Check `order.status === 'RESERVED'` and `reservationExpiresAt > now` | Reject `409 INVALID_ORDER_STATE_TRANSITION` or `409 RESERVATION_EXPIRED` |
| **Cross-user `POST /payments` attempt** | `order.userId !== req.auth.userId` | Return `404 NOT_FOUND` (no ID leak) |
| **Unknown payment / `provider_order_id` on webhook** | Lookup in `payments.payments` | Return `200 { status: "ignored_unknown_order" }` so Razorpay does not disable the webhook for unrelated events, without mutating any state |
| **Card data / secrets exposure** | Allowlist parser + logger redaction | Discard `card`/`vpa`/`email`/`contact` fields immediately; redact secrets/signatures in logs; never store card data |
