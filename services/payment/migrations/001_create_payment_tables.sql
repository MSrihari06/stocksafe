CREATE TABLE IF NOT EXISTS payments (
  id UUID PRIMARY KEY,
  order_id UUID NOT NULL UNIQUE,
  user_id UUID NOT NULL,
  provider TEXT NOT NULL DEFAULT 'razorpay' CHECK (provider = 'razorpay'),
  provider_order_id TEXT NULL UNIQUE,
  provider_payment_id TEXT NULL UNIQUE,
  amount_minor INTEGER NOT NULL CHECK (amount_minor >= 0),
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  status TEXT NOT NULL CHECK (
    status IN (
      'INITIATING',
      'CREATED',
      'AUTHORIZED',
      'CAPTURED',
      'FAILED',
      'REFUND_REQUIRED',
      'REFUNDED'
    )
  ),
  failure_code TEXT NULL,
  failure_reason TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_created_payment_has_provider_order CHECK (
    status = 'INITIATING' OR provider_order_id IS NOT NULL
  )
);

CREATE INDEX IF NOT EXISTS idx_payments_status
  ON payments (status, updated_at);

CREATE TABLE IF NOT EXISTS processed_events (
  event_id TEXT PRIMARY KEY CHECK (LENGTH(TRIM(event_id)) > 0),
  event_type TEXT NOT NULL,
  provider_order_id TEXT NULL,
  provider_payment_id TEXT NULL,
  payload_hash TEXT NOT NULL CHECK (LENGTH(payload_hash) = 64),
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
