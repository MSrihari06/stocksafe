# Step 6 Pre-Code Audit — Rate Limiter & Webhook Engine

Audited directly from source on **2026-12-24** (neither sibling repo was modified).

---

## 1. Weaknesses Found in `api-rate-limiter-proxy`

| Severity | Finding | Location | Impact |
| :---: | :--- | :--- | :--- |
| **Critical** | **Spoofable client identity / trivial rate-limit bypass** | `src/limiters/rateLimiter.js:3-22`, `src/app.js:18` | `trust proxy: true` trusts any `X-Forwarded-For`; `extractClientKey` trusts arbitrary `X-API-Key` and unverified `Authorization` headers. Rotating a fake header gives unlimited fresh buckets. |
| **Critical** | **Unauthenticated `/_admin/*` control plane** | `src/app.js:44-48`, `src/routes/admin.js` | Anyone can call `PUT /_admin/rules` to disable limits, `POST /_admin/reset/:key` to clear counters, or dump tenant metrics via `GET /_admin/metrics`. |
| **High** | **No webhook exemption** | `src/config.js:16-29` | Default `/` rule throttles payment gateway webhooks (`POST /webhooks/gateway`) together with customer traffic — risking Razorpay retries & auto-disable. |
| **High** | **Blocking Redis `KEYS` command** | `src/stores/redisStore.js:126` | `this.client.keys(pattern)` can block Redis's single-threaded event loop on large keyspaces (should use cursor-based `SCAN`). |
| **Medium** | **Silent fallback to per-pod `MemoryStore`** | `src/limiters/rateLimiter.js:90-94` | Does not increment `recordStoreError()` or log/alert when Redis fails; with N gateway pods, effective limit silently multiplies by N. |
| **Medium** | **Non-unified error format** | `src/limiters/rateLimiter.js:110-115` | Emits `{ error, rule, algorithm, retryAfterSeconds }` instead of StockSafe's `{ code, message, requestId }`. |
| **Medium** | **Raw upstream error leak on `502`/`504`** | `src/proxy/reverseProxy.js:103` | Exposes `detail: err.message` (internal DNS/host/port details) directly to external clients. |
| **Medium** | **Single upstream & unbounded `MemoryStore` growth** | `src/config.js:33`, `src/stores/memoryStore.js:93` | Routes to one `UPSTREAM_URL` only; sliding-window pruning uses hardcoded 1-hour TTL and no max-key cap under spoofed-IP DDoS. |

---

## 2. Weaknesses Found in `webhook-delivery-engine`

| Severity | Finding | Location | Impact |
| :---: | :--- | :--- | :--- |
| **High** | **Single-node SQLite (`DatabaseSync`)** | `src/db.js:4,129` | Synchronous file-locked DB prevents horizontal scaling across multiple replicas and shares no DLQ state between pods. |
| **High** | **Plaintext endpoint signing secrets at rest** | `src/db.js:14` | `endpoints.secret` is stored unencrypted in SQLite; DB backup exposure leaks all HMAC signing secrets. |
| **Medium** | **Idempotency key does not check payload hash** | `src/db.js:307-314` | Reusing an `Idempotency-Key` with a different `eventType` or `payload` silently returns `200 deduplicated: true` instead of rejecting conflict. |
| **Medium** | **Retries permanent `4xx` responses identically to `5xx`** | `src/worker/deliveryWorker.js:165-199` | Wastes retries on `400`/`401`/`404`/`410` instead of dead-lettering permanent failures immediately (only `408`/`429`/`5xx`/network are transient). |
| **Medium** | **No total count / pagination metadata** | `src/routes/deliveries.js:18` | Returns `{ deliveries, limit, offset }` without `total` count (needed for F3 Admin Dashboard pagination). |
| **Medium** | **Single global API key, no scoping or RBAC** | `src/security/auth.js:26-48` | Fails closed cleanly (`503` if unset), but the same key grants event publishing, endpoint CRUD, secret rotation, and DLQ replay. |
| **Low** | **Non-unified error format** | `src/app.js:29,32` | Returns `{ error: '...' }` instead of `{ code, message, requestId }`. |
| **Note (Good)** | **Strong HMAC & SSRF baseline** | `src/security/signature.js`, `src/security/ssrf.js` | Timestamp-bound `t=<sec>,v1=<hex>` HMAC-SHA256 w/ `timingSafeEqual`, IP pinning, redirect refusal, and comprehensive IPv4/IPv6 CIDR blocking. Note: requires `ALLOW_PRIVATE_ENDPOINTS=true` for local `localhost` demos only. |

---

## 3. Running as Services vs Copying Code

| Dimension | Run as Separate Services | Copy Code into Monorepo |
| :--- | :--- | :--- |
| **Repo reuse & ownership** | Keeps both existing repos intact with zero forked drift | Duplicates code; fixes diverge immediately |
| **Deployment complexity** | 2 extra processes/containers + service URLs & API keys | Fewer deployables |
| **Security hardening** | Harder to patch `rateLimiter.js` spoofable identity without modifying sibling repo | Easy to edit directly in TypeScript |
| **Scaling** | Webhook engine scales independently from order/gateway | Coupled inside one build/runtime |
| **Language/DB consistency** | JS/ESM + SQLite stays isolated behind clean HTTP contract | Requires porting JS/SQLite → TS/PostgreSQL |

### Chosen Integration Approach (Pragmatic Hybrid)

1. **`webhook-delivery-engine` → Run as a separate service** (HTTP API at `WEBHOOK_ENGINE_URL` with `WEBHOOK_ENGINE_API_KEY`, untouched sibling repo). Our `services/order/src/webhookBridge.ts` forwards `OrderStatusChanged` events to `POST /api/events` with `Idempotency-Key: order-status:<eventId>` (one notification per status change, receivers deduplicate by `data.eventId` and verify `X-Webhook-Signature`).
2. **`services/gateway` → Hardened StockSafe edge gateway** implementing the Redis Lua Token Bucket & Sliding Window algorithm pattern directly in strict TypeScript so every critical weakness from `api-rate-limiter-proxy` is fixed at the edge:
   - Verifies JWT **before** deriving client key (`user:<userId>`), otherwise falls back to socket remote IP (never trusts spoofed `X-API-Key`, unverified `Authorization`, or untrusted `X-Forwarded-For`).
   - Strips client-supplied `x-internal-token` so external callers can never invoke internal routes.
   - Stricter limits on `/api/auth/login`, `/api/auth/register`, `POST /api/order/orders`, and `POST /api/payment/payments`.
   - **Exempts `POST /api/payment/webhooks/gateway`** from customer rate limits (protected by Razorpay raw-body HMAC).
   - Emits unified `{ code: 'RATE_LIMITED', message, requestId }` on `429` with `Retry-After` and `RateLimit-*` headers.
   - Falls back to bounded in-memory limiter **and logs/counts store errors** when Redis is down.
   - Forwards untouched raw request bodies so Razorpay webhook signatures verify cleanly end-to-end.
