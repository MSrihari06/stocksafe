# F2 Completion Report — Checkout & Order Tracking

**Date:** 2026-12-24  
**Scope:** Frontend F2 (after Step 5) — 10-min server-derived countdown, test payment window, persisted `Idempotency-Key`, polling statuses (`reserved`, `paid`, `confirmed`, `cancelled`, `refunded`), offline/refresh/expiry handling, Playwright E2E  
**Status:** Built & unit/build checks green (**56/56 backend, 5/5 web**); Playwright browser run pending `chromium_headless_shell-1260` download or CI push

---

## 1. What Was Built (Playbook Checklist)

| Requirement | Status | Implementation |
| :--- | :---: | :--- |
| 10-min reservation countdown based on server expiry time | Done | [OrderCheckoutPage.tsx](../../web/src/pages/OrderCheckoutPage.tsx) (`reservationExpiresAt - nowMs`, survives refresh & back button) |
| Test payment window | Done | Explicit Razorpay Test Payment Window panel (zero card fields in our DOM; clearly states browser never marks paid) |
| One `Idempotency-Key` per purchase attempt reused on retry | Done | Persisted in `sessionStorage` per cart signature in [CartPage.tsx](../../web/src/pages/CartPage.tsx); cleared only on order creation or cart reset |
| Disable Pay while processing | Done | `disabled={payMutation.isPending \|\| isOffline \|\| isExpired}` |
| Order status polling (`reserved`, `paid`, `confirmed`, `cancelled`, `refunded`) | Done | TanStack Query `refetchInterval: 2500` on `GET /api/order/orders/:id` + new user-scoped `GET /payments/orders/:orderId` ([services/payment/src/app.ts](../../services/payment/src/app.ts)) |
| Never mark success from browser alone | Done | Test window leaves status `RESERVED` until polled server responses transition `PAID` → `CONFIRMED` |
| Handle refresh, back button, expiry, network loss | Done | `online`/`offline` listeners, `ApiError` retry UI, expired timer disables Pay, refresh re-reads server truth |
| Playwright E2E for one full purchase | Done (not yet executed locally) | [web/playwright.config.ts](../../web/playwright.config.ts), [web/e2e/full-purchase.spec.ts](../../web/e2e/full-purchase.spec.ts) (API-mocked browser E2E, also wired into [ci.yml](../../.github/workflows/ci.yml)) |

---

## 2. Verification Results (Honest Log)

- Backend `format:check` / `lint` / `typecheck` / `build`: **PASS** (`exit 0`)
- Backend `npm test`: **11 test files, 56/56 unit tests passed** (`1.87s`)
- Web `typecheck`: **PASS** (`exit 0`)
- Web `build`: **PASS** (`809ms`, `334.70 kB` / `103.47 kB` gzip JS)
- Web `test`: **1 test file, 5/5 tests passed** (`1.33s` — covers login error/success, sold-out, order placement + test payment window, `REFUNDED` badge, expired hold hiding Pay, empty + error/retry)
- Web `test:e2e`: **Not completed locally** — Playwright expected `chromium_headless_shell-1260` which is not installed under `%LOCALAPPDATA%\ms-playwright` yet. Run `npx --prefix web playwright install chromium && npm --prefix web run test:e2e` (or push to GitHub Actions CI).

---

## 3. Suggested Git Commit Message

```bash
git add services/payment/src/paymentService.ts services/payment/src/app.ts
git commit -m "feat(payment): add owner-scoped GET /payments/orders/:orderId endpoint"

git add web/ .github/workflows/ci.yml docs/plan.md docs/reports/f2-report.md
git commit -m "feat(web): add F2 checkout countdown, status polling, persisted idempotency key, and Playwright E2E"
```

---

## 4. Next Step Preview (Step 6: Rate Limiter & Webhooks)

Your sibling repos already exist locally:
- `E:/project/api-rate-limiter-proxy`
- `E:/project/webhook-delivery-engine`

Per the playbook, **before coding Step 6**, I will:
1. Read both repos thoroughly in full.
2. Report their **security/reliability weaknesses**.
3. Compare **running them as separate services vs copying their code**.
4. Wait for your OK on the integration approach before wiring them into `services/gateway` and order status events!

Reply **OK to start Step 6 audit** when you're ready!
