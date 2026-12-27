# StockSafe Web Storefront (`web/`)

React + TypeScript + Vite storefront built for **F1 (Shop and Login)**.

## Pages

- `/` (and `/products`) — Paginated product catalog with loading, empty, error/retry, and sold-out states
- `/products/:id` — Product detail with stock count and quantity selector
- `/cart` — Cart with preview total, quantity editing, removal, currency guard, and `Place order` (sends `Idempotency-Key` and **never** sends prices)
- `/orders` — Authenticated order history with status badges, reservation expiry, pagination, and expandable line items
- `/login` and `/register` — Account authentication with accessible error banners showing `requestId`

## Token Storage & Security Trade-Off

The short-lived (`15m`) JWT returned by `auth` is stored in **`window.sessionStorage`** under `stocksafe.accessToken`:

- **Why `sessionStorage` here?** It survives page refreshes in the same tab (needed for F2 checkout/countdown recovery) while clearing automatically when the tab closes and staying isolated per tab — narrower exposure than `localStorage`.
- **Trade-off / limitation:** Any JavaScript storage (`sessionStorage` or `localStorage`) can be read if an attacker achieves XSS. For stricter production security, issue an **`HttpOnly; Secure; SameSite=Lax` cookie** from the auth/gateway layer (paired with CSRF protection), or hold a short-lived access token in memory backed by an `HttpOnly` refresh cookie.

Cart items in `localStorage` (`stocksafe.cart.v1`) contain non-sensitive product IDs/quantities/preview labels only; the server always sets authoritative prices and stock.

## Commands

```bash
npm --prefix web install
npm --prefix web run dev        # Starts Vite on http://localhost:5173 with /api/* proxies
npm --prefix web run typecheck
npm --prefix web run build
npm --prefix web test
```

## Dev Proxy Routes (`vite.config.ts`)

- `/api/auth/*` → `http://localhost:3001/*` (`@stocksafe/auth`)
- `/api/inventory/*` → `http://localhost:3003/*` (`@stocksafe/inventory-service`)
- `/api/order/*` → `http://localhost:3002/*` (`@stocksafe/order-service`)
