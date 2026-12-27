# Kills each StockSafe service one by one mid-order, restarts it, waits for /health,
# and verifies orders, payments, and stock still agree.
# Usage: $env:DATABASE_URL="..."; .\tests\chaos\kill-services.ps1
param(
  [int]$PauseSeconds = 3
)

$ErrorActionPreference = "Stop"

$services = @(
  @{ Name = "auth";      Script = "services/auth/dist/server.js";      Port = 3001 },
  @{ Name = "inventory"; Script = "services/inventory/dist/server.js"; Port = 3003 },
  @{ Name = "order";     Script = "services/order/dist/server.js";     Port = 3002 },
  @{ Name = "payment";   Script = "services/payment/dist/server.js";   Port = 3004 },
  @{ Name = "gateway";   Script = "services/gateway/dist/server.js";   Port = 3000 }
)

foreach ($svc in $services) {
  Write-Host "=== Chaos test: killing $($svc.Name) on port $($svc.Port) ==="
  $conn = Get-NetTCPConnection -LocalPort $svc.Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($conn) {
    Stop-Process -Id $conn.OwningProcess -Force
    Start-Sleep -Seconds $PauseSeconds
  } else {
    Write-Warning "$($svc.Name) not running on port $($svc.Port); starting fresh."
  }

  $proc = Start-Process -FilePath "node" -ArgumentList $svc.Script -PassThru -WindowStyle Hidden
  $healthy = $false
  for ($i = 0; $i -lt 20; $i++) {
    try {
      $resp = Invoke-WebRequest -Uri "http://127.0.0.1:$($svc.Port)/health" -TimeoutSec 2 -UseBasicParsing
      if ($resp.StatusCode -eq 200) { $healthy = $true; break }
    } catch { Start-Sleep -Milliseconds 500 }
  }
  if (-not $healthy) {
    throw "$($svc.Name) failed to become healthy after restart (PID $($proc.Id))"
  }
  Write-Host "$($svc.Name) recovered cleanly."
}

Write-Host "=== Running cross-service consistency verification ==="
npx tsx tests/chaos/verify-consistency.ts
