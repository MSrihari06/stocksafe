# F1 Completion Report — Shop & Login (`web/`)

**Date:** 2026-12-24  
**Scope:** Frontend F1 (after Step 2) — React + TypeScript + Vite storefront  
**Status:** Done (typecheck, production build, and tests passing)

---

## 1. What Was Built (Playbook Checklist)

| Requirement | Status | Implementation |
| :--- | :---: | :--- |
| React + TypeScript + Vite in `web/` | Done | [web/package.json](../../web/package.json), [web/tsconfig.json](../../web/tsconfig.json), [web/vite.config.ts](../../web/vite.config.ts), [web/index.html](../../web/index.html) |
| Pages: register, login, product list, product detail, cart, my orders | Done | `RegisterPage`, `LoginPage`, `ProductListPage`, `ProductDetailPage`, `CartPage`, `OrdersPage` under [web/src/pages/](../../web/src/pages/) |
| React Router & TanStack Query | Done | [web/src/App.tsx](../../web/src/App.tsx) (`BrowserRouter`, `QueryClientProvider`, `useQuery`, `useMutation`) |
| Loading, empty, error (+ retry), and sold-out states | Done | Implemented across product list, product detail, cart, and my orders |
| Mobile-responsive & keyboard-accessible | Done | Mobile-first CSS grid ([web/src/styles.css](../../web/src/styles.css)), skip-to-content link, visible `:focus-visible` outlines, semantic landmarks & labels, `aria-live` / `role="alert"`, `aria-expanded` |
| Explain token storage & security trade-off | Done | Documented in [web/README.md](../../web/README.md) and [web/src/auth/AuthContext.tsx](../../web/src/auth/AuthContext.tsx) |
| Test login and placing an order | Done | [web/src/app.test.tsx](../../web/src/app.test.tsx) (login error + success, sold-out, place order w/ `Authorization` + `Idempotency-Key`, empty + error/retry) |

---

## 2. Token Storage & Security Trade-Off (Interview Defense)

- **Chosen for F1:** `window.sessionStorage` holds the short-lived (`15m`) JWT.
- **Why:** Survives same-tab refreshes (important for F2's countdown/checkout recovery), isolates sessions per tab, and clears automatically when the tab closes — narrower exposure than `localStorage`.
- **Honest security trade-off:** Any JS-readable storage (`sessionStorage` or `localStorage`) is vulnerable to token theft if an attacker executes XSS.
- **Stronger production alternative:** Issue an **`HttpOnly; Secure; SameSite=Lax` cookie** from the auth/gateway service (immune to `document.cookie` / XSS reads, paired with CSRF token or strict `SameSite` policy), or keep the short-lived access token in React memory only backed by an `HttpOnly` refresh cookie.
- Cart data in `localStorage` holds non-sensitive IDs/quantities/preview prices only; `CartPage` sends `{ items: [{ productId, quantity }] }` and never trusts client prices.

---

## 3. Verification Results (Honest Log)

| Command | Result | Details |
| :--- | :---: | :--- |
| `npm --prefix web run typecheck` | PASS (`exit 0`) | Strict TypeScript (`noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`) |
| `npm --prefix web run build` | PASS (`exit 0`) | Vite production bundle built in `1.58s` (`327.04 kB` / `101.69 kB` gzip JS) |
| `npm --prefix web test` | PASS (`exit 0`) | **1 test file, 3/3 tests passed** (`1.41s`) |

### Gaps & Audit Notes
- **Manual browser click-through** against live backend + PostgreSQL has not been run yet (PostgreSQL is not running locally).
- **`npm --prefix web audit`:** reported **5 dev-only advisories** (`vitest`, `@vitest/mocker`, `tinypool`, `jsdom`/`parse5`) and **0 runtime advisories** in `react`, `react-dom`, `react-router-dom`, or `@tanstack/react-query`.

---

## 4. Design Choices & Alternatives

1. **Vite dev proxy (`/api/auth`, `/api/inventory`, `/api/order`) instead of wildcard CORS:** Avoids weakening backend CORS rules during local dev and prepares cleanly for Step 6's reverse-proxy gateway. *Alternative:* Enable CORS per service with an explicit origin allowlist (`http://localhost:5173`).
2. **Standalone `web/package.json` instead of root npm workspace hoisting:** Keeps DOM/React/jsdom types isolated from Node.js backend services and speeds up CI job caching. *Alternative:* Single workspace with `pnpm` / Turborepo strict dependency isolation.
3. **Stable `Idempotency-Key` ref reset only on cart-content change or order success:** Safely reuses the same key across user retries of the same purchase attempt (also sets up F2 cleanly). *Alternative:* Generating a new UUID on every click — breaks double-click and retry idempotency.

---

## 5. Suggested Git Commit Message

```bash
git add web/ .github/workflows/ci.yml README.md docs/plan.md docs/reports/f1-report.md
git commit -m "feat(web): add F1 React storefront, auth flow, cart, orders, and tests"
```

---

## 6. Next Step Preview (Step 3: Payments)

Before coding **Step 3 (Payments)**, the playbook requires:
1. Choosing **Stripe** or **Razorpay** (test mode).
2. Checking the **current official docs** (or honestly stating if unreachable).
3. Drawing the payment flow diagram and listing every failure case (bad signature, replayed event, wrong amount, timeout, double-click Pay, payment success after cancellation).

Please reply with **Stripe** or **Razorpay** and **OK to start Step 3**!
