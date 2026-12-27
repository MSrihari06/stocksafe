CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY,
  email TEXT NOT NULL UNIQUE CHECK (email = LOWER(email) AND LENGTH(TRIM(email)) > 0),
  password_hash TEXT NOT NULL CHECK (LENGTH(password_hash) > 0),
  role TEXT NOT NULL DEFAULT 'customer' CHECK (role IN ('customer', 'admin')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
