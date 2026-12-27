import { AppError, INTERNAL_TOKEN_HEADER, REQUEST_ID_HEADER } from '@stocksafe/common';

export interface ReserveItemInput {
  readonly productId: string;
  readonly quantity: number;
}

export interface ReservedItem {
  readonly productId: string;
  readonly productName: string;
  readonly unitPriceMinor: number;
  readonly currency: string;
  readonly quantity: number;
}

export interface ReservationResult {
  readonly orderId: string;
  readonly expiresAt: string;
  readonly items: ReservedItem[];
}

export interface InventoryClient {
  reserveItems(
    params: { readonly orderId: string; readonly items: readonly ReserveItemInput[] },
    requestId: string,
  ): Promise<ReservationResult>;
  releaseReservation(orderId: string, requestId: string): Promise<void>;
}

export interface HttpInventoryClientOptions {
  readonly baseUrl: string;
  readonly internalToken: string;
  readonly timeoutMs?: number;
}

export class HttpInventoryClient implements InventoryClient {
  private readonly baseUrl: string;
  private readonly internalToken: string;
  private readonly timeoutMs: number;

  public constructor(options: HttpInventoryClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.internalToken = options.internalToken;
    this.timeoutMs = options.timeoutMs ?? 5_000;
  }

  public async reserveItems(
    params: { readonly orderId: string; readonly items: readonly ReserveItemInput[] },
    requestId: string,
  ): Promise<ReservationResult> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/internal/reservations`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [INTERNAL_TOKEN_HEADER]: this.internalToken,
          [REQUEST_ID_HEADER]: requestId,
        },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new AppError(
        503,
        'SERVICE_UNAVAILABLE',
        'Inventory service is temporarily unavailable',
      );
    }

    if (response.ok) {
      return (await response.json()) as ReservationResult;
    }

    let message = 'Failed to reserve inventory';
    let code: 'INSUFFICIENT_STOCK' | 'NOT_FOUND' | 'VALIDATION_ERROR' | 'SERVICE_UNAVAILABLE' =
      'SERVICE_UNAVAILABLE';
    try {
      const errorBody = (await response.json()) as { code?: unknown; message?: unknown };
      if (typeof errorBody.message === 'string' && errorBody.message.length > 0) {
        message = errorBody.message;
      }
      if (
        errorBody.code === 'INSUFFICIENT_STOCK' ||
        errorBody.code === 'NOT_FOUND' ||
        errorBody.code === 'VALIDATION_ERROR'
      ) {
        code = errorBody.code;
      }
    } catch {
      // Fall back to default message if upstream returned non-JSON.
    }

    if (response.status >= 500) {
      throw new AppError(
        503,
        'SERVICE_UNAVAILABLE',
        'Inventory service is temporarily unavailable',
      );
    }

    throw new AppError(response.status, code, message);
  }

  public async releaseReservation(orderId: string, requestId: string): Promise<void> {
    try {
      const response = await fetch(`${this.baseUrl}/internal/reservations/${orderId}/release`, {
        method: 'POST',
        headers: {
          [INTERNAL_TOKEN_HEADER]: this.internalToken,
          [REQUEST_ID_HEADER]: requestId,
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok && response.status >= 500) {
        throw new AppError(
          503,
          'SERVICE_UNAVAILABLE',
          'Inventory service failed to release reservation',
        );
      }
    } catch {
      throw new AppError(
        503,
        'SERVICE_UNAVAILABLE',
        'Inventory service failed to release reservation',
      );
    }
  }
}
