CREATE TABLE IF NOT EXISTS orders (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'RESERVED', 'PAID', 'CONFIRMED', 'CANCELLED')),
  total_amount_minor INTEGER NOT NULL DEFAULT 0 CHECK (total_amount_minor >= 0),
  currency TEXT NULL CHECK (currency IS NULL OR currency ~ '^[A-Z]{3}$'),
  reservation_expires_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_reserved_order_has_currency_and_expiry CHECK (
    status NOT IN ('RESERVED', 'PAID', 'CONFIRMED')
    OR (currency IS NOT NULL AND reservation_expires_at IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_orders_user_created_at
  ON orders (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS order_items (
  id UUID PRIMARY KEY,
  order_id UUID NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  product_id UUID NOT NULL,
  product_name_snapshot TEXT NOT NULL,
  unit_price_minor INTEGER NOT NULL CHECK (unit_price_minor >= 0),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  line_total_minor INTEGER NOT NULL CHECK (line_total_minor = unit_price_minor * quantity),
  CONSTRAINT uq_order_items_order_product UNIQUE (order_id, product_id)
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL,
  key TEXT NOT NULL CHECK (LENGTH(TRIM(key)) > 0 AND LENGTH(key) <= 128),
  request_hash TEXT NOT NULL CHECK (LENGTH(request_hash) = 64),
  order_id UUID NULL REFERENCES orders (id) ON DELETE SET NULL,
  status_code INTEGER NULL,
  response_body JSONB NULL,
  state TEXT NOT NULL CHECK (state IN ('IN_PROGRESS', 'COMPLETED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  CONSTRAINT uq_idempotency_user_key UNIQUE (user_id, key)
);

CREATE INDEX IF NOT EXISTS idx_idempotency_expires_at
  ON idempotency_keys (expires_at);
