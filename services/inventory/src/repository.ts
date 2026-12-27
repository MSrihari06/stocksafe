import { randomUUID } from 'node:crypto';
import { AppError } from '@stocksafe/common';
import type { Pool } from 'pg';

export interface ProductWithStock {
  readonly id: string;
  readonly sku: string;
  readonly name: string;
  readonly description: string;
  readonly priceMinor: number;
  readonly currency: string;
  readonly active: boolean;
  readonly totalQty: number;
  readonly availableQty: number;
  readonly reservedQty: number;
  readonly soldQty: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface CreateProductParams {
  readonly id: string;
  readonly sku: string;
  readonly name: string;
  readonly description: string;
  readonly priceMinor: number;
  readonly currency: string;
  readonly initialStock: number;
}

export interface UpdateProductParams {
  readonly id: string;
  readonly name?: string;
  readonly description?: string;
  readonly priceMinor?: number;
  readonly active?: boolean;
  readonly stockDelta?: number;
}

export interface ListProductsParams {
  readonly page: number;
  readonly limit: number;
  readonly includeInactive: boolean;
  readonly search?: string;
}

export interface ReserveItemRequest {
  readonly productId: string;
  readonly quantity: number;
}

export interface ReserveItemsParams {
  readonly orderId: string;
  readonly items: readonly ReserveItemRequest[];
  readonly expiresAt: Date;
}

export interface ReservationItemResult {
  readonly productId: string;
  readonly productName: string;
  readonly unitPriceMinor: number;
  readonly currency: string;
  readonly quantity: number;
}

export interface ReserveItemsResult {
  readonly orderId: string;
  readonly expiresAt: Date;
  readonly items: ReservationItemResult[];
}

export interface InventoryRepository {
  createProduct(params: CreateProductParams): Promise<ProductWithStock>;
  updateProduct(params: UpdateProductParams): Promise<ProductWithStock>;
  listProducts(params: ListProductsParams): Promise<{ items: ProductWithStock[]; total: number }>;
  findProductById(id: string): Promise<ProductWithStock | null>;
  reserveItems(params: ReserveItemsParams): Promise<ReserveItemsResult>;
  releaseReservation(orderId: string): Promise<number>;
}

interface ProductStockRow {
  id: string;
  sku: string;
  name: string;
  description: string;
  price_minor: number;
  currency: string;
  active: boolean;
  total_qty: number;
  available_qty: number;
  reserved_qty: number;
  sold_qty: number;
  created_at: Date;
  updated_at: Date;
}

function mapProductStock(row: ProductStockRow): ProductWithStock {
  return {
    id: row.id,
    sku: row.sku,
    name: row.name,
    description: row.description,
    priceMinor: row.price_minor,
    currency: row.currency,
    active: row.active,
    totalQty: row.total_qty,
    availableQty: row.available_qty,
    reservedQty: row.reserved_qty,
    soldQty: row.sold_qty,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === '23505';
}

const PRODUCT_STOCK_SELECT = `
  SELECT
    p.id,
    p.sku,
    p.name,
    p.description,
    p.price_minor,
    p.currency,
    p.active,
    s.total_qty,
    s.available_qty,
    s.reserved_qty,
    s.sold_qty,
    p.created_at,
    p.updated_at
  FROM inventory.products p
  JOIN inventory.stock s ON s.product_id = p.id
`;

export class PostgresInventoryRepository implements InventoryRepository {
  public constructor(private readonly pool: Pool) {}

  public async createProduct(params: CreateProductParams): Promise<ProductWithStock> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO inventory.products (id, sku, name, description, price_minor, currency, active)
         VALUES ($1, $2, $3, $4, $5, $6, TRUE)`,
        [
          params.id,
          params.sku,
          params.name,
          params.description,
          params.priceMinor,
          params.currency,
        ],
      );
      await client.query(
        `INSERT INTO inventory.stock (product_id, total_qty, available_qty, reserved_qty, sold_qty)
         VALUES ($1, $2, $2, 0, 0)`,
        [params.id, params.initialStock],
      );
      const result = await client.query<ProductStockRow>(
        `${PRODUCT_STOCK_SELECT} WHERE p.id = $1`,
        [params.id],
      );
      await client.query('COMMIT');
      const row = result.rows[0];
      if (!row) {
        throw new Error('Failed to read newly created product');
      }
      return mapProductStock(row);
    } catch (err) {
      await client.query('ROLLBACK');
      if (isUniqueViolation(err)) {
        throw new AppError(409, 'PRODUCT_SKU_EXISTS', 'A product with this SKU already exists');
      }
      throw err;
    } finally {
      client.release();
    }
  }

  public async updateProduct(params: UpdateProductParams): Promise<ProductWithStock> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const exists = await client.query<{ id: string }>(
        'SELECT id FROM inventory.products WHERE id = $1 FOR UPDATE',
        [params.id],
      );
      if (exists.rowCount === 0) {
        throw new AppError(404, 'NOT_FOUND', 'Product not found');
      }

      const setClauses: string[] = ['updated_at = NOW()'];
      const values: unknown[] = [];
      let idx = 1;

      if (params.name !== undefined) {
        setClauses.push(`name = $${idx++}`);
        values.push(params.name);
      }
      if (params.description !== undefined) {
        setClauses.push(`description = $${idx++}`);
        values.push(params.description);
      }
      if (params.priceMinor !== undefined) {
        setClauses.push(`price_minor = $${idx++}`);
        values.push(params.priceMinor);
      }
      if (params.active !== undefined) {
        setClauses.push(`active = $${idx++}`);
        values.push(params.active);
      }

      if (setClauses.length > 1) {
        values.push(params.id);
        await client.query(
          `UPDATE inventory.products SET ${setClauses.join(', ')} WHERE id = $${idx}`,
          values,
        );
      }

      if (params.stockDelta !== undefined && params.stockDelta !== 0) {
        const stockUpdate = await client.query(
          `UPDATE inventory.stock
           SET total_qty = total_qty + $1,
               available_qty = available_qty + $1,
               updated_at = NOW()
           WHERE product_id = $2
             AND available_qty + $1 >= 0
             AND total_qty + $1 >= reserved_qty + sold_qty`,
          [params.stockDelta, params.id],
        );
        if (stockUpdate.rowCount === 0) {
          throw new AppError(
            409,
            'INSUFFICIENT_STOCK',
            'Stock adjustment would drop total quantity below reserved and sold units',
          );
        }
      }

      const result = await client.query<ProductStockRow>(
        `${PRODUCT_STOCK_SELECT} WHERE p.id = $1`,
        [params.id],
      );
      await client.query('COMMIT');
      const row = result.rows[0];
      if (!row) {
        throw new AppError(404, 'NOT_FOUND', 'Product not found');
      }
      return mapProductStock(row);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  public async listProducts(
    params: ListProductsParams,
  ): Promise<{ items: ProductWithStock[]; total: number }> {
    const clauses: string[] = [];
    const values: unknown[] = [];

    if (!params.includeInactive) {
      clauses.push('p.active = TRUE');
    }
    if (params.search && params.search.length > 0) {
      values.push(`%${params.search}%`);
      const idx = values.length;
      clauses.push(`(p.name ILIKE $${idx} OR p.sku ILIKE $${idx})`);
    }
    const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const countResult = await this.pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM inventory.products p ${whereClause}`,
      values,
    );
    const total = Number(countResult.rows[0]?.count ?? '0');

    const offset = (params.page - 1) * params.limit;
    const rowValues = [...values, params.limit, offset];
    const rowsResult = await this.pool.query<ProductStockRow>(
      `${PRODUCT_STOCK_SELECT}
       ${whereClause}
       ORDER BY p.created_at DESC, p.id ASC
       LIMIT $${rowValues.length - 1} OFFSET $${rowValues.length}`,
      rowValues,
    );

    return {
      items: rowsResult.rows.map(mapProductStock),
      total,
    };
  }

