# StockSafe Benchmark & Reliability Results

> **Status:** Template only — **all measured numbers are intentionally left blank** until executed against a live PostgreSQL + Redis + Redpanda environment. Never fill these in with estimates.

## 1. Test Environment / Machine Details

| Field | Value |
| :--- | :--- |
| **OS** | Windows |
| **CPU** | 12 logical processors |
| **RAM** | 15.6 GB |
| **Node.js** | `v24.21.0` |
| **npm** | `11.19.0` |
| **PostgreSQL version / host** | `___` |
| **Redis version / host** | `___` |
| **Redpanda / Kafka version / host** | `___` |
| **Deployment region (if cloud)** | `___` |
| **Run date (UTC)** | `___` |

## 2. Test Settings

| Test | Settings |
| :--- | :--- |
| **500-buyer stock contention** (`tests/step2-concurrency.integration.test.ts`) | 500 concurrent buyers, 100 initial stock, 3 rounds |
| **k6 order placement load test** (`tests/load/orders.k6.js`) | `VUS=100`, `DURATION=30s`, `sleep=0.05s`, target `p95 < 300ms` |
| **Chaos kill-each-service test** (`tests/chaos/kill-services.ps1` / `.sh`) | Kill each of 5 services for `3s` mid-order, restart, run `verify-consistency.ts` |

## 3. Measured Results *(leave blank until measured)*

| Metric | Target | Measured Value | Pass / Miss | Notes |
| :--- | :---: | :---: | :---: | :--- |
| **Oversold units** (500 buyers / 100 stock) | `0` | `___` | `___` | |
| **Successful reservations per round** | `100` (all 3 rounds) | `___` | `___` | |
| **Double charges** (`payments` uniqueness check) | `0` | `___` | `___` | |
| **Order placement p50 latency (ms)** | — | `___` | — | |
| **Order placement p95 latency (ms)** | `< 300 ms` | `___` | `___` | Report honestly if missed |
| **Order placement p99 latency (ms)** | — | `___` | — | |
| **Throughput (RPS)** | — | `___` | — | |
| **Unexpected 5xx error count (k6)** | `0` | `___` | `___` | |
| **Stuck expired orders after chaos test** | `0` | `___` | `___` | |
| **Stuck outbox rows (>5 min unpublished)** | `0` | `___` | `___` | |
| **Consumer lag peak (messages)** | — | `___` | — | |
| **Dead-letter count (`stocksafe.dlq.v1`)** | `0` (normal traffic) | `___` | `___` | |

## 4. Honest Misses & Follow-Ups

- `___`
