import { AppError, INTERNAL_TOKEN_HEADER, REQUEST_ID_HEADER } from '@stocksafe/common';

export interface OrderSnapshot {
  readonly id: string;
  readonly userId: string;
  readonly status: 'PENDING' | 'RESERVED' | 'PAID' | 'CONFIRMED' | 'CANCELLED';
  readonly totalAmountMinor: number;
  readonly currency: string | null;
  readonly reservationExpiresAt: string | null;
}

export interface MarkOrderPaidResponse {
  readonly order: OrderSnapshot;
  readonly changed: boolean;
  readonly requiresRefund: boolean;
}

export interface OrderClient {
  getOrder(orderId: string, requestId: string): Promise<OrderSnapshot>;
  markOrderPaid(orderId: string, requestId: string): Promise<MarkOrderPaidResponse>;
}

export interface HttpOrderClientOptions {
  readonly baseUrl: string;
  readonly internalToken: string;
  readonly timeoutMs?: number;
}

export class HttpOrderClient implements OrderClient {
  private readonly baseUrl: string;
  private readonly internalToken: string;
  private readonly timeoutMs: number;

  public constructor(options: HttpOrderClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.internalToken = options.internalToken;
    this.timeoutMs = options.timeoutMs ?? 5_000;
  }

  public async getOrder(orderId: string, requestId: string): Promise<OrderSnapshot> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/internal/orders/${encodeURIComponent(orderId)}`, {
        headers: {
          [INTERNAL_TOKEN_HEADER]: this.internalToken,
          [REQUEST_ID_HEADER]: requestId,
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new AppError(503, 'SERVICE_UNAVAILABLE', 'Order service is temporarily unavailable');
    }

    if (response.status === 404) {
      throw new AppError(404, 'NOT_FOUND', 'Order not found');
    }
    if (!response.ok) {
      throw new AppError(503, 'SERVICE_UNAVAILABLE', 'Failed to read order from order service');
    }

    const body = (await response.json()) as { order: OrderSnapshot };
    return body.order;
  }

  public async markOrderPaid(orderId: string, requestId: string): Promise<MarkOrderPaidResponse> {
    let response: Response;
    try {
      response = await fetch(
        `${this.baseUrl}/internal/orders/${encodeURIComponent(orderId)}/mark-paid`,
        {
          method: 'POST',
          headers: {
            [INTERNAL_TOKEN_HEADER]: this.internalToken,
            [REQUEST_ID_HEADER]: requestId,
          },
          signal: AbortSignal.timeout(this.timeoutMs),
        },
      );
    } catch {
      throw new AppError(503, 'SERVICE_UNAVAILABLE', 'Order service is temporarily unavailable');
    }

    if (response.status === 404) {
      throw new AppError(404, 'NOT_FOUND', 'Order not found');
    }
    if (!response.ok) {
      throw new AppError(503, 'SERVICE_UNAVAILABLE', 'Order service failed to mark order paid');
    }

    return (await response.json()) as MarkOrderPaidResponse;
  }
}
