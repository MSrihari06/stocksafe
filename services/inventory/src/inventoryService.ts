import { randomUUID } from 'node:crypto';
import { AppError } from '@stocksafe/common';
import type { InventoryRepository, ProductWithStock, UpdateProductParams } from './repository.js';
import type { CreateProductInput, ReserveItemsInput, UpdateProductInput } from './validation.js';

export interface PublicProduct {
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
  readonly inStock: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PaginatedProducts {
  readonly items: PublicProduct[];
  readonly page: number;
  readonly limit: number;
  readonly total: number;
  readonly totalPages: number;
}

function toPublicProduct(p: ProductWithStock): PublicProduct {
  return {
    id: p.id,
    sku: p.sku,
    name: p.name,
    description: p.description,
    priceMinor: p.priceMinor,
    currency: p.currency,
    active: p.active,
    totalQty: p.totalQty,
    availableQty: p.availableQty,
    reservedQty: p.reservedQty,
    soldQty: p.soldQty,
    inStock: p.availableQty > 0,
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
  };
}

export interface InventoryServiceOptions {
  readonly repository: InventoryRepository;
  readonly reservationTtlSeconds: number;
}

export class InventoryService {
  private readonly repository: InventoryRepository;
  private readonly reservationTtlSeconds: number;

  public constructor(options: InventoryServiceOptions) {
    this.repository = options.repository;
    this.reservationTtlSeconds = options.reservationTtlSeconds;
  }

  public async createProduct(input: CreateProductInput): Promise<PublicProduct> {
    const created = await this.repository.createProduct({
      id: randomUUID(),
      sku: input.sku,
      name: input.name,
      description: input.description,
      priceMinor: input.priceMinor,
      currency: input.currency,
      initialStock: input.initialStock,
    });
    return toPublicProduct(created);
  }

  public async updateProduct(id: string, input: UpdateProductInput): Promise<PublicProduct> {
    const params: UpdateProductParams = {
      id,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.priceMinor !== undefined ? { priceMinor: input.priceMinor } : {}),
      ...(input.active !== undefined ? { active: input.active } : {}),
      ...(input.stockDelta !== undefined ? { stockDelta: input.stockDelta } : {}),
    };
    const updated = await this.repository.updateProduct(params);
    return toPublicProduct(updated);
  }

  public async listProducts(
    page: number,
    limit: number,
    options?: { readonly includeInactive?: boolean; readonly search?: string },
  ): Promise<PaginatedProducts> {
    const result = await this.repository.listProducts({
      page,
      limit,
      includeInactive: options?.includeInactive ?? false,
      ...(options?.search ? { search: options.search } : {}),
    });
    return {
      items: result.items.map(toPublicProduct),
      page,
      limit,
      total: result.total,
      totalPages: result.total === 0 ? 0 : Math.ceil(result.total / limit),
    };
  }

  public async getProductById(id: string): Promise<PublicProduct> {
    const product = await this.repository.findProductById(id);
    if (!product || !product.active) {
      throw new AppError(404, 'NOT_FOUND', 'Product not found');
    }
    return toPublicProduct(product);
  }

  public async reserveItems(input: ReserveItemsInput): Promise<{
    orderId: string;
    expiresAt: string;
    items: Array<{
      productId: string;
      productName: string;
      unitPriceMinor: number;
      currency: string;
      quantity: number;
    }>;
  }> {
    const expiresAt = new Date(Date.now() + this.reservationTtlSeconds * 1000);
    const result = await this.repository.reserveItems({
      orderId: input.orderId,
      items: input.items,
      expiresAt,
    });
    return {
      orderId: result.orderId,
      expiresAt: result.expiresAt.toISOString(),
      items: result.items,
    };
  }

  public async releaseReservation(orderId: string): Promise<number> {
    return this.repository.releaseReservation(orderId);
  }
}
