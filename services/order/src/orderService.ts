import { randomUUID } from 'node:crypto';
import { AppError, type ErrorCode } from '@stocksafe/common';
import type { InventoryClient } from './inventoryClient.js';
import type { OrderItemRecord, OrderRecord, OrderRepository } from './repository.js';
import type { OrderStatus } from './stateMachine.js';
import { computeOrderRequestHash, type CreateOrderInput } from './validation.js';

export interface PublicOrder {
  readonly id: string;
  readonly userId: string;
  readonly status: OrderStatus;
  readonly totalAmountMinor: number;
  readonly currency: string | null;
  readonly reservationExpiresAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PublicOrderItem {
  readonly id: string;
  readonly productId: string;
  readonly productName: string;
  readonly unitPriceMinor: number;
  readonly quantity: number;
  readonly lineTotalMinor: number;
}

export interface CreateOrderResult {
  readonly statusCode: number;
  readonly replayed: boolean;
  readonly body: Record<string, unknown>;
}

function toPublicOrder(order: OrderRecord): PublicOrder {
  return {
    id: order.id,
    userId: order.userId,
    status: order.status,
    totalAmountMinor: order.totalAmountMinor,
    currency: order.currency,
    reservationExpiresAt: order.reservationExpiresAt
      ? order.reservationExpiresAt.toISOString()
      : null,
    createdAt: order.createdAt.toISOString(),
    updatedAt: order.updatedAt.toISOString(),
  };
}

function toPublicOrderItem(item: OrderItemRecord): PublicOrderItem {
  return {
    id: item.id,
    productId: item.productId,
    productName: item.productNameSnapshot,
    unitPriceMinor: item.unitPriceMinor,
    quantity: item.quantity,
    lineTotalMinor: item.lineTotalMinor,
  };
}

export interface OrderServiceOptions {
  readonly repository: OrderRepository;
  readonly inventoryClient: InventoryClient;
  readonly idempotencyTtlSeconds: number;
}

export class OrderService {
  private readonly repository: OrderRepository;
  private readonly inventoryClient: InventoryClient;
  private readonly idempotencyTtlSeconds: number;

  public constructor(options: OrderServiceOptions) {
    this.repository = options.repository;
    this.inventoryClient = options.inventoryClient;
    this.idempotencyTtlSeconds = options.idempotencyTtlSeconds;
  }

  public async createOrder(params: {
    readonly userId: string;
    readonly idempotencyKey: string;
    readonly requestId: string;
    readonly input: CreateOrderInput;
  }): Promise<CreateOrderResult> {
    const requestHash = computeOrderRequestHash(params.input);
    const expiresAt = new Date(Date.now() + this.idempotencyTtlSeconds * 1000);

    const claim = await this.repository.claimIdempotencyKey({
      id: randomUUID(),
      userId: params.userId,
      key: params.idempotencyKey,
      requestHash,
      expiresAt,
    });

    if (!claim.acquired) {
      if (claim.existing.requestHash !== requestHash) {
        throw new AppError(
          422,
          'IDEMPOTENCY_KEY_REUSED',
          'Idempotency-Key was already used with a different request body',
        );
      }
      if (claim.existing.state === 'COMPLETED' && claim.existing.statusCode !== null) {
        const storedBody = claim.existing.responseBody ?? {};
        if (claim.existing.statusCode >= 400) {
          return {
            statusCode: claim.existing.statusCode,
            replayed: true,
            body: { ...storedBody, requestId: params.requestId },
          };
        }
        return {
          statusCode: claim.existing.statusCode,
          replayed: true,
          body: storedBody,
        };
      }
      throw new AppError(
        409,
        'IDEMPOTENCY_IN_PROGRESS',
        'A request with this Idempotency-Key is already in progress',
      );
    }

    const orderId = randomUUID();
    let reservationAcquired = false;

    try {
      await this.repository.createPendingOrder({ id: orderId, userId: params.userId });

      const reservation = await this.inventoryClient.reserveItems(
        { orderId, items: params.input.items },
        params.requestId,
      );
      reservationAcquired = true;

      const currencies = new Set(reservation.items.map((item) => item.currency));
      if (currencies.size !== 1) {
        await this.tryReleaseReservation(orderId, params.requestId);
        await this.tryCancelOrder(orderId);
        const errorBody = {
          code: 'VALIDATION_ERROR' satisfies ErrorCode,
          message: 'All items in an order must share the same currency',
        };
        await this.repository.completeIdempotencyKey({
          userId: params.userId,
          key: params.idempotencyKey,
          orderId,
          statusCode: 400,
          responseBody: errorBody,
        });
        throw new AppError(400, 'VALIDATION_ERROR', errorBody.message);
      }

      const currency = reservation.items[0]?.currency;
      if (!currency) {
        await this.tryReleaseReservation(orderId, params.requestId);
        await this.tryCancelOrder(orderId);
        throw new AppError(400, 'VALIDATION_ERROR', 'Reservation returned no items');
      }

      let totalAmountMinor = 0;
      const orderItems: OrderItemRecord[] = reservation.items.map((item) => {
        const lineTotalMinor = item.unitPriceMinor * item.quantity;
        totalAmountMinor += lineTotalMinor;
        if (!Number.isSafeInteger(lineTotalMinor) || !Number.isSafeInteger(totalAmountMinor)) {
          throw new AppError(
            400,
            'VALIDATION_ERROR',
            'Order total exceeds supported integer range',
          );
        }
        return {
          id: randomUUID(),
          orderId,
          productId: item.productId,
          productNameSnapshot: item.productName,
          unitPriceMinor: item.unitPriceMinor,
          quantity: item.quantity,
          lineTotalMinor,
        };
      });

      const buildResponseBody = (
        order: OrderRecord,
        items: readonly OrderItemRecord[],
      ): Record<string, unknown> => ({
        order: toPublicOrder(order),
        items: items.map(toPublicOrderItem),
      });

      const reservedOrder = await this.repository.markOrderReservedAndCompleteKey({
        orderId,
        userId: params.userId,
        idempotencyKey: params.idempotencyKey,
        currency,
        totalAmountMinor,
        reservationExpiresAt: new Date(reservation.expiresAt),
        items: orderItems,
        buildResponseBody,
      });

      return {
        statusCode: 201,
        replayed: false,
        body: buildResponseBody(reservedOrder, orderItems),
      };
    } catch (err) {
      if (
        err instanceof AppError &&
        (err.code === 'INSUFFICIENT_STOCK' || err.code === 'NOT_FOUND') &&
        !reservationAcquired
      ) {
        await this.tryCancelOrder(orderId);
        await this.repository.completeIdempotencyKey({
          userId: params.userId,
          key: params.idempotencyKey,
          orderId,
          statusCode: err.statusCode,
          responseBody: { code: err.code, message: err.message },
        });
        throw err;
      }

      if (err instanceof AppError && err.code === 'VALIDATION_ERROR' && reservationAcquired) {
        throw err;
      }

      if (reservationAcquired) {
        await this.tryReleaseReservation(orderId, params.requestId);
      }
      await this.tryCancelOrder(orderId);
      await this.repository.deleteIdempotencyKey({
        userId: params.userId,
        key: params.idempotencyKey,
      });
      throw err;
    }
  }