  public async findProductById(id: string): Promise<ProductWithStock | null> {
    const result = await this.pool.query<ProductStockRow>(
      `${PRODUCT_STOCK_SELECT} WHERE p.id = $1`,
      [id],
    );
    const row = result.rows[0];
    return row ? mapProductStock(row) : null;
  }

  public async reserveItems(params: ReserveItemsParams): Promise<ReserveItemsResult> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      // Serialize retries for the same orderId so concurrent calls never double-reserve.
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `stocksafe_reserve:${params.orderId}`,
      ]);

      const existing = await client.query<{
        product_id: string;
        product_name_snapshot: string;
        unit_price_minor: number;
        currency: string;
        quantity: number;
        expires_at: Date;
      }>(
        `SELECT product_id, product_name_snapshot, unit_price_minor, currency, quantity, expires_at
         FROM inventory.reservations
         WHERE order_id = $1
         ORDER BY product_id ASC`,
        [params.orderId],
      );

      if (existing.rows.length > 0) {
        const firstExpiresAt = existing.rows[0]?.expires_at ?? params.expiresAt;
        await client.query('COMMIT');
        return {
          orderId: params.orderId,
          expiresAt: firstExpiresAt,
          items: existing.rows.map((row) => ({
            productId: row.product_id,
            productName: row.product_name_snapshot,
            unitPriceMinor: row.unit_price_minor,
            currency: row.currency,
            quantity: row.quantity,
          })),
        };
      }

      // Global lock ordering prevents PostgreSQL deadlocks (40P01) on overlapping multi-item orders.
      const sortedItems = [...params.items].sort((a, b) => a.productId.localeCompare(b.productId));
      const reservedItems: ReservationItemResult[] = [];

      for (const item of sortedItems) {
        // Atomic conditional UPDATE: PostgreSQL takes a row-level lock and evaluates
        // `available_qty >= $1` against the latest committed row version.
        const updated = await client.query<{
          id: string;
          name: string;
          price_minor: number;
          currency: string;
        }>(
          `UPDATE inventory.stock AS s
           SET available_qty = s.available_qty - $1,
               reserved_qty = s.reserved_qty + $1,
               updated_at = NOW()
           FROM inventory.products AS p
           WHERE s.product_id = $2
             AND p.id = s.product_id
             AND p.active = TRUE
             AND s.available_qty >= $1
           RETURNING p.id, p.name, p.price_minor, p.currency`,
          [item.quantity, item.productId],
        );

        const row = updated.rows[0];
        if (!row) {
          const check = await client.query<{ active: boolean; available_qty: number }>(
            `SELECT p.active, s.available_qty
             FROM inventory.products p
             JOIN inventory.stock s ON s.product_id = p.id
             WHERE p.id = $1`,
            [item.productId],
          );
          const productState = check.rows[0];
          if (!productState || !productState.active) {
            throw new AppError(404, 'NOT_FOUND', `Active product not found: ${item.productId}`);
          }
          throw new AppError(
            409,
            'INSUFFICIENT_STOCK',
            `Insufficient stock for product ${item.productId}`,
          );
        }

        await client.query(
          `INSERT INTO inventory.reservations (
             id, order_id, product_id, product_name_snapshot, unit_price_minor, currency,
             quantity, status, expires_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'ACTIVE', $8)`,
          [
            randomUUID(),
            params.orderId,
            row.id,
            row.name,
            row.price_minor,
            row.currency,
            item.quantity,
            params.expiresAt,
          ],
        );

        reservedItems.push({
          productId: row.id,
          productName: row.name,
          unitPriceMinor: row.price_minor,
          currency: row.currency,
          quantity: item.quantity,
        });
      }

      await client.query('COMMIT');
      return {
        orderId: params.orderId,
        expiresAt: params.expiresAt,
        items: reservedItems,
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  public async releaseReservation(orderId: string): Promise<number> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const rowsResult = await client.query<{
        id: string;
        product_id: string;
        quantity: number;
      }>(
        `SELECT id, product_id, quantity
         FROM inventory.reservations
         WHERE order_id = $1 AND status = 'ACTIVE'
         ORDER BY product_id ASC
         FOR UPDATE`,
        [orderId],
      );

      for (const row of rowsResult.rows) {
        const transitioned = await client.query(
          `UPDATE inventory.reservations
           SET status = 'RELEASED', updated_at = NOW()
           WHERE id = $1 AND status = 'ACTIVE'`,
          [row.id],
        );
        if (transitioned.rowCount !== 1) {
          continue;
        }
        const restocked = await client.query(
          `UPDATE inventory.stock
           SET reserved_qty = reserved_qty - $1,
               available_qty = available_qty + $1,
               updated_at = NOW()
           WHERE product_id = $2
             AND reserved_qty >= $1`,
          [row.quantity, row.product_id],
        );
        if (restocked.rowCount !== 1) {
          throw new Error(`Stock invariant error releasing product ${row.product_id}`);
        }
      }

      await client.query('COMMIT');
      return rowsResult.rows.length;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
}
