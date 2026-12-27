# Step 6 Completion Report — Rate Limiter & Webhooks

**Date:** 2026-12-24  
**Scope:** Step 6 (Full audit of `api-rate-limiter-proxy` & `webhook-delivery-engine`, service-vs-copy comparison, hardened `services/gateway`, `WebhookBridge` for order status events, tests)  
**Status:** Built & local checks green (**13 test files, 62/62 backend unit tests passing**); live Redis & `webhook-delivery-engine` end-to-end run pending local services

---

## 1. Audit & Architecture Decision

Full line-referenced audit of both sibling repos (untouched) and running-as-services vs copying-code comparison saved in [docs/design/step-06-rate-limiter-webhooks.md](../design/step-06-rate-limiter-webhooks.md).

Key vulnerabilities caught in `api-rate-limiter-proxy`:
- Spoofable client identity (`X-API-Key`, unverified `Authorization`, `trust proxy: true` + `X-Forwarded-For`)
- Unauthenticated `/_admin/*` control plane
- No exemption for payment gateway webhooks
- Blocking Redis `KEYS` command and silent memory fallback without error counters

Key weaknesses caught in `webhook-delivery-engine`:
- Single-node SQLite (`DatabaseSync`), plaintext endpoint signing secrets, missing payload hash check on idempotency key, retrying permanent `4xx` responses, missing `total` pagination count, and single global API key.

**Decision:** Keep `webhook-delivery-engine` untouched as a separate HTTP service (strong HMAC + SSRF baseline) and harden StockSafe's edge gateway (`services/gateway`) directly in strict TypeScript reusing the atomic Redis Lua sliding-window script.

---

## 2. What Was Built (Playbook Checklist)

| Requirement | Status | Implementation |
| :--- | :---: | :--- |
| All client traffic routes through limiter | Done | [services/gateway/src/app.ts](../../services/gateway/src/app.ts) (`/api/auth`, `/api/inventory`, `/api/order`, `/api/payment`, raw-body forwarding, strips `x-internal-token`, blocks `/internal/*`) |
| Stricter limits on login, orders, payments | Done | [services/gateway/src/rateLimiter.ts](../../services/gateway/src/rateLimiter.ts) (`login`/`register` `10/60s`, `POST /orders` `15/60s`, `POST /payments` `10/60s`, default `120/60s`) |
| Client identity cannot be faked with headers | Done | Verifies JWT signature/iss/aud/exp before using `user:<sub>`; otherwise uses `req.ip` governed by explicit `TRUST_PROXY_HOPS` (default `0`) |
| Gateway webhook NOT blocked by customer limits | Done | `POST /api/payment/webhooks/gateway` explicitly exempted (`gateway-webhook-exempt;exempt`) |
| Order status events sent to webhook engine (1 per transition, dedupable) | Done | [services/order/src/webhookBridge.ts](../../services/order/src/webhookBridge.ts) (`Idempotency-Key: order-status:<eventId>`, `eventType: order.<status>`) + `verifyOutboundWebhookSignature` |
| Tests: 429, Redis down, receiver down, signature check | Done | [gateway.unit.test.ts](../../services/gateway/src/gateway.unit.test.ts), [webhookBridge.unit.test.ts](../../services/order/src/webhookBridge.unit.test.ts) |

---

## 3. Verification Results (Honest Log)

- `npm run format:check`: **PASS** (`exit 0`)
- `npm run lint`: **PASS** (`exit 0`)
- `npm run typecheck`: **PASS** (`exit 0`)
- `npm run build`: **PASS** (`exit 0`, production files unchanged after test type edits)
- `npm test`: **13 test files, 62/62 unit tests passed**

### Not Executed Locally
- Live Redis Lua execution against Redis 7 (Redis not installed locally yet).
- Live HTTP forwarding from `WebhookBridge` to running `webhook-delivery-engine` process (`ALLOW_PRIVATE_ENDPOINTS=true` needed only for local loopback receiver demos).

---

## 4. Suggested Git Commit Messages

```bash
git add docs/design/step-06-rate-limiter-webhooks.md
git commit -m "docs(step6): audit rate-limiter and webhook repos and compare service vs copy"

git add packages/common/src/errors.ts .env.example package.json package-lock.json services/gateway/
git commit -m "feat(gateway): add hardened anti-spoof rate limiter proxy with webhook exemption and Redis fallback"

git add services/order/src/webhookBridge.ts services/order/src/webhookBridge.unit.test.ts README.md docs/plan.md docs/reports/step-06-report.md
git commit -m "feat(order): add webhook delivery bridge, signature verifier, tests, and step 6 report"
```

---

## 5. Next Step Preview (**F3: Admin Dashboard** in `web/`)

Per your playbook order, **F3** comes right after Step 6:
- Admin pages for **products**, **stock**, **orders**, and **failed notifications** with a **replay button**
- Server-enforced admin role on every route (hiding UI buttons is not enough!)
- Search, pagination, and a **confirmation step before replay**.

Reply **OK to start F3** when you're ready!
