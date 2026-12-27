-- Schema-per-service isolation inside a single PostgreSQL database.
-- Each service owns its schema and must not query tables owned by another service.
-- Note: `orders` is used instead of `order` because `ORDER` is a SQL reserved keyword.

CREATE SCHEMA IF NOT EXISTS auth;
CREATE SCHEMA IF NOT EXISTS orders;
CREATE SCHEMA IF NOT EXISTS inventory;
CREATE SCHEMA IF NOT EXISTS payments;
