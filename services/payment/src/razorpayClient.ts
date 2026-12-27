import { AppError } from '@stocksafe/common';

export interface CreateGatewayOrderParams {
  readonly amountMinor: number;
  readonly currency: string;
  readonly receipt: string;
  readonly notes: Readonly<Record<string, string>>;
}

export interface GatewayOrderResult {
  readonly id: string;
  readonly amountMinor: number;
  readonly currency: string;
}

export interface CreateRefundParams {
  readonly providerPaymentId: string;
  readonly amountMinor: number;
  readonly receipt: string;
  readonly idempotencyKey: string;
  readonly notes?: Readonly<Record<string, string>>;
}

export interface RefundResult {
  readonly id: string;
  readonly amountMinor: number;
  readonly status: string;
}

export interface RazorpayClient {
  createOrder(params: CreateGatewayOrderParams): Promise<GatewayOrderResult>;
  createRefund(params: CreateRefundParams): Promise<RefundResult>;
}

export interface HttpRazorpayClientOptions {
  readonly keyId: string;
  readonly keySecret: string;
  readonly apiBaseUrl: string;
  readonly timeoutMs: number;
}

export class HttpRazorpayClient implements RazorpayClient {
  private readonly apiBaseUrl: string;
  private readonly authHeader: string;
  private readonly timeoutMs: number;

  public constructor(options: HttpRazorpayClientOptions) {
    this.apiBaseUrl = options.apiBaseUrl.replace(/\/+$/, '');
    this.authHeader = `Basic ${Buffer.from(`${options.keyId}:${options.keySecret}`, 'utf8').toString('base64')}`;
    this.timeoutMs = options.timeoutMs;
  }

  public async createOrder(params: CreateGatewayOrderParams): Promise<GatewayOrderResult> {
    let response: Response;
    try {
      response = await fetch(`${this.apiBaseUrl}/v1/orders`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: this.authHeader,
        },
        body: JSON.stringify({
          amount: params.amountMinor,
          currency: params.currency,
          receipt: params.receipt,
          notes: params.notes,
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const isTimeout =
        err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      if (isTimeout) {
        throw new AppError(503, 'GATEWAY_TIMEOUT', 'Payment gateway timed out');
      }
      throw new AppError(503, 'SERVICE_UNAVAILABLE', 'Payment gateway is temporarily unavailable');
    }

    if (!response.ok) {
      throw new AppError(503, 'SERVICE_UNAVAILABLE', 'Payment gateway rejected order creation');
    }

    const body = (await response.json()) as {
      id?: unknown;
      amount?: unknown;
      currency?: unknown;
    };
    if (
      typeof body.id !== 'string' ||
      typeof body.amount !== 'number' ||
      !Number.isInteger(body.amount) ||
      typeof body.currency !== 'string'
    ) {
      throw new AppError(503, 'SERVICE_UNAVAILABLE', 'Payment gateway returned invalid response');
    }

    return {
      id: body.id,
      amountMinor: body.amount,
      currency: body.currency,
    };
  }

  public async createRefund(params: CreateRefundParams): Promise<RefundResult> {
    let response: Response;
    try {
      // Official Razorpay normal refund endpoint with X-Refund-Idempotency header.
      response = await fetch(
        `${this.apiBaseUrl}/v1/payments/${encodeURIComponent(params.providerPaymentId)}/refund`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: this.authHeader,
            'X-Refund-Idempotency': params.idempotencyKey,
          },
          body: JSON.stringify({
            amount: params.amountMinor,
            speed: 'normal',
            receipt: params.receipt,
            ...(params.notes ? { notes: params.notes } : {}),
          }),
          signal: AbortSignal.timeout(this.timeoutMs),
        },
      );
    } catch (err) {
      const isTimeout =
        err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      if (isTimeout) {
        throw new AppError(503, 'GATEWAY_TIMEOUT', 'Refund request timed out');
      }
      throw new AppError(503, 'SERVICE_UNAVAILABLE', 'Payment gateway unreachable for refund');
    }

    if (response.status === 409) {
      throw new AppError(409, 'CONFLICT', 'Refund with same idempotency key is in progress');
    }
    if (response.status >= 400 && response.status < 500) {
      throw new AppError(response.status, 'VALIDATION_ERROR', 'Payment gateway rejected refund');
    }
    if (!response.ok) {
      throw new AppError(503, 'SERVICE_UNAVAILABLE', 'Payment gateway failed to process refund');
    }

    const body = (await response.json()) as { id?: unknown; amount?: unknown; status?: unknown };
    if (typeof body.id !== 'string' || typeof body.amount !== 'number') {
      throw new AppError(503, 'SERVICE_UNAVAILABLE', 'Invalid refund response from gateway');
    }
    return {
      id: body.id,
      amountMinor: body.amount,
      status: typeof body.status === 'string' ? body.status : 'processed',
    };
  }
}
