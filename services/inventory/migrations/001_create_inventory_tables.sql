CREATE TABLE IF NOT EXISTS products (
  id UUID PRIMARY KEY,
  sku TEXT NOT NULL UNIQUE CHECK (LENGTH(TRIM(sku)) > 0),
  name TEXT NOT NULL CHECK (LENGTH(TRIM(name)) > 0),
  description TEXT NOT NULL DEFAULT '',
  price_minor INTEGER NOT NULL CHECK (price_minor >= 0),
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_products_active_created_at
  ON products (active, created_at DESC);

CREATE TABLE IF NOT EXISTS stock (
  product_id UUID PRIMARY KEY REFERENCES products (id) ON DELETE CASCADE,
  total_qty INTEGER NOT NULL CHECK (total_qty >= 0),
  available_qty INTEGER NOT NULL CHECK (available_qty >= 0),
  reserved_qty INTEGER NOT NULL CHECK (reserved_qty >= 0),
  sold_qty INTEGER NOT NULL DEFAULT 0 CHECK (sold_qty >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_stock_balance CHECK (available_qty + reserved_qty + sold_qty = total_qty)
);

CREATE TABLE IF NOT EXISTS reservations (
  id UUID PRIMARY KEY,
  order_id UUID NOT NULL,
  product_id UUID NOT NULL REFERENCES products (id) ON DELETE RESTRICT,
  product_name_snapshot TEXT NOT NULL,
  unit_price_minor INTEGER NOT NULL CHECK (unit_price_minor >= 0),
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'CONSUMED', 'RELEASED', 'EXPIRED')),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_reservations_order_product UNIQUE (order_id, product_id)
);

CREATE INDEX IF NOT EXISTS idx_reservations_active_expires_at
  ON reservations (expires_at)
  WHERE status = 'ACTIVE';
