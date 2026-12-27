ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS refund_id TEXT NULL UNIQUE,
  ADD COLUMN IF NOT EXISTS refund_attempts INTEGER NOT NULL DEFAULT 0 CHECK (refund_attempts >= 0),
  ADD COLUMN IF NOT EXISTS refund_next_attempt_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS refund_last_error TEXT NULL;

CREATE INDEX IF NOT EXISTS idx_payments_refund_due
  ON payments (refund_next_attempt_at)
  WHERE status = 'REFUND_REQUIRED';
