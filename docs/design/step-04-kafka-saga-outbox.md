# Step 4 Pre-Code Design — Kafka, Saga & Transactional Outbox

## 1. Topics, Events, Producers & Consumers

All messages use **`orderId`** as the Kafka partition key so all events for a given order land on the same partition and preserve ordering within a partition.

| Topic | Event `type` (`version: 1`) | Producer | Consumer(s) | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| `stocksafe.orders.commands.v1` | `ReserveStockRequested` | `order` | `inventory` | Request atomic multi-item stock reservation |
| `stocksafe.orders.commands.v1` | `ConfirmStockRequested` | `order` | `inventory` | Convert `reserved_qty` → `sold_qty` after payment |
| `stocksafe.orders.commands.v1` | `ReleaseStockRequested` | `order` | `inventory` | Release `reserved_qty` back to `available_qty` on cancel/expiry |
| `stocksafe.orders.commands.v1` | `RefundRequested` | `order` | `payment` | Trigger idempotent refund after late payment on cancelled order |
| `stocksafe.inventory.events.v1` | `StockReserved` | `inventory` | `order` | Stock locked for 10 min with server price snapshots |
| `stocksafe.inventory.events.v1` | `StockReservationFailed` | `inventory` | `order` | Insufficient stock or missing/inactive product |
| `stocksafe.inventory.events.v1` | `StockConfirmed` | `inventory` | `order` | Stock permanently moved to `sold_qty` |
| `stocksafe.inventory.events.v1` | `StockReleased` | `inventory` | `order` | Reserved stock returned to `available_qty` |
| `stocksafe.payment.events.v1` | `PaymentCaptured` | `payment` | `order` | Verified gateway webhook confirmed money capture |
| `stocksafe.payment.events.v1` | `PaymentFailed` | `payment` | `order` | Gateway reported failed payment attempt |
| `stocksafe.payment.events.v1` | `RefundCompleted` | `payment` | `order` | Gateway refund completed (Step 5) |
| `stocksafe.orders.events.v1` | `OrderStatusChanged` | `order` | `webhook` bridge (Step 6) | One event per order status change for signed outbound webhooks |
| `stocksafe.dlq.v1` | *(any poisoned envelope)* | consumers (Step 5) | replay CLI / admin UI | Dead-letter topic for permanent failures |

Every envelope carries `{ eventId, orderId, type, version, occurredAt, payload }`.

## 2. Saga Sequence — Happy Path (Success)

```mermaid
sequenceDiagram
  participant Ord as Order Service (Orchestrator)
  participant Inv as Inventory Service
  participant Pay as Payment Service
  participant K as Kafka / Redpanda

  Ord->>Ord: Create order PENDING + outbox(ReserveStockRequested)
  Ord->>K: Publish (key=orderId)
  K->>Inv: ReserveStockRequested
  Inv->>Inv: Atomic stock UPDATE + processed_events + outbox(StockReserved)
  Inv->>K: Publish (key=orderId)
  K->>Ord: StockReserved
  Ord->>Ord: PENDING -> RESERVED + processed_events + outbox(OrderStatusChanged)
  Pay->>Pay: Verified Razorpay webhook + outbox(PaymentCaptured)
  Pay->>K: Publish (key=orderId)
  K->>Ord: PaymentCaptured
  Ord->>Ord: RESERVED -> PAID + outbox(ConfirmStockRequested, OrderStatusChanged)
  K->>Inv: ConfirmStockRequested
  Inv->>Inv: reserved->sold + CONSUMED + outbox(StockConfirmed)
  K->>Ord: StockConfirmed
  Ord->>Ord: PAID -> CONFIRMED + outbox(OrderStatusChanged)
```

## 3. Saga Sequence — Payment Failure

```mermaid
sequenceDiagram
  participant Pay as Payment Service
  participant K as Kafka / Redpanda
  participant Ord as Order Service (Orchestrator)

  Pay->>Pay: Verified payment.failed webhook + outbox(PaymentFailed)
  Pay->>K: Publish (key=orderId)
  K->>Ord: PaymentFailed
  Note over Ord: Recoverable attempt failure:<br/>Record event in processed_events.<br/>Keep order RESERVED so buyer can retry<br/>before the 10-minute expiry window.
```

## 4. Saga Sequence — Reservation Timeout & Late Payment

```mermaid
sequenceDiagram
  participant Exp as Expiry Worker (Step 5)
  participant Ord as Order Service (Orchestrator)
  participant Inv as Inventory Service
  participant Pay as Payment Service
  participant K as Kafka / Redpanda

  Exp->>Ord: Reservation expired -> RESERVED -> CANCELLED
  Ord->>Ord: Same TX: outbox(ReleaseStockRequested, OrderStatusChanged)
  K->>Inv: ReleaseStockRequested
  Inv->>Inv: ACTIVE -> RELEASED, reserved->available + outbox(StockReleased)
  Note over Pay: Late payment.captured arrives after cancellation
  Pay->>K: PaymentCaptured (key=orderId)
  K->>Ord: PaymentCaptured
  Ord->>Ord: Order already CANCELLED (stays CANCELLED!) + outbox(RefundRequested)
  K->>Pay: RefundRequested
  Pay->>Pay: Mark payment REFUND_REQUIRED (Step 5 refunds idempotently)
```
