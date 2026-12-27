import { createHmac, timingSafeEqual } from 'node:crypto';
import { AppError } from '@stocksafe/common';
import type { OrderStatusChangedEvent } from '@stocksafe/events';

export interface WebhookEngineClientOptions {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly timeoutMs?: number;
  readonly fetchFn?: typeof fetch;
}

export interface DispatchResult {
  readonly eventType: string;
  readonly idempotencyKey: string;
  readonly deduplicated: boolean;
}

export interface FailedNotificationItem {
  readonly id: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly endpointUrl: string;
  readonly status: string;
  readonly attemptCount: number;
  readonly maxAttempts: number;
  readonly lastHttpStatus: number | null;
  readonly lastError: string | null;
  readonly updatedAt: number;
}

/**
 * Forwards StockSafe OrderStatusChanged events to the external webhook-delivery-engine service.
 * Sends exactly one notification event per status change, keyed by `order-status:<eventId>`
 * so both the webhook engine and downstream receivers can deduplicate reliably.
 */
export class WebhookBridge {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  public constructor(options: WebhookEngineClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.timeoutMs = options.timeoutMs ?? 5_000;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  public async sendOrderStatusChanged(event: OrderStatusChangedEvent): Promise<DispatchResult> {
    const eventType = `order.${event.payload.status.toLowerCase()}`;
    const idempotencyKey = `order-status:${event.eventId}`;

    let response: Response;
    try {
      response = await this.fetchFn(`${this.baseUrl}/api/events`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify({
          eventType,
          payload: {
            eventId: event.eventId,
            orderId: event.orderId,
            userId: event.payload.userId,
            previousStatus: event.payload.previousStatus,
            status: event.payload.status,
            totalAmountMinor: event.payload.totalAmountMinor,
            currency: event.payload.currency,
            occurredAt: event.occurredAt,
          },
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new AppError(
        503,
        'SERVICE_UNAVAILABLE',
        'Webhook delivery engine is temporarily unavailable',
      );
    }

    if (!response.ok) {
      throw new AppError(
        response.status >= 500 ? 503 : response.status,
        'SERVICE_UNAVAILABLE',
        `Webhook delivery engine returned HTTP ${response.status}`,
      );
    }

    const body = (await response.json()) as { deduplicated?: unknown };
    return {
      eventType,
      idempotencyKey,
      deduplicated: Boolean(body.deduplicated),
    };
  }

  public async listFailedDeliveries(params: {
    readonly page: number;
    readonly limit: number;
    readonly search?: string;
  }): Promise<{
    items: FailedNotificationItem[];
    page: number;
    limit: number;
    hasMore: boolean;
  }> {
    const offset = (params.page - 1) * params.limit;
    const fetchLimit = params.search ? 100 : params.limit + 1;
    let response: Response;
    try {
      const url = `${this.baseUrl}/api/deliveries?status=dead_letter&limit=${fetchLimit}&offset=${params.search ? 0 : offset}`;
      response = await this.fetchFn(url, {
        headers: { Authorization: `Bearer ${this.apiKey}` },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new AppError(
        503,
        'SERVICE_UNAVAILABLE',
        'Webhook delivery engine is temporarily unavailable',
      );
    }

    if (!response.ok) {
      throw new AppError(
        503,
        'SERVICE_UNAVAILABLE',
        `Webhook delivery engine returned HTTP ${response.status}`,
      );
    }

    const body = (await response.json()) as { deliveries?: FailedNotificationItem[] };
    const all = Array.isArray(body.deliveries) ? body.deliveries : [];
    const needle = params.search?.toLowerCase() ?? '';
    const filtered = needle
      ? all.filter(
          (item) =>
            item.id.toLowerCase().includes(needle) ||
            item.eventType.toLowerCase().includes(needle) ||
            item.endpointUrl.toLowerCase().includes(needle),
        )
      : all;

    if (params.search) {
      const slice = filtered.slice(offset, offset + params.limit);
      return {
        items: slice,
        page: params.page,
        limit: params.limit,
        hasMore: offset + params.limit < filtered.length,
      };
    }

    return {
      items: filtered.slice(0, params.limit),
      page: params.page,
      limit: params.limit,
      hasMore: filtered.length > params.limit,
    };
  }

  public async replayDelivery(deliveryId: string): Promise<{ delivery: FailedNotificationItem }> {
    let response: Response;
    try {
      response = await this.fetchFn(
        `${this.baseUrl}/api/deliveries/${encodeURIComponent(deliveryId)}/replay`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify({ extraAttempts: 3 }),
          signal: AbortSignal.timeout(this.timeoutMs),
        },
      );
    } catch {
      throw new AppError(
        503,
        'SERVICE_UNAVAILABLE',
        'Webhook delivery engine is temporarily unavailable',
      );
    }

    if (response.status === 404) {
      throw new AppError(404, 'NOT_FOUND', 'Notification delivery not found');
    }
    if (response.status === 409) {
      throw new AppError(409, 'CONFLICT', 'Notification delivery is currently processing');
    }
    if (!response.ok) {
      throw new AppError(503, 'SERVICE_UNAVAILABLE', 'Failed to replay notification delivery');
    }

    return (await response.json()) as { delivery: FailedNotificationItem };
  }
}

/**
 * Verifies the `X-Webhook-Signature: t=<sec>,v1=<hex>` header emitted by webhook-delivery-engine.
 */
export function verifyOutboundWebhookSignature(params: {
  readonly rawBody: Buffer | string;
  readonly signatureHeader: string | undefined;
  readonly secret: string;
  readonly toleranceSeconds?: number;
  readonly nowSeconds?: number;
}): boolean {
  if (!params.signatureHeader) return false;
  const pairs = Object.fromEntries(
    params.signatureHeader
      .split(',')
      .map((part) => part.trim().split('='))
      .filter((kv): kv is [string, string] => Boolean(kv[0] && kv[1])),
  );
  const timestamp = Number.parseInt(pairs.t ?? '', 10);
  const providedHex = pairs.v1;
  if (!Number.isFinite(timestamp) || !providedHex || !/^[0-9a-f]{64}$/i.test(providedHex)) {
    return false;
  }
  const tolerance = params.toleranceSeconds ?? 300;
  const nowSec = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (tolerance > 0 && Math.abs(nowSec - timestamp) > tolerance) {
    return false;
  }
  const bodyText = Buffer.isBuffer(params.rawBody)
    ? params.rawBody.toString('utf8')
    : params.rawBody;
  const expectedHex = createHmac('sha256', params.secret)
    .update(`${timestamp}.${bodyText}`, 'utf8')
    .digest('hex');
  const a = Buffer.from(providedHex, 'hex');
  const b = Buffer.from(expectedHex, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}