  public async listOrdersForUser(
    userId: string,
    page: number,
    limit: number,
  ): Promise<{
    items: PublicOrder[];
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  }> {
    const result = await this.repository.listOrdersByUser({ userId, page, limit });
    return {
      items: result.items.map(toPublicOrder),
      page,
      limit,
      total: result.total,
      totalPages: result.total === 0 ? 0 : Math.ceil(result.total / limit),
    };
  }

  public async listAllOrdersAdmin(params: {
    readonly page: number;
    readonly limit: number;
    readonly search?: string;
    readonly status?: OrderStatus;
  }): Promise<{
    items: PublicOrder[];
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  }> {
    const result = await this.repository.listAllOrders(params);
    return {
      items: result.items.map(toPublicOrder),
      page: params.page,
      limit: params.limit,
      total: result.total,
      totalPages: result.total === 0 ? 0 : Math.ceil(result.total / params.limit),
    };
  }

  public async getOrderForUser(
    userId: string,
    orderId: string,
  ): Promise<{ order: PublicOrder; items: PublicOrderItem[] }> {
    const found = await this.repository.findOrderByIdForUser({ orderId, userId });
    if (!found) {
      throw new AppError(404, 'NOT_FOUND', 'Order not found');
    }
    return {
      order: toPublicOrder(found.order),
      items: found.items.map(toPublicOrderItem),
    };
  }

  public async getOrderInternal(orderId: string): Promise<{ order: PublicOrder }> {
    const order = await this.repository.findOrderByIdInternal(orderId);
    if (!order) {
      throw new AppError(404, 'NOT_FOUND', 'Order not found');
    }
    return { order: toPublicOrder(order) };
  }

  public async markOrderPaid(orderId: string): Promise<{
    order: PublicOrder;
    changed: boolean;
    requiresRefund: boolean;
  }> {
    const result = await this.repository.markOrderPaid(orderId);
    return {
      order: toPublicOrder(result.order),
      changed: result.changed,
      requiresRefund: result.requiresRefund,
    };
  }

  private async tryReleaseReservation(orderId: string, requestId: string): Promise<void> {
    try {
      await this.inventoryClient.releaseReservation(orderId, requestId);
    } catch {
      // Logged at higher layers; Step 5 expiry worker reconciles orphaned reservations.
    }
  }

  private async tryCancelOrder(orderId: string): Promise<void> {
    try {
      await this.repository.transitionOrderStatus({ orderId, to: 'CANCELLED' });
    } catch {
      // Order may not exist yet or may already be CANCELLED.
    }
  }
}
