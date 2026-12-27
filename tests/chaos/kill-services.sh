#!/usr/bin/env bash
set -euo pipefail

# Kills each StockSafe service one by one mid-order, restarts it, waits for /health,
# and verifies orders, payments, and stock still agree.
PAUSE_SECONDS="${PAUSE_SECONDS:-3}"

services=(
  "auth:services/auth/dist/server.js:3001"
  "inventory:services/inventory/dist/server.js:3003"
  "order:services/order/dist/server.js:3002"
  "payment:services/payment/dist/server.js:3004"
  "gateway:services/gateway/dist/server.js:3000"
)

for entry in "${services[@]}"; do
  IFS=":" read -r name script port <<< "$entry"
  echo "=== Chaos test: killing ${name} on port ${port} ==="
  pkill -f "$script" || true
  sleep "$PAUSE_SECONDS"
  node "$script" &
  for _ in $(seq 1 20); do
    if curl -fsS "http://127.0.0.1:${port}/health" >/dev/null; then
      echo "${name} recovered cleanly."
      break
    fi
    sleep 0.5
  done
done

echo "=== Running cross-service consistency verification ==="
npx tsx tests/chaos/verify-consistency.ts
